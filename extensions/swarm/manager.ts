import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	createAgentSession,
	DefaultResourceLoader,
	getAgentDir,
	type ModelRuntime,
	SessionManager,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { type TpsRecord, TpsTracker } from "../tps-tracker/tracker.ts";
import type { SwarmBoard } from "./board.ts";
import { DEFAULT_MAX_CONCURRENT_WORKERS, parsePositiveInt } from "./config.ts";
import type {
	BoardMessage,
	ChannelInfo,
	SwarmAddOptions,
	SwarmSnapshot,
	WorkerInfo,
	WorkerState,
	WorkspaceMode,
} from "./types.ts";
import { type PreparedWorkspace, prepareWorkspace } from "./workspace.ts";

export interface WorkerActivityEntry {
	time: string;
	kind: "info" | "tool" | "message" | "error";
	text: string;
}

export interface ModelLike {
	provider: string;
	id: string;
	name?: string;
}

export interface ModelListEntry {
	provider: string;
	id: string;
	name: string;
	ref: string;
}

export interface ModelRegistryLike {
	getAll(): ModelLike[];
	getAvailable(): ModelLike[];
	find?(provider: string, modelId: string): ModelLike | undefined;
}

export interface WorkerSession {
	prompt(
		text: string,
		options?: { expandPromptTemplates?: boolean; streamingBehavior?: "steer" | "followUp" },
	): Promise<void>;
	abort(): Promise<void>;
	setModel(model: any): Promise<void>;
	subscribe(listener: (event: any) => void): () => void;
	dispose(): void;
	readonly isStreaming?: boolean;
	readonly model?: ModelLike;
	readonly sessionFile?: string;
}

export interface WorkerSessionFactoryArgs {
	workerName: string;
	group?: string;
	role: string;
	cwd: string;
	model?: any;
	customTools: ToolDefinition[];
	systemPromptAppend: string;
	forkFromSessionFile?: string;
	/** Optional directory to persist this worker's session files under. */
	sessionDir?: string;
	/** Optional existing session file path to resume when reviving a stopped worker. */
	resumeSessionFile?: string;
	agentDir?: string;
	modelRuntime?: ModelRuntime;
}

export type WorkerSessionFactory = (args: WorkerSessionFactoryArgs) => Promise<WorkerSession>;

export interface SwarmManagerOptions {
	/** Shared message board instance. */
	board: SwarmBoard;
	/** Coordinator's repository working directory. */
	cwd: string;
	/** Unique swarm identifier (used for worktree/branch naming). */
	swarmId?: string;
	/** Optional directory where swarm state is persisted (included in SwarmSnapshot). */
	swarmDir?: string;
	/** Alias for swarmDir. */
	storageDir?: string;
	/** Optional Pi agentDir passed to DefaultResourceLoader / createAgentSession. */
	agentDir?: string;
	/** Optional ModelRuntime passed to createAgentSession. */
	modelRuntime?: ModelRuntime;
	/** ModelRegistry (or mock) used for listing and resolving models. */
	modelRegistry?: ModelRegistryLike;
	/** Returns the coordinator's current model (used as default for spawned workers). */
	getCoordinatorModel?: () => ModelLike | undefined;
	/** Returns the coordinator's session file path (used when `fork: "coordinator"`). */
	getCoordinatorSessionFile?: () => string | undefined;
	/** Factory returning swarm custom tools for each spawned worker. */
	toolFactory?: (agentName: string, manager: SwarmManager) => ToolDefinition[];
	/** Injectable session factory (defaults to real Pi SDK createAgentSession). */
	sessionFactory?: WorkerSessionFactory;
	/** Optional workspace preparer override (defaults to prepareWorkspace from ./workspace.ts). */
	workspacePreparer?: typeof prepareWorkspace;
	/** Maximum number of activity log entries retained per worker (default: 200). */
	maxLogEntries?: number;
	/** Maximum number of workers allowed to run turns concurrently (default: 4). */
	maxConcurrentWorkers?: number;
	/** Initial lifecycle state of the coordinator (default: "waiting"). */
	initialCoordinatorState?: WorkerState;
	/** Optional extra system prompt snippet appended to spawned/revived workers (e.g. active coordinator guidelines). */
	workerExtraSystemPrompt?: string;
	/** Whether worker TPS tracking is enabled (active when tps-tracker is detected). */
	tpsTrackingEnabled?: boolean;
}

export type ChannelOperation = "create" | "list" | "subscribe" | "unsubscribe" | "archive";

export interface ChannelOpArgs {
	channel?: string;
	topic?: string;
	member?: string;
}

export interface SwarmStatusResult {
	title: string;
	head: number;
	maxConcurrentWorkers: number;
	workingCount: number;
	queuedCount: number;
	workers: WorkerInfo[];
}

interface WorkerRecord {
	info: WorkerInfo;
	session?: WorkerSession;
	sessionFile?: string;
	brief?: string;
	reviving?: Promise<void>;
	unsubscribeSession?: () => void;
	cleanup?: () => Promise<void>;
	waitAbort?: AbortController;
	slotAbort?: AbortController;
	pendingPrompt?: string;
	log: WorkerActivityEntry[];
	tpsTracker: TpsTracker;
	disposed: boolean;
}

interface TurnSlotWaiter {
	record: WorkerRecord;
	resolve: (acquired: boolean) => void;
	signal: AbortSignal;
	onAbort: () => void;
}

interface PersistedWorkerEntry {
	info: WorkerInfo;
	sessionFile?: string;
	brief?: string;
	tpsHistory?: TpsRecord[];
}

function messageAddressesWorker(msg: BoardMessage, info: WorkerInfo): boolean {
	if (msg.agent === info.name) return false;
	if (msg.mentions.includes(info.name) || msg.mentions.includes("all")) {
		return true;
	}
	if (info.group && msg.mentions.includes(info.group)) {
		return true;
	}
	if (msg.channelMentions.length > 0 && info.channels.length > 0) {
		for (const ch of msg.channelMentions) {
			if (info.channels.includes(ch)) return true;
		}
	}
	return false;
}

const WORKER_NAME_REGEX = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const DEFAULT_MAX_LOG_ENTRIES = 200;

function nowIso(): string {
	return new Date().toISOString();
}

function nowTimeLabel(): string {
	const d = new Date();
	const hh = String(d.getHours()).padStart(2, "0");
	const mm = String(d.getMinutes()).padStart(2, "0");
	const ss = String(d.getSeconds()).padStart(2, "0");
	return `${hh}:${mm}:${ss}`;
}

function normalizeChannel(ch: string): string {
	return ch.trim().replace(/^#/, "").toLowerCase();
}

function formatModelRef(model: ModelLike | undefined, fallback = "default"): string {
	if (!model) return fallback;
	return `${model.provider}/${model.id}`;
}

function validateWorkerName(name: string, existing: Set<string>): void {
	if (!WORKER_NAME_REGEX.test(name)) {
		throw new Error(
			`Invalid worker name "${name}". Must match ^[a-z0-9][a-z0-9_-]{0,23}$ (lowercase, 1-24 chars).`,
		);
	}
	if (name === "all" || name === "coordinator" || name.startsWith("coordinator-")) {
		throw new Error(`Worker name "${name}" is reserved and cannot be used.`);
	}
	if (existing.has(name)) {
		throw new Error(`Worker name "${name}" is already in use (including previously killed workers).`);
	}
}

function buildWorkerSystemPrompt(params: {
	workerName: string;
	group?: string;
	owner: string;
	workspaceMode: WorkspaceMode;
	workspacePath: string;
	branch?: string;
	channels: string[];
	extraSystemPrompt?: string;
}): string {
	const lines = [
		`You are "${params.workerName}", a worker agent in a Pi Swarm.`,
		params.group ? `Group prefix: @${params.group}` : undefined,
		`Spawned by: @${params.owner}`,
		`Workspace (${params.workspaceMode}): ${params.workspacePath}${params.branch ? ` (branch: ${params.branch})` : ""}`,
		params.channels.length > 0 ? `Subscribed channels: ${params.channels.map((c) => `#${c}`).join(", ")}` : undefined,
		"",
		"Swarm board guidelines:",
		"- Use `post_message` to communicate on the shared board, and `read_board` to read earlier messages or check roster status.",
		"- `@name` is a wakeup doorbell, never a CC: tag only the single next actor (e.g. `@coordinator [done] ...` or `@verifier ...`, never `@coordinator @verifier` together).",
		"- When merely referring to another member in prose or a defect list, write their name without `@` (e.g. `storage-dev`, not `@storage-dev`) so you do not wake them prematurely.",
		"- Do not post greetings or acknowledgements; go straight to your assigned work and post concrete results.",
		`- When your assignment is complete, post \`@${params.owner} [done] <concise summary>\`.`,
		"- After posting your result, simply end your turn; your background loop automatically parks you at zero cost until addressed again.",
		...(params.extraSystemPrompt ? ["", params.extraSystemPrompt] : []),
	];
	return lines.filter((l): l is string => l !== undefined).join("\n");
}

function formatBoardMessagesForPrompt(messages: BoardMessage[]): string {
	const lines = ["New messages from the swarm board:"];
	for (const msg of messages) {
		const ch = msg.channel && msg.channel !== "main" ? ` [#${msg.channel}]` : "";
		lines.push(`#${msg.seq}${ch} ${msg.agent} (${msg.time}): ${msg.text}`);
	}
	return lines.join("\n");
}

function summarizeArgs(args: unknown): string {
	if (!args || typeof args !== "object") return "";
	try {
		const json = JSON.stringify(args);
		return json.length > 120 ? `${json.slice(0, 117)}...` : json;
	} catch {
		return "";
	}
}

function extractAssistantText(message: any): string {
	if (!message) return "";
	if (typeof message.content === "string") return message.content;
	if (Array.isArray(message.content)) {
		const parts: string[] = [];
		for (const block of message.content) {
			if (block && block.type === "text" && typeof block.text === "string") {
				parts.push(block.text);
			}
		}
		return parts.join("\n").trim();
	}
	return "";
}

async function defaultSessionFactory(args: WorkerSessionFactoryArgs): Promise<WorkerSession> {
	const resolvedAgentDir = args.agentDir ?? getAgentDir();
	const loader = new DefaultResourceLoader({
		cwd: args.cwd,
		agentDir: resolvedAgentDir,
		noExtensions: true,
		appendSystemPrompt: [args.systemPromptAppend],
	});
	await loader.reload();

	let sessionManager: SessionManager;
	if (args.resumeSessionFile && fs.existsSync(args.resumeSessionFile)) {
		try {
			sessionManager = SessionManager.open(args.resumeSessionFile, args.sessionDir, args.cwd);
		} catch {
			sessionManager = args.sessionDir
				? (fs.mkdirSync(args.sessionDir, { recursive: true }), SessionManager.create(args.cwd, args.sessionDir))
				: SessionManager.inMemory(args.cwd);
		}
	} else if (args.forkFromSessionFile) {
		try {
			if (args.sessionDir) {
				fs.mkdirSync(args.sessionDir, { recursive: true });
			}
			sessionManager = SessionManager.forkFrom(args.forkFromSessionFile, args.cwd, args.sessionDir);
		} catch {
			sessionManager = args.sessionDir
				? (fs.mkdirSync(args.sessionDir, { recursive: true }), SessionManager.create(args.cwd, args.sessionDir))
				: SessionManager.inMemory(args.cwd);
		}
	} else if (args.sessionDir) {
		fs.mkdirSync(args.sessionDir, { recursive: true });
		sessionManager = SessionManager.create(args.cwd, args.sessionDir);
	} else {
		sessionManager = SessionManager.inMemory(args.cwd);
	}

	const { session } = await createAgentSession({
		cwd: args.cwd,
		agentDir: resolvedAgentDir,
		modelRuntime: args.modelRuntime,
		model: args.model,
		customTools: args.customTools,
		resourceLoader: loader,
		sessionManager,
	});
	return session as unknown as WorkerSession;
}

export class SwarmManager {
	public readonly board: SwarmBoard;
	public readonly swarmId: string;
	public readonly cwd: string;
	public readonly swarmDir?: string;

	private readonly agentDir?: string;
	private readonly modelRuntime?: ModelRuntime;
	private readonly modelRegistry?: ModelRegistryLike;
	private readonly getCoordinatorModel?: () => ModelLike | undefined;
	private readonly getCoordinatorSessionFile?: () => string | undefined;
	private readonly toolFactory?: (agentName: string, manager: SwarmManager) => ToolDefinition[];
	private readonly sessionFactory: WorkerSessionFactory;
	private readonly workspacePreparer: typeof prepareWorkspace;
	private readonly maxLogEntries: number;
	private maxConcurrentWorkers: number;
	private activeWorkerTurns = 0;
	private readonly turnSlotQueue: TurnSlotWaiter[] = [];

	private readonly workers = new Map<string, WorkerRecord>();
	private readonly listeners = new Set<() => void>();
	private readonly coordinatorLog: WorkerActivityEntry[] = [];
	private coordinatorState: WorkerState = "waiting";
	private workerExtraSystemPrompt?: string;
	private tpsTrackingEnabled = false;
	private unsubscribeBoard?: () => void;
	private disposed = false;

	constructor(options: SwarmManagerOptions) {
		this.board = options.board;
		this.cwd = options.cwd;
		this.swarmId = options.swarmId ?? crypto.randomBytes(4).toString("hex");
		this.swarmDir = options.swarmDir ?? options.storageDir;
		this.agentDir = options.agentDir;
		this.modelRuntime = options.modelRuntime;
		this.modelRegistry = options.modelRegistry;
		this.getCoordinatorModel = options.getCoordinatorModel;
		this.getCoordinatorSessionFile = options.getCoordinatorSessionFile;
		this.toolFactory = options.toolFactory;
		this.sessionFactory = options.sessionFactory ?? defaultSessionFactory;
		this.workspacePreparer = options.workspacePreparer ?? prepareWorkspace;
		this.maxLogEntries = options.maxLogEntries ?? DEFAULT_MAX_LOG_ENTRIES;
		if (options.maxConcurrentWorkers !== undefined) {
			const parsedLimit = parsePositiveInt(options.maxConcurrentWorkers);
			if (parsedLimit === undefined) {
				throw new Error("maxConcurrentWorkers must be a positive integer (>= 1).");
			}
			this.maxConcurrentWorkers = parsedLimit;
		} else {
			this.maxConcurrentWorkers = DEFAULT_MAX_CONCURRENT_WORKERS;
		}
		this.coordinatorState = options.initialCoordinatorState ?? "waiting";
		this.workerExtraSystemPrompt = options.workerExtraSystemPrompt?.trim() || undefined;
		this.tpsTrackingEnabled = Boolean(options.tpsTrackingEnabled);

		this.loadPersistedWorkers();

		this.unsubscribeBoard = this.board.subscribe((event) => {
			if (event.type === "message") {
				if (event.message.agent === "coordinator") {
					const ch =
						event.message.channel && event.message.channel !== "main"
							? ` [#${event.message.channel}]`
							: "";
					const text = `#${event.message.seq}${ch}: ${event.message.text}`;
					const clipped = text.length > 400 ? `${text.slice(0, 397)}...` : text;
					this.appendCoordinatorLog("message", clipped);
				}
				this.maybeReviveStoppedWorkers(event.message);
			}
			this.emitChange();
		});
	}

	public setCoordinatorState(state: WorkerState): void {
		if (this.coordinatorState === state) return;
		this.coordinatorState = state;
		this.emitChange();
	}

	public setWorkerExtraSystemPrompt(text?: string): void {
		this.workerExtraSystemPrompt = text?.trim() || undefined;
	}

	public isTpsTrackingEnabled(): boolean {
		return this.tpsTrackingEnabled;
	}

	public setTpsTrackingEnabled(enabled: boolean): void {
		const next = Boolean(enabled);
		if (this.tpsTrackingEnabled === next) return;
		this.tpsTrackingEnabled = next;
		this.emitChange();
	}

	public getMaxConcurrentWorkers(): number {
		return this.maxConcurrentWorkers;
	}

	public setMaxConcurrentWorkers(limit: number): void {
		const parsedLimit = parsePositiveInt(limit);
		if (parsedLimit === undefined) {
			throw new Error("maxConcurrentWorkers must be a positive integer (>= 1).");
		}
		if (this.maxConcurrentWorkers === parsedLimit) return;
		this.maxConcurrentWorkers = parsedLimit;
		this.drainTurnSlotQueue();
		this.emitChange();
	}

	public recordCoordinatorActivity(kind: WorkerActivityEntry["kind"], text: string): void {
		const trimmed = text.trim();
		if (!trimmed) return;
		const clipped = trimmed.length > 400 ? `${trimmed.slice(0, 397)}...` : trimmed;
		this.appendCoordinatorLog(kind, clipped);
		this.emitChange();
	}

	private appendCoordinatorLog(kind: WorkerActivityEntry["kind"], text: string): void {
		this.coordinatorLog.push({
			time: nowTimeLabel(),
			kind,
			text,
		});
		if (this.coordinatorLog.length > this.maxLogEntries) {
			this.coordinatorLog.splice(0, this.coordinatorLog.length - this.maxLogEntries);
		}
	}

	public setTitle(title: string): void {
		this.board.setTitle(title);
		this.emitChange();
	}

	public getTitle(): string {
		return this.board.getTitle();
	}

	public listModels(all = false): ModelListEntry[] {
		if (!this.modelRegistry) return [];
		const list = all ? this.modelRegistry.getAll() : this.modelRegistry.getAvailable();
		return list.map((m) => ({
			provider: m.provider,
			id: m.id,
			name: m.name ?? m.id,
			ref: `${m.provider}/${m.id}`,
		}));
	}

	public resolveModel(query: string): ModelLike {
		if (!this.modelRegistry) {
			throw new Error(`Cannot resolve model "${query}": no ModelRegistry configured.`);
		}
		const trimmed = query.trim();
		const lower = trimmed.toLowerCase();

		// Direct provider/id lookup
		if (trimmed.includes("/")) {
			const slashIdx = trimmed.indexOf("/");
			const provider = trimmed.slice(0, slashIdx);
			const modelId = trimmed.slice(slashIdx + 1);
			if (this.modelRegistry.find) {
				const found = this.modelRegistry.find(provider, modelId);
				if (found) return found;
			}
		}

		const pools = [this.modelRegistry.getAvailable(), this.modelRegistry.getAll()];
		for (const pool of pools) {
			const exactRef = pool.find((m) => `${m.provider}/${m.id}`.toLowerCase() === lower);
			if (exactRef) return exactRef;
			const exactId = pool.find((m) => m.id.toLowerCase() === lower);
			if (exactId) return exactId;
			const exactName = pool.find((m) => (m.name ?? "").toLowerCase() === lower);
			if (exactName) return exactName;
		}

		for (const pool of pools) {
			const partial = pool.find(
				(m) =>
					`${m.provider}/${m.id}`.toLowerCase().includes(lower) ||
					(m.name ?? "").toLowerCase().includes(lower),
			);
			if (partial) return partial;
		}

		throw new Error(`Model "${query}" not found in ModelRegistry.`);
	}

	public async addWorker(opts: SwarmAddOptions, callerName = "coordinator"): Promise<WorkerInfo[]> {
		if (this.disposed) {
			throw new Error("SwarmManager has been disposed.");
		}
		if (!opts.brief || !opts.brief.trim()) {
			throw new Error("Worker brief is required.");
		}
		if (opts.n !== undefined && opts.n > 1 && opts.tasks && opts.tasks.length > 0) {
			throw new Error("Specify either `n` or `tasks`, not both.");
		}

		// Build target worker specs
		const specs: Array<{ name: string; group?: string; brief: string }> = [];
		if (opts.tasks && opts.tasks.length > 0) {
			for (let i = 0; i < opts.tasks.length; i++) {
				specs.push({
					name: `${opts.name}-${i + 1}`,
					group: opts.name,
					brief: `${opts.brief}\n\nAssigned task: ${opts.tasks[i]}`,
				});
			}
		} else if (opts.n !== undefined && opts.n > 1) {
			for (let i = 1; i <= opts.n; i++) {
				specs.push({
					name: `${opts.name}-${i}`,
					group: opts.name,
					brief: opts.brief,
				});
			}
		} else {
			specs.push({
				name: opts.name,
				group: undefined,
				brief: opts.brief,
			});
		}

		// Validate all names atomically before spawning anything
		const existingNames = new Set<string>(this.workers.keys());
		for (const spec of specs) {
			validateWorkerName(spec.name, existingNames);
			existingNames.add(spec.name);
		}

		// Resolve model
		let resolvedModel: ModelLike | undefined;
		if (opts.model) {
			resolvedModel = this.resolveModel(opts.model);
		} else {
			resolvedModel = this.getCoordinatorModel?.();
		}
		const modelLabel = formatModelRef(resolvedModel, opts.model ?? "default");

		// Resolve fork source
		let forkFromSessionFile: string | undefined;
		if (opts.fork) {
			if (opts.fork === "coordinator") {
				forkFromSessionFile = this.getCoordinatorSessionFile?.();
			} else {
				const source = this.workers.get(opts.fork);
				if (!source) {
					throw new Error(`Cannot fork from unknown member "${opts.fork}".`);
				}
				forkFromSessionFile = source.session?.sessionFile ?? source.sessionFile;
			}
		}

		// Resolve workspace mode and channel subscriptions
		const workspaceMode: WorkspaceMode = opts.workspace ?? "inherit";
		const briefChannel = opts.channel ? normalizeChannel(opts.channel) : "main";
		const targetChannels = new Set<string>();
		if (opts.channels && opts.channels.length > 0) {
			for (const ch of opts.channels) {
				const norm = normalizeChannel(ch);
				if (norm) targetChannels.add(norm);
			}
		} else if (callerName !== "coordinator") {
			const callerWorker = this.workers.get(callerName);
			if (callerWorker) {
				for (const ch of callerWorker.info.channels) {
					targetChannels.add(ch);
				}
			}
		}
		if (briefChannel && briefChannel !== "main") {
			targetChannels.add(briefChannel);
		}

		const created: WorkerInfo[] = [];

		for (const spec of specs) {
			const prepared: PreparedWorkspace = await this.workspacePreparer(
				this.cwd,
				this.swarmId,
				spec.name,
				workspaceMode,
			);

			const channelList = Array.from(targetChannels);
			const role = opts.role ?? spec.group ?? spec.name;
			const systemPromptAppend = buildWorkerSystemPrompt({
				workerName: spec.name,
				group: spec.group,
				owner: callerName,
				workspaceMode,
				workspacePath: prepared.cwd,
				branch: prepared.branch,
				channels: channelList,
				extraSystemPrompt: this.workerExtraSystemPrompt,
			});

			const customTools = this.toolFactory ? this.toolFactory(spec.name, this) : [];
			const sessionDir = this.swarmDir ? path.join(this.swarmDir, "sessions", spec.name) : undefined;

			let session: WorkerSession;
			try {
				session = await this.sessionFactory({
					workerName: spec.name,
					group: spec.group,
					role,
					cwd: prepared.cwd,
					model: resolvedModel,
					customTools,
					systemPromptAppend,
					forkFromSessionFile,
					sessionDir,
					agentDir: this.agentDir,
					modelRuntime: this.modelRuntime,
				});
			} catch (err) {
				await prepared.cleanup?.().catch(() => {});
				throw err;
			}

			const now = nowIso();
			const info: WorkerInfo = {
				name: spec.name,
				group: spec.group,
				role,
				state: "working",
				model: formatModelRef(session.model ?? resolvedModel, modelLabel),
				workspaceMode,
				workspacePath: prepared.cwd,
				branch: prepared.branch,
				channels: channelList,
				owner: callerName,
				lastSeq: 0,
				lastActivity: now,
				createdAt: now,
			};

			const record: WorkerRecord = {
				info,
				session,
				sessionFile: session.sessionFile,
				brief: spec.brief,
				cleanup: prepared.cleanup,
				log: [],
				tpsTracker: new TpsTracker(),
				disposed: false,
			};

			this.appendLog(record, "info", `Spawned by ${callerName} (${info.model}, workspace=${workspaceMode})`);
			record.unsubscribeSession = session.subscribe((event) => {
				this.handleSessionEvent(record, event);
			});

			this.workers.set(spec.name, record);

			// Subscribe worker to requested channels on the board
			for (const ch of channelList) {
				try {
					this.board.subscribeChannel(ch, spec.name);
				} catch {
					// Ignore if channel does not exist yet or is already subscribed
				}
			}

			// Post public brief on the board as callerName
			const briefMessage = this.board.post({
				agent: callerName,
				text: `@${spec.name} ${spec.brief}`,
				channel: briefChannel,
				kind: "brief",
			});
			record.info.lastSeq = briefMessage.seq;

			// Start asynchronous worker execution & background board event loop
			// (synchronous prefix acquires a concurrency slot or marks the worker queued)
			const initialPrompt = formatBoardMessagesForPrompt([briefMessage]);
			void this.runWorkerLoop(record, initialPrompt);

			this.persistWorkers();
			this.emitChange();
			created.push(this.cloneWorkerInfo(record.info));
		}

		return created;
	}

	public getWorker(name: string): WorkerInfo | undefined {
		const record = this.workers.get(name);
		return record ? this.cloneWorkerInfo(record.info) : undefined;
	}

	public getWorkers(): WorkerInfo[] {
		return Array.from(this.workers.values(), (r) => this.cloneWorkerInfo(r.info));
	}

	public getStatus(): SwarmStatusResult {
		const workers = this.getWorkers();
		let workingCount = 0;
		let queuedCount = 0;
		for (const w of workers) {
			if (w.state === "working") workingCount++;
			else if (w.state === "queued") queuedCount++;
		}
		return {
			title: this.board.getTitle(),
			head: this.board.getHead(),
			maxConcurrentWorkers: this.maxConcurrentWorkers,
			workingCount,
			queuedCount,
			workers,
		};
	}

	public getSnapshot(): SwarmSnapshot {
		let workerAvgTps: Record<string, number> | undefined;
		if (this.tpsTrackingEnabled) {
			workerAvgTps = {};
			for (const [name, record] of this.workers) {
				const avg = record.tpsTracker.getLiveAvgTps();
				if (typeof avg === "number" && Number.isFinite(avg) && avg > 0) {
					workerAvgTps[name] = avg;
				}
			}
		}
		return {
			title: this.board.getTitle(),
			head: this.board.getHead(),
			channels: this.board.listChannels(),
			messages: this.board.getMessages(),
			workers: this.getWorkers(),
			plan: this.board.readPlan(),
			swarmDir: this.swarmDir,
			coordinatorState: this.coordinatorState,
			maxConcurrentWorkers: this.maxConcurrentWorkers,
			tpsEnabled: this.tpsTrackingEnabled,
			...(workerAvgTps ? { workerAvgTps } : {}),
		};
	}

	public getWorkerLog(name: string): WorkerActivityEntry[] {
		if (name === "coordinator") {
			return [...this.coordinatorLog];
		}
		const record = this.workers.get(name);
		return record ? [...record.log] : [];
	}

	public async switchModel(
		targetName: string,
		modelQuery: string | undefined,
		callerName = "coordinator",
		reason?: string,
	): Promise<WorkerInfo> {
		const record = this.workers.get(targetName);
		if (!record) {
			throw new Error(`Worker "${targetName}" not found.`);
		}
		if (record.info.state === "killed") {
			throw new Error(`Worker "${targetName}" has been killed and cannot switch models.`);
		}

		// Ownership check: coordinator can switch any; worker can switch self or helpers it added
		if (callerName !== "coordinator" && callerName !== targetName && record.info.owner !== callerName) {
			throw new Error(
				`Permission denied: "${callerName}" can only switch models for itself or helpers it added (owner of "${targetName}" is "${record.info.owner}").`,
			);
		}

		// State check: target must be waiting unless switching self
		const isSelf = callerName === targetName;
		if (!isSelf && record.info.state !== "waiting") {
			throw new Error(
				`Cannot switch model for "${targetName}" while state is "${record.info.state}"; target must be "waiting".`,
			);
		}

		let resolvedModel: ModelLike | undefined;
		if (modelQuery) {
			resolvedModel = this.resolveModel(modelQuery);
		} else if (callerName !== "coordinator") {
			const callerRecord = this.workers.get(callerName);
			resolvedModel = callerRecord?.session?.model ?? this.getCoordinatorModel?.();
		} else {
			resolvedModel = this.getCoordinatorModel?.();
		}

		if (!resolvedModel) {
			throw new Error("No target model specified and no default model available.");
		}

		if (record.session) {
			await record.session.setModel(resolvedModel);
		}
		record.info.model = formatModelRef(resolvedModel);
		record.info.error = undefined;
		record.info.lastActivity = nowIso();
		const reasonSuffix = reason ? ` (${reason})` : "";
		this.appendLog(record, "info", `Switched model to ${record.info.model} by ${callerName}${reasonSuffix}`);
		this.persistWorkers();
		this.emitChange();

		// Prompt waiting worker to resume on the new model
		if (!isSelf && record.info.state === "waiting") {
			record.pendingPrompt = `Your model has been switched to ${record.info.model}${reasonSuffix}. Resume any unfinished work.`;
			record.waitAbort?.abort();
		}

		return this.cloneWorkerInfo(record.info);
	}

	public async killWorker(nameOrGroup: string, callerName = "coordinator"): Promise<WorkerInfo[]> {
		const targets: WorkerRecord[] = [];
		const exact = this.workers.get(nameOrGroup);
		if (exact) {
			targets.push(exact);
		} else {
			for (const record of this.workers.values()) {
				if (record.info.group === nameOrGroup && record.info.state !== "killed") {
					targets.push(record);
				}
			}
		}

		if (targets.length === 0) {
			throw new Error(`No worker or group found matching "${nameOrGroup}".`);
		}

		// Check ownership for all targets before killing any
		if (callerName !== "coordinator") {
			for (const target of targets) {
				if (target.info.owner !== callerName) {
					throw new Error(
						`Permission denied: "${callerName}" can only kill helpers it added (owner of "${target.info.name}" is "${target.info.owner}").`,
					);
				}
			}
		}

		const killed: WorkerInfo[] = [];
		for (const record of targets) {
			if (record.info.state === "killed") {
				killed.push(this.cloneWorkerInfo(record.info));
				continue;
			}
			record.info.state = "killed";
			record.info.lastActivity = nowIso();
			record.pendingPrompt = undefined;
			record.waitAbort?.abort();
			record.waitAbort = undefined;
			record.slotAbort?.abort();
			record.slotAbort = undefined;

			record.unsubscribeSession?.();
			record.unsubscribeSession = undefined;

			if (record.session && !record.disposed) {
				record.disposed = true;
				const sess = record.session;
				record.session = undefined;
				await sess.abort().catch(() => {});
				try {
					sess.dispose();
				} catch {
					// Ignore dispose errors
				}
			}

			if (record.cleanup) {
				const fn = record.cleanup;
				record.cleanup = undefined;
				await fn().catch(() => {});
			}

			this.appendLog(record, "info", `Killed by ${callerName}`);
			killed.push(this.cloneWorkerInfo(record.info));
		}

		this.persistWorkers();
		this.emitChange();
		return killed;
	}

	public channelOp(
		op: ChannelOperation,
		args: ChannelOpArgs = {},
		callerName = "coordinator",
	): ChannelInfo | ChannelInfo[] {
		switch (op) {
			case "list":
				return this.board.listChannels();

			case "create": {
				if (!args.channel) throw new Error("Channel name is required for channel create.");
				const created = this.board.createChannel(args.channel, args.topic ?? "", callerName);
				const caller = this.workers.get(callerName);
				if (caller && !caller.info.channels.includes(created.name)) {
					caller.info.channels.push(created.name);
					this.persistWorkers();
				}
				this.emitChange();
				return created;
			}

			case "subscribe": {
				if (!args.channel) throw new Error("Channel name is required for channel subscribe.");
				const member = args.member ?? callerName;
				const updated = this.board.subscribeChannel(args.channel, member);
				const worker = this.workers.get(member);
				if (worker && !worker.info.channels.includes(updated.name)) {
					worker.info.channels.push(updated.name);
					this.persistWorkers();
				}
				this.emitChange();
				return updated;
			}

			case "unsubscribe": {
				if (!args.channel) throw new Error("Channel name is required for channel unsubscribe.");
				const member = args.member ?? callerName;
				const updated = this.board.unsubscribeChannel(args.channel, member);
				const worker = this.workers.get(member);
				if (worker) {
					worker.info.channels = worker.info.channels.filter((c) => c !== updated.name);
					this.persistWorkers();
				}
				this.emitChange();
				return updated;
			}

			case "archive": {
				if (!args.channel) throw new Error("Channel name is required for channel archive.");
				const archived = this.board.archiveChannel(args.channel);
				this.emitChange();
				return archived;
			}

			default:
				throw new Error(`Unknown channel operation: "${String(op)}"`);
		}
	}

	public subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	public async disposeAll(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;

		this.unsubscribeBoard?.();
		this.unsubscribeBoard = undefined;

		const cleanupTasks: Promise<void>[] = [];
		for (const record of this.workers.values()) {
			record.pendingPrompt = undefined;
			record.waitAbort?.abort();
			record.waitAbort = undefined;
			record.slotAbort?.abort();
			record.slotAbort = undefined;

			record.unsubscribeSession?.();
			record.unsubscribeSession = undefined;

			// Sync latest sessionFile before tearing down in-memory session
			if (record.session?.sessionFile) {
				record.sessionFile = record.session.sessionFile;
			}

			// Mark active workers as stopped in memory (never killed, and preserve worktrees for resume)
			if (record.info.state !== "killed") {
				record.info.state = "stopped";
				record.info.lastActivity = nowIso();
			}

			if (record.session && !record.disposed) {
				record.disposed = true;
				const sess = record.session;
				record.session = undefined;
				cleanupTasks.push(
					(async () => {
						await sess.abort().catch(() => {});
						try {
							sess.dispose();
						} catch {
							// Ignore dispose errors
						}
					})(),
				);
			}
		}

		while (this.turnSlotQueue.length > 0) {
			const waiter = this.turnSlotQueue.shift()!;
			waiter.signal.removeEventListener("abort", waiter.onAbort);
			waiter.resolve(false);
		}
		this.activeWorkerTurns = 0;

		await Promise.allSettled(cleanupTasks);
		this.emitChange();
		this.listeners.clear();
	}

	private getWorkersFilePath(): string | undefined {
		if (!this.swarmDir) return undefined;
		return path.join(this.swarmDir, "workers.json");
	}

	private persistWorkers(): void {
		const filePath = this.getWorkersFilePath();
		if (!filePath || !this.swarmDir) return;
		try {
			fs.mkdirSync(this.swarmDir, { recursive: true });
			const entries: PersistedWorkerEntry[] = [];
			for (const record of this.workers.values()) {
				const sessionFile = record.session?.sessionFile ?? record.sessionFile;
				record.sessionFile = sessionFile;
				const tpsHistory = record.tpsTracker.getHistory();
				entries.push({
					info: this.cloneWorkerInfo(record.info),
					sessionFile,
					brief: record.brief,
					...(tpsHistory.length > 0 ? { tpsHistory } : {}),
				});
			}
			const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
			fs.writeFileSync(tmpPath, `${JSON.stringify(entries, null, 2)}\n`, "utf8");
			fs.renameSync(tmpPath, filePath);
		} catch {
			// Best-effort persistence; do not crash swarm operations on disk error
		}
	}

	private loadPersistedWorkers(): void {
		const filePath = this.getWorkersFilePath();
		if (!filePath || !fs.existsSync(filePath)) return;
		try {
			const raw = fs.readFileSync(filePath, "utf8");
			const parsed = JSON.parse(raw);
			if (!Array.isArray(parsed)) return;

			for (const item of parsed) {
				const entry = item as Partial<PersistedWorkerEntry>;
				if (!entry || !entry.info || typeof entry.info.name !== "string" || !entry.info.name) {
					continue;
				}
				if (this.workers.has(entry.info.name)) continue;

				const restoredState: WorkerState = entry.info.state === "killed" ? "killed" : "waiting";
				const info: WorkerInfo = {
					...entry.info,
					channels: Array.isArray(entry.info.channels) ? [...entry.info.channels] : [],
					state: restoredState,
				};

				const tpsTracker = new TpsTracker();
				if (Array.isArray(entry.tpsHistory)) {
					tpsTracker.restoreHistory(entry.tpsHistory);
				}

				const record: WorkerRecord = {
					info,
					session: undefined,
					sessionFile: typeof entry.sessionFile === "string" ? entry.sessionFile : undefined,
					brief: typeof entry.brief === "string" ? entry.brief : undefined,
					log: [],
					tpsTracker,
					disposed: false,
				};

				if (restoredState === "waiting") {
					this.appendLog(record, "info", "Restored as waiting from previous session (will auto-revive on @mention)");
				}
				this.workers.set(info.name, record);
			}
		} catch {
			// Ignore malformed or unreadable workers.json
		}
	}

	private maybeReviveStoppedWorkers(msg: BoardMessage): void {
		if (this.disposed) return;
		for (const record of this.workers.values()) {
			if (
				(record.info.state === "waiting" || record.info.state === "stopped") &&
				!record.session &&
				!record.reviving &&
				messageAddressesWorker(msg, record.info)
			) {
				void this.reviveWorker(record);
			}
		}
	}

	private async reviveWorker(record: WorkerRecord): Promise<void> {
		if (this.disposed || record.info.state === "killed" || record.session || record.reviving) {
			return;
		}

		const reviveTask = (async () => {
			let resolvedModel: ModelLike | undefined;
			if (record.info.model && record.info.model !== "default") {
				try {
					resolvedModel = this.resolveModel(record.info.model);
				} catch {
					resolvedModel = this.getCoordinatorModel?.();
				}
			} else {
				resolvedModel = this.getCoordinatorModel?.();
			}

			const workerCwd = record.info.workspacePath || this.cwd;
			const systemPromptAppend = buildWorkerSystemPrompt({
				workerName: record.info.name,
				group: record.info.group,
				owner: record.info.owner,
				workspaceMode: record.info.workspaceMode,
				workspacePath: workerCwd,
				branch: record.info.branch,
				channels: [...record.info.channels],
				extraSystemPrompt: this.workerExtraSystemPrompt,
			});
			const customTools = this.toolFactory ? this.toolFactory(record.info.name, this) : [];
			const sessionDir = this.swarmDir ? path.join(this.swarmDir, "sessions", record.info.name) : undefined;

			let session: WorkerSession;
			try {
				session = await this.sessionFactory({
					workerName: record.info.name,
					group: record.info.group,
					role: record.info.role,
					cwd: workerCwd,
					model: resolvedModel,
					customTools,
					systemPromptAppend,
					sessionDir,
					resumeSessionFile: record.sessionFile,
					agentDir: this.agentDir,
					modelRuntime: this.modelRuntime,
				});
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				record.info.error = `Revive failed: ${msg}`;
				this.appendLog(record, "error", record.info.error);
				this.emitChange();
				return;
			}

			if (this.disposed || record.info.state === "killed") {
				try {
					session.dispose();
				} catch {
					// Ignore dispose errors
				}
				return;
			}

			record.session = session;
			record.disposed = false;
			record.sessionFile = session.sessionFile ?? record.sessionFile;
			record.info.error = undefined;
			record.info.state = "working";
			record.info.lastActivity = nowIso();
			record.unsubscribeSession = session.subscribe((event) => {
				this.handleSessionEvent(record, event);
			});
			this.appendLog(record, "info", "Revived from stopped state");

			// Gather unread messages since lastSeq
			const unread = this.board
				.read({ since: record.info.lastSeq, limit: 100, channel: "*" })
				.messages.filter(
					(m) =>
						m.agent !== record.info.name &&
						(m.channel === "main" ||
							record.info.channels.includes(m.channel) ||
							messageAddressesWorker(m, record.info)),
				);

			if (unread.length > 0) {
				const maxSeq = unread.reduce((acc, m) => (m.seq > acc ? m.seq : acc), record.info.lastSeq);
				record.info.lastSeq = Math.max(record.info.lastSeq, maxSeq);
			}

			const initialPrompt = unread.length > 0 ? formatBoardMessagesForPrompt(unread) : undefined;
			void this.runWorkerLoop(record, initialPrompt);

			this.persistWorkers();
			this.emitChange();
		})();

		record.reviving = reviveTask;
		try {
			await reviveTask;
		} finally {
			if (record.reviving === reviveTask) {
				record.reviving = undefined;
			}
		}
	}

	private tryAcquireTurnSlotSync(): boolean {
		if (this.disposed) return false;
		if (this.activeWorkerTurns < this.maxConcurrentWorkers && this.turnSlotQueue.length === 0) {
			this.activeWorkerTurns += 1;
			return true;
		}
		return false;
	}

	private waitForTurnSlot(record: WorkerRecord, signal: AbortSignal): Promise<boolean> {
		if (this.disposed || record.info.state === "killed" || signal.aborted) {
			return Promise.resolve(false);
		}

		record.info.state = "queued";
		record.info.lastActivity = nowIso();
		this.appendLog(
			record,
			"info",
			`Queued for worker turn slot (limit: ${this.maxConcurrentWorkers})`,
		);
		this.emitChange();

		return new Promise<boolean>((resolve) => {
			const onAbort = () => {
				const idx = this.turnSlotQueue.indexOf(waiter);
				if (idx !== -1) {
					this.turnSlotQueue.splice(idx, 1);
				}
				resolve(false);
			};
			const waiter: TurnSlotWaiter = {
				record,
				resolve,
				signal,
				onAbort,
			};
			this.turnSlotQueue.push(waiter);
			signal.addEventListener("abort", onAbort, { once: true });
		});
	}

	private releaseTurnSlot(): void {
		this.activeWorkerTurns = Math.max(0, this.activeWorkerTurns - 1);
		this.drainTurnSlotQueue();
	}

	private drainTurnSlotQueue(): void {
		while (
			!this.disposed &&
			this.activeWorkerTurns < this.maxConcurrentWorkers &&
			this.turnSlotQueue.length > 0
		) {
			const next = this.turnSlotQueue.shift()!;
			next.signal.removeEventListener("abort", next.onAbort);
			if (
				next.signal.aborted ||
				next.record.info.state === "killed" ||
				!next.record.session
			) {
				next.resolve(false);
				continue;
			}
			this.activeWorkerTurns += 1;
			next.record.info.state = "working";
			next.record.info.lastActivity = nowIso();
			next.resolve(true);
		}
	}

	private async runWorkerLoop(record: WorkerRecord, initialPrompt?: string): Promise<void> {
		let nextPrompt: string | undefined = initialPrompt;

		while (!this.disposed && record.info.state !== "killed" && record.session) {
			if (nextPrompt !== undefined) {
				const promptToRun = nextPrompt;
				nextPrompt = undefined;

				let acquired = this.tryAcquireTurnSlotSync();
				if (!acquired) {
					const slotAbort = new AbortController();
					record.slotAbort = slotAbort;
					try {
						acquired = await this.waitForTurnSlot(record, slotAbort.signal);
					} finally {
						if (record.slotAbort === slotAbort) {
							record.slotAbort = undefined;
						}
					}
				}

				if (!acquired || this.disposed || record.info.state === "killed" || !record.session) {
					if (acquired) {
						this.releaseTurnSlot();
					}
					break;
				}

				record.info.state = "working";
				record.info.lastActivity = nowIso();
				this.emitChange();

				try {
					await record.session.prompt(promptToRun, { expandPromptTemplates: false });
				} catch (err) {
					if (!this.disposed && record.info.state !== "killed") {
						const msg = err instanceof Error ? err.message : String(err);
						record.info.error = msg;
						this.appendLog(record, "error", `Turn failed: ${msg}`);
					}
				} finally {
					this.releaseTurnSlot();
				}

				if (record.session?.sessionFile && record.session.sessionFile !== record.sessionFile) {
					record.sessionFile = record.session.sessionFile;
					this.persistWorkers();
				}

				if (this.disposed || record.info.state === "killed") break;
			}

			// If a resume prompt was queued (e.g. via switchModel), run it immediately
			if (record.pendingPrompt !== undefined) {
				nextPrompt = record.pendingPrompt;
				record.pendingPrompt = undefined;
				continue;
			}

			// Transition to waiting and park on board.wait()
			record.info.state = "waiting";
			record.info.lastActivity = nowIso();
			this.emitChange();

			const abortController = new AbortController();
			record.waitAbort = abortController;

			let waitResult: { messages: BoardMessage[]; head: number; aborted?: boolean };
			try {
				waitResult = await this.board.wait({
					agent: record.info.name,
					group: record.info.group,
					channels: [...record.info.channels],
					since: record.info.lastSeq,
					mentionsOnly: true,
					signal: abortController.signal,
				});
			} catch (err) {
				if (this.disposed || record.info.state === "killed") break;
				const msg = err instanceof Error ? err.message : String(err);
				record.info.error = msg;
				this.appendLog(record, "error", `Board wait error: ${msg}`);
				break;
			} finally {
				if (record.waitAbort === abortController) {
					record.waitAbort = undefined;
				}
			}

			if (this.disposed || record.info.state === "killed") break;

			if (record.pendingPrompt !== undefined) {
				nextPrompt = record.pendingPrompt;
				record.pendingPrompt = undefined;
				continue;
			}

			if (waitResult.aborted) {
				continue;
			}

			if (waitResult.messages.length > 0) {
				const maxMsgSeq = waitResult.messages.reduce(
					(acc, m) => (m.seq > acc ? m.seq : acc),
					record.info.lastSeq,
				);
				record.info.lastSeq = Math.max(record.info.lastSeq, waitResult.head, maxMsgSeq);
				this.persistWorkers();
				nextPrompt = formatBoardMessagesForPrompt(waitResult.messages);
			}
		}
	}

	private handleSessionEvent(record: WorkerRecord, event: any): void {
		if (!event || typeof event !== "object") return;

		switch (event.type) {
			case "agent_start": {
				if (this.tpsTrackingEnabled) {
					record.tpsTracker.onAgentStart();
				}
				break;
			}
			case "turn_start": {
				if (this.tpsTrackingEnabled) {
					record.tpsTracker.onTurnStart();
				}
				break;
			}
			case "agent_end": {
				if (this.tpsTrackingEnabled && record.tpsTracker.onAgentEnd()) {
					this.persistWorkers();
					this.emitChange();
				}
				break;
			}
			case "tool_execution_start": {
				const argsSummary = summarizeArgs(event.args);
				const text = argsSummary ? `▶ ${event.toolName} ${argsSummary}` : `▶ ${event.toolName}`;
				this.appendLog(record, "tool", text);
				record.info.lastActivity = nowIso();
				this.emitChange();
				break;
			}
			case "tool_execution_end": {
				const duration = typeof event.durationMs === "number" ? ` (${event.durationMs}ms)` : "";
				const prefix = event.isError ? "✖" : "✓";
				this.appendLog(record, event.isError ? "error" : "tool", `${prefix} ${event.toolName}${duration}`);
				record.info.lastActivity = nowIso();
				this.emitChange();
				break;
			}
			case "message_end": {
				const msg = event.message;
				let changed = false;
				if (this.tpsTrackingEnabled && record.tpsTracker.onMessageEnd(msg)) {
					changed = true;
				}
				if (msg && msg.role === "assistant") {
					const text = extractAssistantText(msg);
					if (text) {
						const clipped = text.length > 400 ? `${text.slice(0, 397)}...` : text;
						this.appendLog(record, "message", clipped);
						record.info.lastActivity = nowIso();
						changed = true;
					}
					if (msg.stopReason === "error" && msg.errorMessage) {
						record.info.error = String(msg.errorMessage);
						this.appendLog(record, "error", String(msg.errorMessage));
						changed = true;
					}
				}
				if (changed) {
					this.emitChange();
				}
				break;
			}
			case "auto_retry_start": {
				this.appendLog(
					record,
					"info",
					`Retry ${event.attempt}/${event.maxAttempts}: ${event.errorMessage ?? ""}`,
				);
				this.emitChange();
				break;
			}
		}
	}

	private appendLog(record: WorkerRecord, kind: WorkerActivityEntry["kind"], text: string): void {
		record.log.push({
			time: nowTimeLabel(),
			kind,
			text,
		});
		if (record.log.length > this.maxLogEntries) {
			record.log.splice(0, record.log.length - this.maxLogEntries);
		}
	}

	private cloneWorkerInfo(info: WorkerInfo): WorkerInfo {
		return {
			...info,
			channels: [...info.channels],
		};
	}

	private emitChange(): void {
		for (const listener of this.listeners) {
			try {
				listener();
			} catch {
				// Do not let a faulty UI listener break manager state updates
			}
		}
	}
}
