/**
 * Swarm message board: append-only JSONL persistence, channels, mention parsing,
 * filtered reads, event subscriptions, and zero-polling event-driven wait().
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type {
	BoardEvent,
	BoardMessage,
	ChannelInfo,
	ReadBoardOptions,
	SwarmPlan,
	SwarmPlanTask,
	SwarmPlanTaskStatus,
	SwarmPlanThread,
	WaitBoardOptions,
} from "./types.ts";

export interface SwarmBoardOptions {
	/** Directory for `board.jsonl` and `plan.json`. Omit for in-memory-only mode. */
	storageDir?: string;
	/** Initial board title (used if no persisted title record exists). */
	title?: string;
	/** Optional timestamp provider (defaults to ISO-8601 UTC string). */
	now?: () => string;
}

export interface ParsedMentions {
	mentions: string[];
	channelMentions: string[];
}

export interface PostMessageInput {
	agent: string;
	text: string;
	channel?: string;
	kind?: BoardMessage["kind"];
}

export type ReadBoardInput = ReadBoardOptions & {
	viewer?: string;
	viewerChannels?: string[];
};

export type WaitBoardInput = WaitBoardOptions & {
	agent: string;
	group?: string;
	channels?: string[];
	signal?: AbortSignal;
};

export interface WaitBoardResult {
	messages: BoardMessage[];
	head: number;
	aborted?: boolean;
}

type BoardRecord =
	| { type: "message"; message: BoardMessage }
	| { type: "channel_create"; channel: ChannelInfo }
	| { type: "channel_sub"; channel: string; member: string }
	| { type: "channel_unsub"; channel: string; member: string }
	| { type: "channel_archive"; channel: string }
	| { type: "title"; title: string };

interface PendingWaiter {
	opts: WaitBoardInput;
	normalizedChannels: Set<string> | null;
	normalizedChannelFilter: string | null;
	resolve: (result: WaitBoardResult) => void;
	cleanup: () => void;
}

const CHANNEL_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;
const MENTION_RE = /(?:^|[^a-zA-Z0-9_])@([a-z0-9][a-z0-9_-]*)/g;
const CHANNEL_MENTION_RE = /(?:^|[^a-zA-Z0-9_])@#([a-z0-9][a-z0-9_-]*)/g;

const DEFAULT_CHANNEL = "main";
const DEFAULT_LIMIT = 20;

const VALID_TASK_STATUSES = new Set<SwarmPlanTaskStatus>([
	"pending",
	"in_progress",
	"done",
	"blocked",
	"failed",
]);

const VALID_THREAD_STATUSES = new Set<NonNullable<SwarmPlanThread["status"]>>([
	"open",
	"resolved",
	"blocked",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function normalizePlanTask(raw: unknown, idx: number): SwarmPlanTask | null {
	if (!isPlainObject(raw)) {
		return null;
	}
	const obj = raw;
	const id =
		typeof obj.id === "string" && obj.id.trim().length > 0
			? obj.id
			: `task-${idx + 1}`;
	const title =
		typeof obj.title === "string" && obj.title.trim().length > 0
			? obj.title
			: "Untitled task";
	const status: SwarmPlanTaskStatus =
		typeof obj.status === "string" &&
		VALID_TASK_STATUSES.has(obj.status as SwarmPlanTaskStatus)
			? (obj.status as SwarmPlanTaskStatus)
			: "pending";

	const task: SwarmPlanTask = { id, title, status };
	if (typeof obj.owner === "string" && obj.owner.trim().length > 0) {
		task.owner = obj.owner;
	}
	if (typeof obj.notes === "string") {
		task.notes = obj.notes;
	}
	return task;
}

function normalizePlanThread(raw: unknown): SwarmPlanThread | null {
	if (!isPlainObject(raw)) {
		return null;
	}
	const obj = raw;
	const title =
		typeof obj.title === "string" && obj.title.trim().length > 0
			? obj.title
			: typeof obj.topic === "string" && obj.topic.trim().length > 0
				? obj.topic
				: "Untitled thread";

	const thread: SwarmPlanThread & {
		goal?: string;
		tasks?: string[] | SwarmPlanTask[];
	} = { title };
	if (typeof obj.id === "string" && obj.id.trim().length > 0) {
		thread.id = obj.id;
	}
	if (typeof obj.goal === "string") {
		thread.goal = obj.goal;
	}
	if (typeof obj.channel === "string" && obj.channel.trim().length > 0) {
		thread.channel = obj.channel;
	}
	if (typeof obj.summary === "string") {
		thread.summary = obj.summary;
	}
	if (
		typeof obj.status === "string" &&
		VALID_THREAD_STATUSES.has(
			obj.status as NonNullable<SwarmPlanThread["status"]>,
		)
	) {
		thread.status = obj.status as NonNullable<SwarmPlanThread["status"]>;
	}
	if (Array.isArray(obj.participants)) {
		thread.participants = obj.participants.filter(
			(p): p is string => typeof p === "string" && p.trim().length > 0,
		);
	}
	if (Array.isArray(obj.tasks)) {
		const hasTaskObjects = obj.tasks.some((entry) => isPlainObject(entry));
		if (!hasTaskObjects) {
			thread.tasks = obj.tasks.filter(
				(entry): entry is string =>
					typeof entry === "string" && entry.trim().length > 0,
			);
		} else {
			const normalizedTasks: SwarmPlanTask[] = [];
			for (let i = 0; i < obj.tasks.length; i++) {
				const entry = obj.tasks[i];
				if (typeof entry === "string" && entry.trim().length > 0) {
					normalizedTasks.push({
						id: `task-${i + 1}`,
						title: entry,
						status: "pending",
					});
				} else {
					const task = normalizePlanTask(entry, i);
					if (task) {
						normalizedTasks.push(task);
					}
				}
			}
			thread.tasks = normalizedTasks;
		}
	}
	return thread;
}

function normalizeChannelName(name: string): string {
	const trimmed = name.trim();
	const stripped = trimmed.startsWith("#") ? trimmed.slice(1) : trimmed;
	return stripped.toLowerCase();
}

function assertValidChannelName(name: string): void {
	if (!CHANNEL_NAME_RE.test(name)) {
		throw new Error(
			`Invalid channel name "${name}": must match /^[a-z0-9][a-z0-9_-]*$/`,
		);
	}
}

function cloneChannel(ch: ChannelInfo): ChannelInfo {
	return {
		...ch,
		subscribers: [...ch.subscribers],
	};
}

function cloneMessage(msg: BoardMessage): BoardMessage {
	return {
		...msg,
		mentions: [...msg.mentions],
		channelMentions: [...msg.channelMentions],
	};
}

/**
 * Strip markdown fenced code blocks (``` / ~~~) and inline code spans (`...`)
 * so mentions inside code snippets or example commands are ignored.
 * Replaced with spaces to preserve word boundaries around surrounding text.
 */
function stripCodeForMentions(text: string): string {
	let out = "";
	let i = 0;
	const len = text.length;

	while (i < len) {
		const ch = text[i];

		// Check for fenced code block at start of line (optional up to 3 leading spaces)
		if (i === 0 || text[i - 1] === "\n") {
			let j = i;
			while (j < len && j - i < 3 && text[j] === " ") j++;
			const fenceChar = text[j];
			if (fenceChar === "`" || fenceChar === "~") {
				let k = j;
				while (k < len && text[k] === fenceChar) k++;
				const fenceLen = k - j;
				if (fenceLen >= 3) {
					// Advance past opening fence line
					let lineEnd = text.indexOf("\n", k);
					if (lineEnd === -1) {
						out += " ";
						break;
					}
					let pos = lineEnd + 1;
					let closed = false;
					while (pos < len) {
						const nextNl = text.indexOf("\n", pos);
						const end = nextNl === -1 ? len : nextNl;
						let c = pos;
						while (c < end && c - pos < 3 && text[c] === " ") c++;
						let fEnd = c;
						while (fEnd < end && text[fEnd] === fenceChar) fEnd++;
						let trail = fEnd;
						while (trail < end && (text[trail] === " " || text[trail] === "\r")) {
							trail++;
						}
						if (fEnd - c >= fenceLen && trail === end) {
							i = nextNl === -1 ? len : nextNl + 1;
							out += "\n";
							closed = true;
							break;
						}
						if (nextNl === -1) break;
						pos = nextNl + 1;
					}
					if (!closed) {
						out += " ";
						break;
					}
					continue;
				}
			}
		}

		// Check for inline code span (`...`, ``...``, etc.)
		if (ch === "`") {
			let tickEnd = i;
			while (tickEnd < len && text[tickEnd] === "`") tickEnd++;
			const tickLen = tickEnd - i;

			// Find matching closing run of exact length `tickLen`
			let search = tickEnd;
			let closeStart = -1;
			while (search < len) {
				const idx = text.indexOf("`", search);
				if (idx === -1) break;
				let runEnd = idx;
				while (runEnd < len && text[runEnd] === "`") runEnd++;
				if (runEnd - idx === tickLen) {
					closeStart = idx;
					i = runEnd;
					break;
				}
				search = runEnd;
			}

			if (closeStart !== -1) {
				out += " ";
				continue;
			}

			// Unclosed backtick run: emit literally so stray backticks don't swallow text
			out += text.slice(i, tickEnd);
			i = tickEnd;
			continue;
		}

		out += ch;
		i++;
	}

	return out;
}

/**
 * Extract `@name` mentions and `@#channel` channel mentions from message text.
 * Ignores mentions inside fenced code blocks and inline code spans.
 * Results are deduplicated in order of first appearance.
 */
export function parseMentions(text: string): ParsedMentions {
	const cleaned = stripCodeForMentions(text);
	const mentions: string[] = [];
	const mentionSeen = new Set<string>();
	const channelMentions: string[] = [];
	const channelSeen = new Set<string>();

	for (const match of cleaned.matchAll(CHANNEL_MENTION_RE)) {
		const ch = match[1];
		if (ch && !channelSeen.has(ch)) {
			channelSeen.add(ch);
			channelMentions.push(ch);
		}
	}

	for (const match of cleaned.matchAll(MENTION_RE)) {
		const name = match[1];
		if (name && !mentionSeen.has(name)) {
			mentionSeen.add(name);
			mentions.push(name);
		}
	}

	return { mentions, channelMentions };
}

export class SwarmBoard {
	private readonly storageDir?: string;
	private readonly boardFile?: string;
	private readonly now: () => string;

	private title: string;
	private head = 0;
	private readonly messages: BoardMessage[] = [];
	private readonly channels = new Map<string, ChannelInfo>();
	private readonly listeners = new Set<(event: BoardEvent) => void>();
	private readonly waiters = new Set<PendingWaiter>();

	constructor(options: SwarmBoardOptions = {}) {
		this.storageDir = options.storageDir;
		this.boardFile = options.storageDir
			? path.join(options.storageDir, "board.jsonl")
			: undefined;
		this.now = options.now ?? (() => new Date().toISOString());
		this.title = typeof options.title === "string" ? options.title : "";

		this.ensureMainChannel();
		if (this.boardFile && fs.existsSync(this.boardFile)) {
			this.loadFromDisk(this.boardFile);
			this.ensureMainChannel();
		}
	}

	// ---------------------------------------------------------------------------
	// Persistence
	// ---------------------------------------------------------------------------

	private ensureMainChannel(): void {
		const existing = this.channels.get(DEFAULT_CHANNEL);
		if (!existing) {
			this.channels.set(DEFAULT_CHANNEL, {
				name: DEFAULT_CHANNEL,
				topic: "Main swarm board",
				createdBy: "system",
				createdAt: this.now(),
				archived: false,
				subscribers: [],
			});
		} else {
			existing.archived = false;
		}
	}

	private loadFromDisk(filePath: string): void {
		const raw = fs.readFileSync(filePath, "utf8");
		const lines = raw.split(/\r?\n/);

		for (const line of lines) {
			const trimmed = line.trim();
			if (!trimmed) continue;

			let record: BoardRecord;
			try {
				record = JSON.parse(trimmed) as BoardRecord;
			} catch {
				// Ignore malformed or truncated trailing JSONL lines.
				continue;
			}

			if (!record || typeof record !== "object" || !("type" in record)) {
				continue;
			}

			switch (record.type) {
				case "message": {
					const msg = record.message;
					if (
						msg &&
						typeof msg === "object" &&
						typeof msg.seq === "number" &&
						typeof msg.agent === "string" &&
						typeof msg.channel === "string" &&
						typeof msg.text === "string"
					) {
						this.messages.push({
							seq: msg.seq,
							agent: msg.agent,
							channel: normalizeChannelName(msg.channel),
							text: msg.text,
							time: typeof msg.time === "string" ? msg.time : "",
							mentions: Array.isArray(msg.mentions)
								? msg.mentions.filter((m): m is string => typeof m === "string")
								: [],
							channelMentions: Array.isArray(msg.channelMentions)
								? msg.channelMentions.filter(
										(c): c is string => typeof c === "string",
									)
								: [],
							...(msg.kind ? { kind: msg.kind } : {}),
						});
						if (msg.seq > this.head) {
							this.head = msg.seq;
						}
					}
					break;
				}
				case "channel_create": {
					const ch = record.channel;
					if (ch && typeof ch === "object" && typeof ch.name === "string") {
						const name = normalizeChannelName(ch.name);
						this.channels.set(name, {
							name,
							topic: typeof ch.topic === "string" ? ch.topic : "",
							createdBy: typeof ch.createdBy === "string" ? ch.createdBy : "",
							createdAt: typeof ch.createdAt === "string" ? ch.createdAt : "",
							archived: name === DEFAULT_CHANNEL ? false : Boolean(ch.archived),
							subscribers: Array.isArray(ch.subscribers)
								? ch.subscribers.filter(
										(s): s is string => typeof s === "string",
									)
								: [],
						});
					}
					break;
				}
				case "channel_sub": {
					if (typeof record.channel === "string" && typeof record.member === "string") {
						const ch = this.channels.get(normalizeChannelName(record.channel));
						if (ch && record.member && !ch.subscribers.includes(record.member)) {
							ch.subscribers.push(record.member);
						}
					}
					break;
				}
				case "channel_unsub": {
					if (typeof record.channel === "string" && typeof record.member === "string") {
						const ch = this.channels.get(normalizeChannelName(record.channel));
						if (ch && record.member) {
							ch.subscribers = ch.subscribers.filter((m) => m !== record.member);
						}
					}
					break;
				}
				case "channel_archive": {
					if (typeof record.channel === "string") {
						const name = normalizeChannelName(record.channel);
						if (name !== DEFAULT_CHANNEL) {
							const ch = this.channels.get(name);
							if (ch) {
								ch.archived = true;
							}
						}
					}
					break;
				}
				case "title": {
					if (typeof record.title === "string" && record.title.trim().length > 0) {
						this.title = record.title.trim();
					}
					break;
				}
			}
		}
	}

	private appendRecord(record: BoardRecord): void {
		if (!this.storageDir || !this.boardFile) return;
		fs.mkdirSync(this.storageDir, { recursive: true });
		fs.appendFileSync(this.boardFile, `${JSON.stringify(record)}\n`, "utf8");
	}

	/**
	 * Safely read, validate, and normalize `plan.json` from `storageDir`.
	 * Supports both the canonical `plan.json` shape (`goal: { title, line }`,
	 * `tasks: Record<string, string>`, `threads: [{ id, title, goal, tasks: string[] }]`)
	 * and legacy `SwarmPlan` shape (`goal: string`, `tasks: SwarmPlanTask[]`, `threads`).
	 * Returns `null` if in-memory mode, missing, unreadable, or invalid JSON.
	 */
	readPlan(): SwarmPlan | null {
		if (!this.storageDir) return null;
		const planPath = path.join(this.storageDir, "plan.json");
		if (!fs.existsSync(planPath)) return null;
		try {
			const raw = fs.readFileSync(planPath, "utf8");
			const parsed: unknown = JSON.parse(raw);
			if (!isPlainObject(parsed)) {
				return null;
			}

			// Validate & normalize `goal` (string or canonical `{ title, line? }`)
			let goal: string | { title: string; line?: string };
			if (typeof parsed.goal === "string") {
				goal = parsed.goal;
			} else if (
				isPlainObject(parsed.goal) &&
				typeof parsed.goal.title === "string" &&
				parsed.goal.title.trim().length > 0
			) {
				goal = {
					title: parsed.goal.title,
					...(typeof parsed.goal.line === "string"
						? { line: parsed.goal.line }
						: {}),
				};
			} else {
				return null;
			}

			if (!Array.isArray(parsed.threads)) {
				return null;
			}

			// Validate & normalize `tasks` (legacy `SwarmPlanTask[]` or canonical `Record<string, string>`)
			let tasks: SwarmPlanTask[] | Record<string, string>;
			if (Array.isArray(parsed.tasks)) {
				const normalizedTasks: SwarmPlanTask[] = [];
				for (let i = 0; i < parsed.tasks.length; i++) {
					const normalized = normalizePlanTask(parsed.tasks[i], i);
					if (normalized) {
						normalizedTasks.push(normalized);
					}
				}
				tasks = normalizedTasks;
			} else if (isPlainObject(parsed.tasks)) {
				const normalizedMap: Record<string, string> = {};
				for (const [key, val] of Object.entries(parsed.tasks)) {
					if (key.trim().length > 0 && typeof val === "string") {
						normalizedMap[key] = val;
					}
				}
				tasks = normalizedMap;
			} else {
				return null;
			}

			const threads: SwarmPlanThread[] = [];
			for (const entry of parsed.threads) {
				const normalized = normalizePlanThread(entry);
				if (normalized) {
					threads.push(normalized);
				}
			}

			const plan = {
				goal,
				tasks,
				threads,
				...(typeof parsed.updatedAt === "string"
					? { updatedAt: parsed.updatedAt }
					: {}),
			};
			return plan as unknown as SwarmPlan;
		} catch {
			return null;
		}
	}

	// ---------------------------------------------------------------------------
	// Channels
	// ---------------------------------------------------------------------------

	createChannel(name: string, topic: string, createdBy: string): ChannelInfo {
		const normalized = normalizeChannelName(name);
		assertValidChannelName(normalized);

		if (this.channels.has(normalized)) {
			throw new Error(`Channel "${normalized}" already exists`);
		}

		const channel: ChannelInfo = {
			name: normalized,
			topic,
			createdBy,
			createdAt: this.now(),
			archived: false,
			subscribers: [],
		};

		this.channels.set(normalized, channel);
		this.appendRecord({ type: "channel_create", channel });
		const snapshot = cloneChannel(channel);
		this.emit({ type: "channel_created", channel: snapshot });
		return cloneChannel(channel);
	}

	listChannels(): ChannelInfo[] {
		const result: ChannelInfo[] = [];
		const main = this.channels.get(DEFAULT_CHANNEL);
		if (main) {
			result.push(cloneChannel(main));
		}
		for (const [name, ch] of this.channels) {
			if (name !== DEFAULT_CHANNEL) {
				result.push(cloneChannel(ch));
			}
		}
		return result;
	}

	getChannel(name: string): ChannelInfo | undefined {
		const normalized = normalizeChannelName(name);
		const ch = this.channels.get(normalized);
		return ch ? cloneChannel(ch) : undefined;
	}

	subscribeChannel(channel: string, member: string): ChannelInfo {
		const normalized = normalizeChannelName(channel);
		const ch = this.channels.get(normalized);
		if (!ch) {
			throw new Error(`Unknown channel "${normalized}"`);
		}
		if (ch.archived) {
			throw new Error(`Cannot subscribe to archived channel "${normalized}"`);
		}

		if (!ch.subscribers.includes(member)) {
			ch.subscribers.push(member);
			this.appendRecord({
				type: "channel_sub",
				channel: normalized,
				member,
			});
			this.emit({ type: "channel_updated", channel: cloneChannel(ch) });
		}

		return cloneChannel(ch);
	}

	unsubscribeChannel(channel: string, member: string): ChannelInfo {
		const normalized = normalizeChannelName(channel);
		const ch = this.channels.get(normalized);
		if (!ch) {
			throw new Error(`Unknown channel "${normalized}"`);
		}

		const idx = ch.subscribers.indexOf(member);
		if (idx !== -1) {
			ch.subscribers.splice(idx, 1);
			this.appendRecord({
				type: "channel_unsub",
				channel: normalized,
				member,
			});
			this.emit({ type: "channel_updated", channel: cloneChannel(ch) });
		}

		return cloneChannel(ch);
	}

	archiveChannel(channel: string): ChannelInfo {
		const normalized = normalizeChannelName(channel);
		if (normalized === DEFAULT_CHANNEL) {
			throw new Error(`Cannot archive the "${DEFAULT_CHANNEL}" channel`);
		}
		const ch = this.channels.get(normalized);
		if (!ch) {
			throw new Error(`Unknown channel "${normalized}"`);
		}

		if (!ch.archived) {
			ch.archived = true;
			this.appendRecord({ type: "channel_archive", channel: normalized });
			this.emit({ type: "channel_updated", channel: cloneChannel(ch) });
		}

		return cloneChannel(ch);
	}

	// ---------------------------------------------------------------------------
	// Messages & Reading
	// ---------------------------------------------------------------------------

	post(input: PostMessageInput): BoardMessage {
		const channelName = input.channel
			? normalizeChannelName(input.channel)
			: DEFAULT_CHANNEL;
		const ch = this.channels.get(channelName);
		if (!ch) {
			throw new Error(`Unknown channel "${channelName}"`);
		}
		if (ch.archived) {
			throw new Error(`Channel "${channelName}" is archived`);
		}

		const { mentions, channelMentions } = parseMentions(input.text);
		if (channelMentions.includes(DEFAULT_CHANNEL)) {
			throw new Error(
				`Cannot mention @#${DEFAULT_CHANNEL}; use @all instead`,
			);
		}

		this.head += 1;
		const message: BoardMessage = {
			seq: this.head,
			agent: input.agent,
			channel: ch.name,
			text: input.text,
			time: this.now(),
			mentions,
			channelMentions,
			...(input.kind ? { kind: input.kind } : {}),
		};

		this.messages.push(message);
		this.appendRecord({ type: "message", message });
		this.emit({ type: "message", message: cloneMessage(message) });
		this.notifyWaiters(message);

		return cloneMessage(message);
	}

	read(opts: ReadBoardInput = {}): { messages: BoardMessage[]; head: number } {
		if (opts.seqs !== undefined) {
			const seqSet = new Set(opts.seqs);
			let matched = this.messages.filter((m) => seqSet.has(m.seq));
			if (opts.channel && opts.channel !== "*") {
				const targetChannel = normalizeChannelName(opts.channel);
				matched = matched.filter((m) => m.channel === targetChannel);
			}
			return {
				messages: matched.map(cloneMessage),
				head: this.head,
			};
		}

		let filtered = this.messages;

		if (opts.channel === "*") {
			// All channels
		} else if (opts.channel) {
			const targetChannel = normalizeChannelName(opts.channel);
			filtered = filtered.filter((m) => m.channel === targetChannel);
		} else {
			// Default viewer view: "main" + viewerChannels (or channels subscribed by viewer)
			const allowed = new Set<string>([DEFAULT_CHANNEL]);
			if (opts.viewerChannels) {
				for (const ch of opts.viewerChannels) {
					allowed.add(normalizeChannelName(ch));
				}
			} else if (opts.viewer) {
				for (const ch of this.channels.values()) {
					if (ch.subscribers.includes(opts.viewer)) {
						allowed.add(ch.name);
					}
				}
			}
			filtered = filtered.filter((m) => allowed.has(m.channel));
		}

		const limit =
			opts.limit !== undefined ? Math.max(0, opts.limit) : DEFAULT_LIMIT;

		if (opts.since !== undefined) {
			const after = filtered.filter((m) => m.seq > opts.since!);
			return {
				messages: after.slice(0, limit).map(cloneMessage),
				head: this.head,
			};
		}

		if (limit === 0) {
			return { messages: [], head: this.head };
		}

		return {
			messages: filtered.slice(-limit).map(cloneMessage),
			head: this.head,
		};
	}

	getHead(): number {
		return this.head;
	}

	getTitle(): string {
		return this.title;
	}

	setTitle(title: string): void {
		if (typeof title !== "string" || title.trim().length === 0) {
			throw new Error("Title must be a non-empty string");
		}
		const trimmed = title.trim();
		this.title = trimmed;
		this.appendRecord({ type: "title", title: trimmed });
		this.emit({ type: "title_changed", title: trimmed });
	}

	getMessages(): BoardMessage[] {
		return this.messages.map(cloneMessage);
	}

	// ---------------------------------------------------------------------------
	// Event-driven Wait
	// ---------------------------------------------------------------------------

	private matchesWait(
		msg: BoardMessage,
		opts: WaitBoardInput,
		normalizedChannels: Set<string> | null,
		normalizedChannelFilter: string | null,
	): boolean {
		if (msg.agent === opts.agent) {
			return false;
		}

		if (opts.mentionsOnly !== false) {
			const agentLower = opts.agent.toLowerCase();
			if (msg.mentions.includes(agentLower) || msg.mentions.includes("all")) {
				return true;
			}
			if (opts.group && msg.mentions.includes(opts.group.toLowerCase())) {
				return true;
			}
			if (normalizedChannels) {
				for (const ch of msg.channelMentions) {
					if (normalizedChannels.has(ch)) {
						return true;
					}
				}
			}
			if (
				normalizedChannelFilter &&
				msg.channelMentions.includes(normalizedChannelFilter)
			) {
				return true;
			}
			return false;
		}

		// mentionsOnly === false
		if (normalizedChannelFilter) {
			return msg.channel === normalizedChannelFilter;
		}
		if (normalizedChannels === null) {
			return true;
		}
		return msg.channel === DEFAULT_CHANNEL || normalizedChannels.has(msg.channel);
	}

	wait(opts: WaitBoardInput): Promise<WaitBoardResult> {
		if (opts.signal?.aborted) {
			return Promise.resolve({
				messages: [],
				head: this.head,
				aborted: true,
			});
		}

		const normalizedChannels =
			opts.channels !== undefined
				? new Set(opts.channels.map(normalizeChannelName))
				: null;
		const normalizedChannelFilter =
			opts.channel && opts.channel !== "*"
				? normalizeChannelName(opts.channel)
				: null;

		const existing = this.messages.filter(
			(m) =>
				m.seq > opts.since &&
				this.matchesWait(m, opts, normalizedChannels, normalizedChannelFilter),
		);

		if (existing.length > 0) {
			return Promise.resolve({
				messages: existing.map(cloneMessage),
				head: this.head,
			});
		}

		return new Promise<WaitBoardResult>((resolve) => {
			let timer: ReturnType<typeof setTimeout> | undefined;

			const onAbort = () => {
				cleanup();
				resolve({ messages: [], head: this.head, aborted: true });
			};

			const cleanup = () => {
				this.waiters.delete(waiter);
				if (opts.signal) {
					opts.signal.removeEventListener("abort", onAbort);
				}
				if (timer !== undefined) {
					clearTimeout(timer);
					timer = undefined;
				}
			};

			const waiter: PendingWaiter = {
				opts,
				normalizedChannels,
				normalizedChannelFilter,
				resolve,
				cleanup,
			};

			this.waiters.add(waiter);

			if (opts.signal) {
				opts.signal.addEventListener("abort", onAbort, { once: true });
			}

			if (opts.timeoutMs !== undefined && opts.timeoutMs >= 0) {
				timer = setTimeout(() => {
					cleanup();
					resolve({ messages: [], head: this.head });
				}, opts.timeoutMs);
				timer.unref?.();
			}
		});
	}

	private notifyWaiters(message: BoardMessage): void {
		if (this.waiters.size === 0) return;

		for (const waiter of [...this.waiters]) {
			if (
				message.seq > waiter.opts.since &&
				this.matchesWait(
					message,
					waiter.opts,
					waiter.normalizedChannels,
					waiter.normalizedChannelFilter,
				)
			) {
				waiter.cleanup();
				waiter.resolve({
					messages: [cloneMessage(message)],
					head: this.head,
				});
			}
		}
	}

	// ---------------------------------------------------------------------------
	// Subscriptions
	// ---------------------------------------------------------------------------

	subscribe(listener: (event: BoardEvent) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	private emit(event: BoardEvent): void {
		for (const listener of [...this.listeners]) {
			listener(event);
		}
	}
}
