import * as assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import tpsTrackerExtension from "../tps-tracker/index.ts";
import { SwarmBoard } from "./board.ts";
import {
	createSwarmBoardComponent,
	formatDateTimeLocal,
	formatSwarmStatus,
	formatTimeHM,
	formatTimeHMS,
} from "./board-ui.ts";
import swarmExtension from "./index.ts";
import {
	type ModelLike,
	type ModelRegistryLike,
	SwarmManager,
	type WorkerSession,
	type WorkerSessionFactoryArgs,
} from "./manager.ts";
import { createSwarmTools, OPEN_BOARD_HINT } from "./tools.ts";

class MockWorkerSession implements WorkerSession {
	public prompts: string[] = [];
	public models: ModelLike[] = [];
	public aborted = 0;
	public disposed = false;
	public model?: ModelLike;
	public sessionFile?: string;
	public isStreaming = false;
	private listeners = new Set<(event: any) => void>();
	private promptGate: (() => void) | null = null;
	private readonly holdPrompt: boolean;

	constructor(args: WorkerSessionFactoryArgs, opts?: { holdPrompt?: boolean }) {
		this.model = args.model;
		this.sessionFile = `/tmp/mock-${args.workerName}.jsonl`;
		this.holdPrompt = Boolean(opts?.holdPrompt);
	}

	public async prompt(text: string): Promise<void> {
		this.isStreaming = true;
		this.prompts.push(text);
		if (this.holdPrompt) {
			await new Promise<void>((resolve) => {
				this.promptGate = resolve;
			});
		}
		this.isStreaming = false;
	}

	public releasePrompt(): void {
		const gate = this.promptGate;
		this.promptGate = null;
		gate?.();
	}

	public async abort(): Promise<void> {
		this.aborted++;
		this.releasePrompt();
	}

	public async setModel(model: ModelLike): Promise<void> {
		this.model = model;
		this.models.push(model);
	}

	public subscribe(listener: (event: any) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	public dispose(): void {
		this.disposed = true;
		this.releasePrompt();
	}
}

function createMockRegistry(): ModelRegistryLike {
	const available: ModelLike[] = [
		{ provider: "anthropic", id: "claude-sonnet-4", name: "Claude Sonnet 4" },
		{ provider: "openai", id: "gpt-4o", name: "GPT-4o" },
	];
	const all: ModelLike[] = [
		...available,
		{ provider: "google", id: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
	];
	return {
		getAvailable: () => available,
		getAll: () => all,
		find: (provider, id) =>
			all.find((m) => m.provider === provider && m.id === id),
	};
}

async function waitForCondition(
	predicate: () => boolean,
	timeoutMs = 2000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) {
			throw new Error("Timed out waiting for condition");
		}
		await new Promise((r) => setTimeout(r, 10));
	}
}

function getTool(tools: ToolDefinition[], name: string): ToolDefinition {
	const found = tools.find((t) => t.name === name);
	assert.ok(found, `Expected tool "${name}" to be registered`);
	return found;
}

async function execTool(
	tools: ToolDefinition[],
	name: string,
	params: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<Record<string, any>> {
	const tool = getTool(tools, name);
	const res = await tool.execute(
		"call-1",
		params as never,
		signal,
		undefined,
		{} as never,
	);
	assert.equal(res.content.length, 1);
	assert.equal(res.content[0].type, "text");
	const parsed = JSON.parse((res.content[0] as { text: string }).text);
	assert.deepEqual(parsed, JSON.parse(JSON.stringify(res.details)));
	return parsed;
}

describe("createSwarmTools", () => {
	it("registers all 4 tools and handles swarm title, add, status, models, model, channel, kill", async () => {
		const board = new SwarmBoard();
		const sessions = new Map<string, MockWorkerSession>();
		const manager = new SwarmManager({
			board,
			cwd: "/tmp/repo",
			modelRegistry: createMockRegistry(),
			getCoordinatorModel: () => ({
				provider: "anthropic",
				id: "claude-sonnet-4",
			}),
			toolFactory: (name, mgr) => createSwarmTools(name, () => mgr),
			sessionFactory: async (args) => {
				const s = new MockWorkerSession(args);
				sessions.set(args.workerName, s);
				return s;
			},
		});

		const coordTools = createSwarmTools("coordinator", () => manager);
		assert.deepEqual(
			coordTools.map((t) => t.name),
			["swarm", "post_message", "read_board", "swarm_wait"],
		);

		// title (coordinator allowed, worker rejected)
		const titleRes = await execTool(coordTools, "swarm", {
			action: "title",
			title: "Release Readiness",
		});
		assert.equal(titleRes.ok, true);
		assert.equal(titleRes.title, "Release Readiness");

		// channel create & list
		const chCreate = await execTool(coordTools, "swarm", {
			action: "channel",
			op: "create",
			channel: "backend",
			topic: "API endpoints",
		});
		assert.equal(chCreate.ok, true);
		assert.equal(chCreate.result.name, "backend");

		const chList = await execTool(coordTools, "swarm", {
			action: "channel",
			op: "list",
		});
		assert.equal(chList.ok, true);
		assert.ok(
			chList.result.some((c: { name: string }) => c.name === "backend"),
		);

		// models (available vs all)
		const modelsAvail = await execTool(coordTools, "swarm", {
			action: "models",
		});
		assert.equal(modelsAvail.ok, true);
		assert.equal(modelsAvail.models.length, 2);

		const modelsAll = await execTool(coordTools, "swarm", {
			action: "models",
			all: true,
		});
		assert.equal(modelsAll.ok, true);
		assert.equal(modelsAll.models.length, 3);

		// add worker
		const addRes = await execTool(coordTools, "swarm", {
			action: "add",
			name: "dev",
			brief: "Implement handler",
			channels: ["backend"],
		});
		assert.equal(addRes.ok, true);
		assert.equal(addRes.workers.length, 1);
		assert.equal(addRes.workers[0].name, "dev");
		assert.equal(addRes.open_board, OPEN_BOARD_HINT);

		await waitForCondition(() => manager.getWorker("dev")?.state === "waiting");

		// worker cannot set title
		const devTools = createSwarmTools("dev", () => manager);
		const devTitleErr = await execTool(devTools, "swarm", {
			action: "title",
			title: "Hijack",
		});
		assert.equal(devTitleErr.ok, false);
		assert.match(devTitleErr.error, /only the coordinator/i);

		// status includes open_board
		const statusRes = await execTool(coordTools, "swarm", {
			action: "status",
		});
		assert.equal(statusRes.ok, true);
		assert.equal(statusRes.title, "Release Readiness");
		assert.equal(statusRes.workers.length, 1);
		assert.equal(statusRes.open_board, OPEN_BOARD_HINT);

		// model switch on waiting worker
		const modelRes = await execTool(coordTools, "swarm", {
			action: "model",
			name: "dev",
			model: "openai/gpt-4o",
			reason: "quota",
		});
		assert.equal(modelRes.ok, true);
		assert.equal(modelRes.worker.model, "openai/gpt-4o");

		// kill worker
		const killRes = await execTool(coordTools, "swarm", {
			action: "kill",
			name: "dev",
		});
		assert.equal(killRes.ok, true);
		assert.equal(killRes.killed[0].state, "killed");

		// invalid add returns readable error JSON without throwing
		const badAdd = await execTool(coordTools, "swarm", {
			action: "add",
			name: "BadName",
			brief: "Should fail",
		});
		assert.equal(badAdd.ok, false);
		assert.match(badAdd.error, /Invalid worker name/);

		await manager.disposeAll();
	});

	it("supports post_message and channel-scoped read_board (coordinator sees all, worker sees main + subscribed)", async () => {
		const board = new SwarmBoard();
		const manager = new SwarmManager({
			board,
			cwd: "/tmp/repo",
			sessionFactory: async (args) => new MockWorkerSession(args),
		});

		const coordTools = createSwarmTools("coordinator", () => manager);
		await execTool(coordTools, "swarm", {
			action: "channel",
			op: "create",
			channel: "frontend",
			topic: "UI",
		});
		await execTool(coordTools, "swarm", {
			action: "channel",
			op: "create",
			channel: "secret",
			topic: "Ops",
		});

		await execTool(coordTools, "swarm", {
			action: "add",
			name: "ui-dev",
			brief: "Build view",
			channels: ["frontend"],
		});
		await waitForCondition(
			() => manager.getWorker("ui-dev")?.state === "waiting",
		);

		const uiTools = createSwarmTools("ui-dev", () => manager);

		const p1 = await execTool(coordTools, "post_message", {
			text: "Main update",
		});
		assert.equal(p1.ok, true);
		assert.equal(p1.message.channel, "main");

		const p2 = await execTool(coordTools, "post_message", {
			text: "Frontend note",
			channel: "frontend",
		});
		assert.equal(p2.ok, true);
		assert.equal(p2.message.channel, "frontend");

		const p3 = await execTool(coordTools, "post_message", {
			text: "Secret ops note",
			channel: "secret",
		});
		assert.equal(p3.ok, true);
		assert.equal(p3.message.channel, "secret");

		// Rejects @#main cleanly
		const badMention = await execTool(coordTools, "post_message", {
			text: "Ping @#main",
		});
		assert.equal(badMention.ok, false);
		assert.match(badMention.error, /@#main/);

		// Coordinator read_board sees all channels by default
		const coordRead = await execTool(coordTools, "read_board", { since: 0 });
		assert.equal(coordRead.ok, true);
		assert.ok(
			coordRead.messages.some(
				(m: { channel: string }) => m.channel === "secret",
			),
		);
		assert.ok(
			coordRead.messages.some(
				(m: { channel: string }) => m.channel === "frontend",
			),
		);

		// Worker read_board sees main + frontend, NOT secret
		const workerRead = await execTool(uiTools, "read_board", { since: 0 });
		assert.equal(workerRead.ok, true);
		assert.ok(
			workerRead.messages.some(
				(m: { channel: string }) => m.channel === "frontend",
			),
		);
		assert.ok(
			!workerRead.messages.some(
				(m: { channel: string }) => m.channel === "secret",
			),
		);

		// read_board with seqs
		const seqRead = await execTool(coordTools, "read_board", {
			seqs: [p2.message.seq],
		});
		assert.equal(seqRead.ok, true);
		assert.equal(seqRead.messages.length, 1);
		assert.equal(seqRead.messages[0].text, "Frontend note");

		// read_board with status: true returns roster
		const rosterRead = await execTool(uiTools, "read_board", { status: true });
		assert.equal(rosterRead.ok, true);
		assert.equal(rosterRead.workers.length, 1);
		assert.equal(rosterRead.open_board, OPEN_BOARD_HINT);

		await manager.disposeAll();
	});

	it("supports swarm_wait with mentions, group prefix, channels, and AbortSignal", async () => {
		const board = new SwarmBoard();
		const manager = new SwarmManager({
			board,
			cwd: "/tmp/repo",
			sessionFactory: async (args) => new MockWorkerSession(args),
		});

		const coordTools = createSwarmTools("coordinator", () => manager);
		await execTool(coordTools, "swarm", {
			action: "add",
			name: "shard",
			brief: "Process slice",
			tasks: ["a", "b"],
		});
		await waitForCondition(
			() =>
				manager.getWorker("shard-1")?.state === "waiting" &&
				manager.getWorker("shard-2")?.state === "waiting",
		);

		const shard1Tools = createSwarmTools("shard-1", () => manager);
		const headBefore = board.getHead();

		// Start waiting for @shard group mention
		const waitPromise = execTool(shard1Tools, "swarm_wait", {
			since: headBefore,
			mentions_only: true,
		});

		// Unrelated message should not wake shard-1
		await execTool(coordTools, "post_message", {
			text: "@shard-2 check your output",
		});

		// Group mention @shard should wake shard-1
		await execTool(coordTools, "post_message", {
			text: "@shard sync checkpoint",
		});

		const waitRes = await waitPromise;
		assert.equal(waitRes.ok, true);
		assert.equal(waitRes.messages.length, 1);
		assert.match(waitRes.messages[0].text, /@shard sync checkpoint/);

		// AbortSignal cancels wait cleanly
		const controller = new AbortController();
		const abortedWait = execTool(
			coordTools,
			"swarm_wait",
			{ since: board.getHead(), mentions_only: true },
			controller.signal,
		);
		controller.abort();
		const abortRes = await abortedWait;
		assert.equal(abortRes.ok, true);
		assert.equal(abortRes.aborted, true);
		assert.deepEqual(abortRes.messages, []);

		await manager.disposeAll();
	});

	it("strictly validates runtime parameter types and rejects null/invalid inputs cleanly", async () => {
		const board = new SwarmBoard({ title: "Initial Title" });
		const manager = new SwarmManager({
			board,
			cwd: "/tmp/repo",
			sessionFactory: async (args) => new MockWorkerSession(args),
		});

		const coordTools = createSwarmTools("coordinator", () => manager);

		// Null / non-object params
		const nullParams = await execTool(coordTools, "swarm", null as any);
		assert.equal(nullParams.ok, false);
		assert.match(nullParams.error, /JSON object/i);

		// swarm title: null, undefined, empty, non-string must be rejected without mutating board title
		for (const badTitle of [
			{ action: "title", title: null },
			{ action: "title" },
			{ action: "title", title: "   " },
			{ action: "title", title: 123 },
			{ action: "title", title: { text: "obj" } },
		]) {
			const res = await execTool(coordTools, "swarm", badTitle as any);
			assert.equal(res.ok, false, `Expected error for ${JSON.stringify(badTitle)}`);
			assert.match(res.error, /title/i);
		}
		assert.equal(board.getTitle(), "Initial Title");

		// swarm add: invalid param types
		for (const badAdd of [
			{ action: "add", name: null, brief: "do work" },
			{ action: "add", name: "dev", brief: null },
			{ action: "add", name: "dev", brief: 42 },
			{ action: "add", name: "dev", brief: "do work", n: 0 },
			{ action: "add", name: "dev", brief: "do work", n: 1.5 },
			{ action: "add", name: "dev", brief: "do work", n: "2" },
			{ action: "add", name: "dev", brief: "do work", tasks: "not-array" },
			{ action: "add", name: "dev", brief: "do work", tasks: [null] },
			{ action: "add", name: "dev", brief: "do work", workspace: "invalid" },
			{ action: "add", name: "dev", brief: "do work", channels: [123] },
			{ action: "add", name: "dev", brief: "do work", model: null },
			{ action: "add", name: "dev", brief: "do work", channel: null },
		]) {
			const res = await execTool(coordTools, "swarm", badAdd as any);
			assert.equal(res.ok, false, `Expected error for ${JSON.stringify(badAdd)}`);
		}
		assert.equal(manager.getWorkers().length, 0);

		// swarm models / model / kill / channel invalid types
		assert.equal(
			(await execTool(coordTools, "swarm", { action: "models", all: "yes" } as any)).ok,
			false,
		);
		assert.equal(
			(await execTool(coordTools, "swarm", { action: "model", name: null } as any)).ok,
			false,
		);
		assert.equal(
			(await execTool(coordTools, "swarm", { action: "kill", name: null } as any)).ok,
			false,
		);
		assert.equal(
			(await execTool(coordTools, "swarm", { action: "channel", op: null } as any)).ok,
			false,
		);
		assert.equal(
			(await execTool(coordTools, "swarm", { action: "channel", op: "create", channel: null } as any)).ok,
			false,
		);

		// post_message invalid types
		assert.equal(
			(await execTool(coordTools, "post_message", { text: null } as any)).ok,
			false,
		);
		assert.equal(
			(await execTool(coordTools, "post_message", { text: 123 } as any)).ok,
			false,
		);
		assert.equal(
			(await execTool(coordTools, "post_message", { text: "hi", channel: null } as any)).ok,
			false,
		);

		// read_board invalid types
		for (const badRead of [
			{ status: "true" },
			{ since: -1 },
			{ since: "0" },
			{ limit: Number.NaN },
			{ seqs: "1" },
			{ seqs: [0] },
			{ channel: null },
		]) {
			const res = await execTool(coordTools, "read_board", badRead as any);
			assert.equal(res.ok, false, `Expected error for ${JSON.stringify(badRead)}`);
		}

		// swarm_wait invalid types
		for (const badWait of [
			{},
			{ since: null },
			{ since: -1 },
			{ since: "0" },
			{ since: 0, mentions_only: "false" },
			{ since: 0, timeout_ms: -5 },
			{ since: 0, channel: 123 },
		]) {
			const res = await execTool(coordTools, "swarm_wait", badWait as any);
			assert.equal(res.ok, false, `Expected error for ${JSON.stringify(badWait)}`);
		}

		await manager.disposeAll();
	});
});

describe("swarm extension wiring (index.ts)", () => {
	it("guards /swarm board, /swarm, and alt+s when inactive and tracks coordinator working/waiting state", async () => {
		const tmpCwd = await fs.mkdtemp(path.join(os.tmpdir(), "pi-swarm-ext-"));
		try {
			const commands = new Map<string, any>();
			const shortcuts = new Map<string, any>();
			const handlers = new Map<string, Array<(...args: any[]) => any>>();
			const sentMessages: Array<{ content: string; opts?: any }> = [];

			const mockPi = {
				registerTool: () => {},
				registerCommand: (name: string, def: any) => commands.set(name, def),
				registerShortcut: (key: string, def: any) => shortcuts.set(key, def),
				on: (event: string, fn: (...args: any[]) => any) => {
					const list = handlers.get(event) ?? [];
					list.push(fn);
					handlers.set(event, list);
					return () => {};
				},
				sendUserMessage: (content: string, opts?: any) => {
					sentMessages.push({ content, opts });
				},
			};

			swarmExtension(mockPi as any);

			const notifications: Array<{ msg: string; type?: string }> = [];
			let customOpened = 0;
			let lastRenderedCoordState: string | undefined;

			const mockCtx = {
				cwd: tmpCwd,
				hasUI: true,
				model: { provider: "anthropic", id: "claude-sonnet-4" },
				modelRegistry: createMockRegistry(),
				sessionManager: {
					getSessionId: () => "sess-1",
					getSessionFile: () => undefined,
				},
				isIdle: () => true,
				ui: {
					notify: (msg: string, type?: string) => {
						notifications.push({ msg, type });
					},
					setStatus: () => {},
					custom: async (factory: any) => {
						customOpened++;
						const fakeTheme = {
							fg: (_c: string, t: string) => t,
							bg: (_c: string, t: string) => t,
							bold: (t: string) => t,
						};
						const comp = factory(
							{ requestRender: () => {} },
							fakeTheme,
							{},
							() => {},
						);
						const lines = comp.render(120);
						const joined = lines.join("\n");
						if (joined.includes("● working")) {
							lastRenderedCoordState = "working";
						} else if (joined.includes("○ waiting")) {
							lastRenderedCoordState = "waiting";
						}
						comp.dispose?.();
					},
				},
			};

			const swarmCmd = commands.get("swarm");
			const altS = shortcuts.get("alt+s");
			assert.ok(swarmCmd && altS);

			// Inactive session: alt+s, /swarm board, and /swarm (no args) must NOT open overlay
			await altS.handler(mockCtx);
			await swarmCmd.handler("board", mockCtx);
			await swarmCmd.handler("", mockCtx);

			assert.equal(customOpened, 0);
			assert.equal(notifications.length, 3);
			for (const n of notifications) {
				assert.match(n.msg, /No active swarm in this session/i);
			}
			await assert.rejects(() => fs.access(path.join(tmpCwd, ".pi", "swarm")));

			// Simulate agent_start before swarm starts -> initialCoordinatorState should be "working"
			for (const fn of handlers.get("agent_start") ?? []) {
				await fn({}, mockCtx);
			}

			// Start swarm via `/swarm <task>`
			await swarmCmd.handler("Build the feature", mockCtx);
			assert.equal(sentMessages.length, 1);
			assert.match(
				sentMessages[0].content,
				/^Coordinate this request as a Pi Swarm/,
			);
			assert.match(sentMessages[0].content, /\n\nBuild the feature$/);

			// Now alt+s opens the board and shows coordinator as "working"
			await altS.handler(mockCtx);
			assert.equal(customOpened, 1);
			assert.equal(lastRenderedCoordState, "working");

			// agent_end transitions coordinator to "waiting"
			for (const fn of handlers.get("agent_end") ?? []) {
				await fn({}, mockCtx);
			}
			await swarmCmd.handler("board", mockCtx);
			assert.equal(customOpened, 2);
			assert.equal(lastRenderedCoordState, "waiting");

			// Cleanup via session_shutdown
			for (const fn of handlers.get("session_shutdown") ?? []) {
				await fn({}, mockCtx);
			}
		} finally {
			await fs.rm(tmpCwd, { recursive: true, force: true }).catch(() => {});
		}
	});

	it("hides /swarm autocomplete when inactive and activates swarm via direct tool call (/skill:swarm safety net)", async () => {
		const tmpCwd = await fs.mkdtemp(path.join(os.tmpdir(), "pi-swarm-skill-"));
		try {
			const registeredTools = new Map<string, ToolDefinition>();
			const commands = new Map<string, any>();
			const shortcuts = new Map<string, any>();
			const handlers = new Map<string, Array<(...args: any[]) => any>>();

			const mockPi = {
				registerTool: (tool: ToolDefinition) =>
					registeredTools.set(tool.name, tool),
				registerCommand: (name: string, def: any) => commands.set(name, def),
				registerShortcut: (key: string, def: any) => shortcuts.set(key, def),
				on: (event: string, fn: (...args: any[]) => any) => {
					const list = handlers.get(event) ?? [];
					list.push(fn);
					handlers.set(event, list);
					return () => {};
				},
				sendUserMessage: () => {},
			};

			swarmExtension(mockPi as any);

			const swarmCmd = commands.get("swarm");
			const altS = shortcuts.get("alt+s");
			const swarmTool = registeredTools.get("swarm")!;
			assert.ok(swarmCmd && altS && swarmTool);

			assert.equal(
				swarmCmd.description,
				"Start a swarm (/swarm <task>), or manage an active swarm (board | status | max-workers | stop)",
			);

			// Before swarm is active: getArgumentCompletions must return null
			assert.equal(swarmCmd.getArgumentCompletions(""), null);
			assert.equal(swarmCmd.getArgumentCompletions("b"), null);

			const statusHistory: Array<string | undefined> = [];
			let customOpened = 0;

			const mockCtx = {
				cwd: tmpCwd,
				hasUI: true,
				model: { provider: "anthropic", id: "claude-sonnet-4" },
				modelRegistry: createMockRegistry(),
				sessionManager: {
					getSessionId: () => "sess-skill",
					getSessionFile: () => undefined,
				},
				isIdle: () => true,
				ui: {
					notify: () => {},
					setStatus: (_key: string, text: string | undefined) => {
						statusHistory.push(text);
					},
					custom: async (factory: any) => {
						customOpened++;
						const fakeTheme = {
							fg: (_c: string, t: string) => t,
							bg: (_c: string, t: string) => t,
							bold: (t: string) => t,
						};
						const comp = factory(
							{ requestRender: () => {} },
							fakeTheme,
							{},
							() => {},
						);
						comp.dispose?.();
					},
				},
			};

			// Invoke swarm tool directly (simulating /skill:swarm <task>)
			const res = await swarmTool.execute(
				"call-title",
				{ action: "title", title: "Skill Swarm" } as never,
				undefined,
				undefined,
				mockCtx as never,
			);
			const parsed = JSON.parse((res.content[0] as { text: string }).text);
			assert.equal(parsed.ok, true);
			assert.equal(parsed.title, "Skill Swarm");

			// Status bar updated with 🐝 swarm
			assert.ok(
				statusHistory.some((s) => typeof s === "string" && s.includes("🐝 swarm")),
				`Expected status bar update, got: ${JSON.stringify(statusHistory)}`,
			);

			// Autocomplete now returns board / status / max-workers / stop
			const allCompletions = swarmCmd.getArgumentCompletions("");
			assert.ok(Array.isArray(allCompletions));
			assert.deepEqual(
				allCompletions.map((c: { value: string }) => c.value),
				["board", "status", "max-workers", "stop"],
			);
			const bCompletions = swarmCmd.getArgumentCompletions("b");
			assert.deepEqual(
				bCompletions.map((c: { value: string }) => c.value),
				["board"],
			);

			// Alt+S and /swarm board now open the live board overlay
			await altS.handler(mockCtx);
			await swarmCmd.handler("board", mockCtx);
			assert.equal(customOpened, 2);

			// Cleanup via session_shutdown
			for (const fn of handlers.get("session_shutdown") ?? []) {
				await fn({}, mockCtx);
			}
		} finally {
			await fs.rm(tmpCwd, { recursive: true, force: true }).catch(() => {});
		}
	});

	it("restores swarm on session_start when board.jsonl or workers.json exists and preserves files on session_shutdown", async () => {
		const tmpCwd = await fs.mkdtemp(path.join(os.tmpdir(), "pi-swarm-resume-"));
		try {
			const storageDir = path.join(tmpCwd, ".pi", "swarm", "sess-resume");
			await fs.mkdir(storageDir, { recursive: true });
			const workersFile = path.join(storageDir, "workers.json");
			await fs.writeFile(workersFile, "[]\n", "utf8");

			const commands = new Map<string, any>();
			const shortcuts = new Map<string, any>();
			const handlers = new Map<string, Array<(...args: any[]) => any>>();

			const mockPi = {
				registerTool: () => {},
				registerCommand: (name: string, def: any) => commands.set(name, def),
				registerShortcut: (key: string, def: any) => shortcuts.set(key, def),
				on: (event: string, fn: (...args: any[]) => any) => {
					const list = handlers.get(event) ?? [];
					list.push(fn);
					handlers.set(event, list);
					return () => {};
				},
				sendUserMessage: () => {},
			};

			swarmExtension(mockPi as any);

			const statusHistory: Array<string | undefined> = [];
			let customOpened = 0;

			const mockCtx = {
				cwd: tmpCwd,
				hasUI: true,
				model: { provider: "anthropic", id: "claude-sonnet-4" },
				modelRegistry: createMockRegistry(),
				sessionManager: {
					getSessionId: () => "sess-resume",
					getSessionFile: () => undefined,
				},
				isIdle: () => true,
				ui: {
					notify: () => {},
					setStatus: (_key: string, text: string | undefined) => {
						statusHistory.push(text);
					},
					custom: async (factory: any) => {
						customOpened++;
						const fakeTheme = {
							fg: (_c: string, t: string) => t,
							bg: (_c: string, t: string) => t,
							bold: (t: string) => t,
						};
						const comp = factory(
							{ requestRender: () => {} },
							fakeTheme,
							{},
							() => {},
						);
						comp.dispose?.();
					},
				},
			};

			// Trigger session_start with only workers.json present
			for (const fn of handlers.get("session_start") ?? []) {
				await fn({}, mockCtx);
			}

			// Status bar updated, autocomplete active, and Alt+S opens board immediately
			assert.ok(
				statusHistory.some((s) => typeof s === "string" && s.includes("🐝 swarm")),
			);
			const completions = commands.get("swarm").getArgumentCompletions("");
			assert.ok(Array.isArray(completions) && completions.length === 4);

			await shortcuts.get("alt+s").handler(mockCtx);
			assert.equal(customOpened, 1);

			// session_shutdown clears status bar but preserves workers.json on disk
			for (const fn of handlers.get("session_shutdown") ?? []) {
				await fn({}, mockCtx);
			}
			assert.equal(statusHistory.at(-1), undefined);
			await fs.access(workersFile);
		} finally {
			await fs.rm(tmpCwd, { recursive: true, force: true }).catch(() => {});
		}
	});

	it("wraps /swarm <task> in coordinator directive, injects strict prompt, and records coordinator activity hooks", async () => {
		const tmpCwd = await fs.mkdtemp(path.join(os.tmpdir(), "pi-swarm-coord-"));
		try {
			const commands = new Map<string, any>();
			const handlers = new Map<string, Array<(...args: any[]) => any>>();
			const sentMessages: Array<{ content: string; opts?: any }> = [];

			const mockPi = {
				registerTool: () => {},
				registerCommand: (name: string, def: any) => commands.set(name, def),
				registerShortcut: () => {},
				on: (event: string, fn: (...args: any[]) => any) => {
					const list = handlers.get(event) ?? [];
					list.push(fn);
					handlers.set(event, list);
					return () => {};
				},
				sendUserMessage: (content: string, opts?: any) => {
					sentMessages.push({ content, opts });
				},
			};

			swarmExtension(mockPi as any);

			let capturedInspectorRender = "";
			const mockCtx = {
				cwd: tmpCwd,
				hasUI: true,
				model: { provider: "anthropic", id: "claude-sonnet-4" },
				modelRegistry: createMockRegistry(),
				sessionManager: {
					getSessionId: () => "sess-coord-act",
					getSessionFile: () => undefined,
				},
				isIdle: () => true,
				ui: {
					notify: () => {},
					setStatus: () => {},
					custom: async (factory: any) => {
						const fakeTheme = {
							fg: (_c: string, t: string) => t,
							bg: (_c: string, t: string) => t,
							bold: (t: string) => t,
						};
						const comp = factory(
							{ requestRender: () => {}, terminal: { rows: 40 } },
							fakeTheme,
							{},
							() => {},
						);
						// Switch focus to Roster pane (Tab) so coordinator Inspector renders
						comp.handleInput?.("\t");
						capturedInspectorRender = comp.render(120).join("\n");
						comp.dispose?.();
					},
				},
			};

			// 1. `/swarm <task>` frames the turn calmly as a Pi Swarm coordinator request
			await commands.get("swarm").handler("Refactor parser module", mockCtx);
			assert.equal(sentMessages.length, 1);
			assert.match(
				sentMessages[0].content,
				/^Coordinate this request as a Pi Swarm/,
			);
			assert.match(sentMessages[0].content, /\n\nRefactor parser module$/);

			// 2. before_agent_start loads skills/swarm/SKILL.md (frontmatter stripped) + dynamic plan.json path
			let injectedPrompt = "";
			for (const fn of handlers.get("before_agent_start") ?? []) {
				const out = await fn({ systemPrompt: "BASE" }, mockCtx);
				if (out?.systemPrompt) injectedPrompt = out.systemPrompt;
			}
			assert.doesNotMatch(injectedPrompt, /name:\s*swarm/);
			assert.match(injectedPrompt, /## Do not do the work/);
			assert.match(injectedPrompt, /## Keep it going/);
			assert.match(injectedPrompt, /## Overview \(`plan\.json`\)/);
			assert.match(
				injectedPrompt,
				new RegExp(
					path
						.join(tmpCwd, ".pi", "swarm", "sess-coord-act", "plan.json")
						.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
				),
			);

			// 3. agent_start, tool_execution_start, message_end, agent_end record coordinator activity
			for (const fn of handlers.get("agent_start") ?? []) {
				await fn({}, mockCtx);
			}
			for (const fn of handlers.get("tool_execution_start") ?? []) {
				await fn(
					{
						type: "tool_execution_start",
						toolCallId: "tc-1",
						toolName: "swarm",
						args: { action: "status" },
					},
					mockCtx,
				);
			}
			// Non-assistant message should be ignored
			for (const fn of handlers.get("message_end") ?? []) {
				await fn(
					{
						type: "message_end",
						message: { role: "user", content: "ignored user text" },
					},
					mockCtx,
				);
				await fn(
					{
						type: "message_end",
						message: {
							role: "assistant",
							content: [
								{ type: "text", text: "Dispatched parser task to @dev-1." },
							],
						},
					},
					mockCtx,
				);
			}
			for (const fn of handlers.get("agent_end") ?? []) {
				await fn({}, mockCtx);
			}

			// Open board & verify coordinator Inspector displays recorded activity
			await commands.get("swarm").handler("board", mockCtx);
			assert.match(capturedInspectorRender, /Turn started/);
			assert.match(capturedInspectorRender, /▶ swarm/);
			assert.match(
				capturedInspectorRender,
				/Dispatched parser task to @dev-1\./,
			);
			assert.match(capturedInspectorRender, /Turn completed/);
			assert.doesNotMatch(capturedInspectorRender, /ignored user text/);

			for (const fn of handlers.get("session_shutdown") ?? []) {
				await fn({}, mockCtx);
			}
		} finally {
			await fs.rm(tmpCwd, { recursive: true, force: true }).catch(() => {});
		}
	});

	it("coalesces reactive @coordinator wakeups in interactive mode and suppresses them inside swarm_wait", async () => {
		const tmpCwd = await fs.mkdtemp(path.join(os.tmpdir(), "pi-swarm-wakeup-"));
		try {
			const registeredTools = new Map<string, ToolDefinition>();
			const commands = new Map<string, any>();
			const handlers = new Map<string, Array<(...args: any[]) => any>>();
			const sentCustomMessages: Array<{ msg: any; opts: any }> = [];

			const mockPi = {
				registerTool: (tool: ToolDefinition) =>
					registeredTools.set(tool.name, tool),
				registerCommand: (name: string, def: any) => commands.set(name, def),
				registerShortcut: () => {},
				on: (event: string, fn: (...args: any[]) => any) => {
					const list = handlers.get(event) ?? [];
					list.push(fn);
					handlers.set(event, list);
					return () => {};
				},
				sendUserMessage: () => {},
				sendMessage: (msg: any, opts: any) => {
					sentCustomMessages.push({ msg, opts });
				},
			};

			swarmExtension(mockPi as any);

			let capturedOnPost: ((text: string, channel?: string) => void) | undefined;
			const mockCtx: any = {
				cwd: tmpCwd,
				hasUI: true,
				model: { provider: "anthropic", id: "claude-sonnet-4" },
				modelRegistry: createMockRegistry(),
				sessionManager: {
					getSessionId: () => "sess-wakeup",
					getSessionFile: () => undefined,
				},
				isIdle: () => true,
				ui: {
					notify: () => {},
					setStatus: () => {},
					custom: async (factory: any) => {
						const fakeTheme = {
							fg: (_c: string, t: string) => t,
							bg: (_c: string, t: string) => t,
							bold: (t: string) => t,
						};
						const comp = factory(
							{ requestRender: () => {}, terminal: { rows: 30 } },
							fakeTheme,
							{},
							() => {},
						);
						// Capture board posting via compose bar: press 'p', type, submit
						// Simpler: open board once to verify manager is live, then capture via helper
						comp.dispose?.();
					},
				},
			};

			// Activate swarm via `/swarm <task>`
			await commands.get("swarm").handler("Coordinate tasks", mockCtx);

			// Hook into onPost by opening the board overlay with a spy compose input
			mockCtx.ui.custom = async (factory: any) => {
				const fakeTheme = {
					fg: (_c: string, t: string) => t,
					bg: (_c: string, t: string) => t,
					bold: (t: string) => t,
				};
				const comp = factory(
					{ requestRender: () => {}, terminal: { rows: 30 } },
					fakeTheme,
					{},
					() => {},
				);
				capturedOnPost = (text: string) => {
					comp.handleInput?.("p");
					for (const ch of text) {
						comp.handleInput?.(ch);
					}
					comp.handleInput?.("\r");
				};
				// 1. Two rapid @coordinator posts while NOT inside swarm_wait -> coalesce into 1 wakeup
				capturedOnPost("@coordinator [done] first slice");
				capturedOnPost("@coordinator [done] second slice");
				await waitForCondition(() => sentCustomMessages.length === 1, 1000);
				// Wait extra debounce window to confirm no second duplicate wakeup fires
				await new Promise((r) => setTimeout(r, 220));
				assert.equal(sentCustomMessages.length, 1);
				assert.equal(sentCustomMessages[0].msg.customType, "swarm.wakeup");
				assert.equal(sentCustomMessages[0].msg.display, false);
				assert.equal(sentCustomMessages[0].msg.details.seq, 2);
				assert.equal(sentCustomMessages[0].msg.details.agent, "user");
				assert.deepEqual(sentCustomMessages[0].opts, {
					triggerTurn: true,
					deliverAs: "followUp",
				});

				// 2. While inside swarm_wait, @coordinator post wakes swarm_wait and does NOT fire sendMessage
				const swarmWaitTool = registeredTools.get("swarm_wait")!;
				const waitPromise = swarmWaitTool.execute(
					"call-wait",
					{ since: 2, mentions_only: true } as never,
					undefined,
					undefined,
					mockCtx,
				);
				capturedOnPost("@coordinator [done] third slice");
				const waitRes = await waitPromise;
				const parsedWait = JSON.parse(
					(waitRes.content[0] as { text: string }).text,
				);
				assert.equal(parsedWait.ok, true);
				assert.equal(parsedWait.messages.length, 1);
				assert.equal(parsedWait.messages[0].seq, 3);

				await new Promise((r) => setTimeout(r, 220));
				assert.equal(sentCustomMessages.length, 1);

				// 3. In non-interactive mode (hasUI: false), reactive wakeup does not fire
				mockCtx.hasUI = false;
				capturedOnPost("@coordinator [done] headless slice");
				await new Promise((r) => setTimeout(r, 220));
				assert.equal(sentCustomMessages.length, 1);

				comp.dispose?.();
			};

			await commands.get("swarm").handler("board", mockCtx);
			assert.ok(capturedOnPost);

			for (const fn of handlers.get("session_shutdown") ?? []) {
				await fn({}, mockCtx);
			}
		} finally {
			await fs.rm(tmpCwd, { recursive: true, force: true }).catch(() => {});
		}
	});

	it("forwards <code_comment_guidelines> from before_agent_start to SwarmManager dynamically", async () => {
		const tmpCwd = await fs.mkdtemp(
			path.join(os.tmpdir(), "pi-swarm-guidelines-"),
		);
		const forwarded: Array<string | undefined> = [];
		const originalSetExtra = (SwarmManager.prototype as any)
			.setWorkerExtraSystemPrompt;
		(SwarmManager.prototype as any).setWorkerExtraSystemPrompt = function (
			text?: string,
		) {
			forwarded.push(text);
			return originalSetExtra?.call(this, text);
		};

		try {
			const commands = new Map<string, any>();
			const handlers = new Map<string, Array<(...args: any[]) => any>>();

			const mockPi = {
				registerTool: () => {},
				registerCommand: (name: string, def: any) => commands.set(name, def),
				registerShortcut: () => {},
				on: (event: string, fn: (...args: any[]) => any) => {
					const list = handlers.get(event) ?? [];
					list.push(fn);
					handlers.set(event, list);
					return () => {};
				},
				sendUserMessage: () => {},
			};

			swarmExtension(mockPi as any);

			const mockCtx = {
				cwd: tmpCwd,
				hasUI: true,
				model: { provider: "anthropic", id: "claude-sonnet-4" },
				modelRegistry: createMockRegistry(),
				sessionManager: {
					getSessionId: () => "sess-guidelines",
					getSessionFile: () => undefined,
				},
				isIdle: () => true,
				ui: {
					notify: () => {},
					setStatus: () => {},
				},
			};

			await commands.get("swarm").handler("Implement parser", mockCtx);

			const guidelinesBlock =
				"<code_comment_guidelines>\nExplain why, not what.\n</code_comment_guidelines>";

			for (const fn of handlers.get("before_agent_start") ?? []) {
				await fn(
					{ systemPrompt: `BASE PROMPT\n\n${guidelinesBlock}` },
					mockCtx,
				);
			}
			assert.equal(forwarded.at(-1), guidelinesBlock);

			// Simulate toggling /comment-guidelines off
			for (const fn of handlers.get("before_agent_start") ?? []) {
				await fn({ systemPrompt: "BASE PROMPT ONLY" }, mockCtx);
			}
			assert.equal(forwarded.at(-1), undefined);

			for (const fn of handlers.get("session_shutdown") ?? []) {
				await fn({}, mockCtx);
			}
		} finally {
			(SwarmManager.prototype as any).setWorkerExtraSystemPrompt =
				originalSetExtra;
			await fs.rm(tmpCwd, { recursive: true, force: true }).catch(() => {});
		}
	});

	it("supports /swarm max-workers view, validation, persistence, and live updates", async () => {
		const tmpCwd = await fs.mkdtemp(path.join(os.tmpdir(), "pi-swarm-maxw-"));
		const prevEnv = process.env.PI_SWARM_MAX_CONCURRENT_WORKERS;
		delete process.env.PI_SWARM_MAX_CONCURRENT_WORKERS;

		try {
			const commands = new Map<string, any>();
			const handlers = new Map<string, Array<(...args: any[]) => any>>();
			const notifications: Array<{ msg: string; level?: string }> = [];

			const mockPi = {
				registerTool: () => {},
				registerCommand: (name: string, def: any) => commands.set(name, def),
				registerShortcut: () => {},
				on: (event: string, fn: (...args: any[]) => any) => {
					const list = handlers.get(event) ?? [];
					list.push(fn);
					handlers.set(event, list);
					return () => {};
				},
				sendUserMessage: () => {},
			};

			swarmExtension(mockPi as any);

			const mockCtx = {
				cwd: tmpCwd,
				hasUI: true,
				model: { provider: "anthropic", id: "claude-sonnet-4" },
				modelRegistry: createMockRegistry(),
				sessionManager: {
					getSessionId: () => "sess-maxw",
					getSessionFile: () => undefined,
				},
				isIdle: () => true,
				ui: {
					notify: (msg: string, level?: string) => {
						notifications.push({ msg, level });
					},
					setStatus: () => {},
				},
			};

			const swarmCmd = commands.get("swarm");

			// Invalid argument reports error
			await swarmCmd.handler("max-workers 0", mockCtx);
			assert.equal(notifications.at(-1)?.level, "error");
			assert.match(notifications.at(-1)!.msg, /Usage:/);

			// Set before swarm starts -> persists to .pi/swarm.json
			await swarmCmd.handler("max-workers 2", mockCtx);
			assert.equal(notifications.at(-1)?.level, "info");
			assert.match(notifications.at(-1)!.msg, /set to 2/);

			const saved = JSON.parse(
				await fs.readFile(path.join(tmpCwd, ".pi", "swarm.json"), "utf8"),
			);
			assert.equal(saved.maxConcurrentWorkers, 2);

			// Start swarm and verify coordinator prompt reflects limit 2
			await swarmCmd.handler("Run parallel checks", mockCtx);
			let injectedPrompt = "";
			for (const fn of handlers.get("before_agent_start") ?? []) {
				const out = await fn({ systemPrompt: "BASE" }, mockCtx);
				if (out?.systemPrompt) injectedPrompt = out.systemPrompt;
			}
			assert.match(injectedPrompt, /Max concurrent workers: 2/);

			// Update live limit to 5 and query current value
			await swarmCmd.handler("max-workers 5", mockCtx);
			await swarmCmd.handler("max-workers", mockCtx);
			assert.match(notifications.at(-1)!.msg, /Max concurrent workers: 5/);

			for (const fn of handlers.get("session_shutdown") ?? []) {
				await fn({}, mockCtx);
			}
		} finally {
			if (prevEnv === undefined) {
				delete process.env.PI_SWARM_MAX_CONCURRENT_WORKERS;
			} else {
				process.env.PI_SWARM_MAX_CONCURRENT_WORKERS = prevEnv;
			}
			await fs.rm(tmpCwd, { recursive: true, force: true }).catch(() => {});
		}
	});

	it("formats UTC timestamps in local timezone and prefills @coordinator when composing from Roster", () => {
		// 1. Timezone conversion helper checks
		const utcSample = "2026-12-08T14:10:18.000Z";
		const sampleDate = new Date(utcSample);
		const pad = (n: number) => String(n).padStart(2, "0");
		const expectedHMS = `${pad(sampleDate.getHours())}:${pad(sampleDate.getMinutes())}:${pad(sampleDate.getSeconds())}`;
		const expectedHM = expectedHMS.slice(0, 5);
		const expectedDateTime = `${sampleDate.getFullYear()}-${pad(sampleDate.getMonth() + 1)}-${pad(sampleDate.getDate())} ${expectedHMS}`;

		assert.equal(formatTimeHMS(utcSample), expectedHMS);
		assert.equal(formatTimeHM(utcSample), expectedHM);
		assert.equal(formatDateTimeLocal(utcSample), expectedDateTime);
		// Bare local HH:MM:SS log timestamps stay intact
		assert.equal(formatTimeHMS("22:10:18"), "22:10:18");

		// 2. Queued worker status formatting
		assert.equal(
			formatSwarmStatus({
				title: "Q",
				head: 3,
				channels: [],
				messages: [],
				plan: null,
				maxConcurrentWorkers: 2,
				workers: [
					{
						name: "w1",
						role: "dev",
						state: "working",
						model: "m",
						workspaceMode: "inherit",
						workspacePath: "/tmp",
						channels: [],
						owner: "coordinator",
						lastSeq: 1,
						lastActivity: utcSample,
						createdAt: utcSample,
					},
					{
						name: "w2",
						role: "dev",
						state: "queued",
						model: "m",
						workspaceMode: "inherit",
						workspacePath: "/tmp",
						channels: [],
						owner: "coordinator",
						lastSeq: 2,
						lastActivity: utcSample,
						createdAt: utcSample,
					},
				],
			}),
			"🐝 swarm · 1 working · 1 queued · #3",
		);

		// 3. Board compose prefill for coordinator vs worker vs posts pane, plus rendered local time
		const posted: Array<{ text: string; channel?: string }> = [];
		const fakeTheme = {
			fg: (_c: string, t: string) => t,
			bg: (_c: string, t: string) => t,
			bold: (t: string) => t,
		};
		const snapshot = {
			title: "Board Test",
			head: 1,
			channels: [],
			messages: [
				{
					seq: 1,
					agent: "dev-1",
					channel: "main",
					text: "@coordinator ready",
					time: utcSample,
					mentions: ["coordinator"],
					channelMentions: [],
				},
			],
			workers: [
				{
					name: "dev-1",
					role: "dev",
					state: "waiting" as const,
					model: "anthropic/claude-sonnet-4",
					workspaceMode: "inherit" as const,
					workspacePath: "/tmp/repo",
					channels: [],
					owner: "coordinator",
					lastSeq: 1,
					lastActivity: utcSample,
					createdAt: utcSample,
				},
			],
			plan: null,
			coordinatorState: "waiting" as const,
			maxConcurrentWorkers: 2,
		};

		const comp = createSwarmBoardComponent({
			tui: { requestRender: () => {}, terminal: { rows: 40 } } as any,
			theme: fakeTheme as any,
			done: () => {},
			getSnapshot: () => snapshot,
			getWorkerLog: () => [],
			subscribe: () => () => {},
			onPost: (text, channel) => posted.push({ text, channel }),
		});

		try {
			// Posts pane shows local formatted time
			const renderedPosts = comp.render(120).join("\n");
			assert.ok(
				renderedPosts.includes(expectedHMS),
				`Expected local time ${expectedHMS} in rendered board`,
			);
			assert.ok(renderedPosts.includes("max 2"));

			// Pressing 'p' on Posts pane has no prefill
			comp.handleInput?.("p");
			for (const ch of "plain note") comp.handleInput?.(ch);
			comp.handleInput?.("\r");
			assert.equal(posted.at(-1)?.text, "plain note");

			// Switch to Roster pane (coordinator selected by default) -> 'p' prefills "@coordinator "
			comp.handleInput?.("\t");
			comp.handleInput?.("p");
			for (const ch of "please check status") comp.handleInput?.(ch);
			comp.handleInput?.("\r");
			assert.equal(posted.at(-1)?.text, "@coordinator please check status");

			// Move selection to dev-1 -> 'p' prefills "@dev-1 "
			comp.handleInput?.("j");
			comp.handleInput?.("p");
			for (const ch of "run tests") comp.handleInput?.(ch);
			comp.handleInput?.("\r");
			assert.equal(posted.at(-1)?.text, "@dev-1 run tests");

			// Zoom on dev-1 Inspector -> Activity shows local datetime, not raw UTC ISO
			comp.handleInput?.("z");
			const zoomed = comp.render(120).join("\n");
			assert.ok(
				zoomed.includes(expectedDateTime),
				`Expected local datetime ${expectedDateTime} in zoomed inspector`,
			);
			assert.ok(!zoomed.includes(utcSample));
		} finally {
			comp.dispose();
		}
	});

	it("detects tps-tracker regardless of extension load order and renders worker avg TPS on Swarm Board", async () => {
		const createBus = () => {
			const listeners = new Map<string, Set<(...args: any[]) => void>>();
			return {
				on(event: string, fn: (...args: any[]) => void) {
					let set = listeners.get(event);
					if (!set) {
						set = new Set();
						listeners.set(event, set);
					}
					set.add(fn);
					return () => set!.delete(fn);
				},
				emit(event: string, ...args: any[]) {
					for (const fn of [...(listeners.get(event) ?? [])]) {
						fn(...args);
					}
				},
			};
		};

		const runLoadOrderCheck = async (order: "tps-first" | "swarm-first" | "cmd-fallback" | "none") => {
			const tmpCwd = await fs.mkdtemp(path.join(os.tmpdir(), `pi-swarm-tps-det-${order}-`));
			try {
				const bus = createBus();
				const commands = new Map<string, any>();
				const handlers = new Map<string, Array<(...args: any[]) => any>>();
				const mockPi: any = {
					events: bus,
					registerTool: () => {},
					registerCommand: (name: string, def: any) => commands.set(name, def),
					registerShortcut: () => {},
					getCommands: () =>
						order === "cmd-fallback"
							? [{ name: "tps" }]
							: Array.from(commands.keys(), (name) => ({ name })),
					appendEntry: () => {},
					on: (event: string, fn: (...args: any[]) => any) => {
						const list = handlers.get(event) ?? [];
						list.push(fn);
						handlers.set(event, list);
						return () => {};
					},
					sendUserMessage: () => {},
				};

				if (order === "tps-first") {
					tpsTrackerExtension(mockPi);
					swarmExtension(mockPi);
				} else if (order === "swarm-first") {
					swarmExtension(mockPi);
					tpsTrackerExtension(mockPi);
				} else {
					swarmExtension(mockPi);
				}

				let capturedSnapshot: any;
				const mockCtx: any = {
					cwd: tmpCwd,
					hasUI: true,
					model: { provider: "anthropic", id: "claude-sonnet-4" },
					modelRegistry: createMockRegistry(),
					sessionManager: {
						getSessionId: () => `sess-${order}`,
						getSessionFile: () => undefined,
						getEntries: () => [],
					},
					isIdle: () => true,
					ui: {
						notify: () => {},
						setStatus: () => {},
						custom: async (factory: any) => {
							const fakeTheme = {
								fg: (_c: string, t: string) => t,
								bg: (_c: string, t: string) => t,
								bold: (t: string) => t,
							};
							const comp = factory(
								{ requestRender: () => {}, terminal: { rows: 40 } },
								fakeTheme,
								{},
								() => {},
							);
							comp.dispose?.();
						},
					},
				};

				for (const fn of handlers.get("session_start") ?? []) {
					await fn({}, mockCtx);
				}
				await commands.get("swarm").handler("Check TPS detection", mockCtx);

				// Spy on SwarmManager.prototype.getSnapshot via board open
				const origGetSnap = SwarmManager.prototype.getSnapshot;
				SwarmManager.prototype.getSnapshot = function () {
					capturedSnapshot = origGetSnap.call(this);
					return capturedSnapshot;
				};
				try {
					await commands.get("swarm").handler("board", mockCtx);
				} finally {
					SwarmManager.prototype.getSnapshot = origGetSnap;
				}

				for (const fn of handlers.get("session_shutdown") ?? []) {
					await fn({}, mockCtx);
				}
				return capturedSnapshot?.tpsEnabled;
			} finally {
				await fs.rm(tmpCwd, { recursive: true, force: true }).catch(() => {});
			}
		};

		assert.equal(await runLoadOrderCheck("tps-first"), true);
		assert.equal(await runLoadOrderCheck("swarm-first"), true);
		assert.equal(await runLoadOrderCheck("cmd-fallback"), true);
		assert.equal(await runLoadOrderCheck("none"), false);

		// Board UI rendering for worker cards + Inspector (workers only, not coordinator)
		const nowIso = new Date().toISOString();
		const fakeTheme = {
			fg: (_c: string, t: string) => t,
			bg: (_c: string, t: string) => t,
			bold: (t: string) => t,
		};
		const snapshot: any = {
			title: "TPS Board",
			head: 1,
			channels: [],
			messages: [
				{
					seq: 1,
					agent: "dev-1",
					channel: "main",
					text: "@coordinator done",
					time: nowIso,
					mentions: ["coordinator"],
					channelMentions: [],
				},
			],
			workers: [
				{
					name: "dev-1",
					role: "dev",
					state: "waiting",
					model: "anthropic/claude-sonnet-4",
					workspaceMode: "inherit",
					workspacePath: "/tmp/repo",
					channels: [],
					owner: "coordinator",
					lastSeq: 1,
					lastActivity: nowIso,
					createdAt: nowIso,
				},
				{
					name: "dev-2",
					role: "dev",
					state: "working",
					model: "anthropic/claude-sonnet-4",
					workspaceMode: "inherit",
					workspacePath: "/tmp/repo",
					channels: [],
					owner: "coordinator",
					lastSeq: 0,
					lastActivity: nowIso,
					createdAt: nowIso,
				},
			],
			plan: null,
			coordinatorState: "waiting",
			tpsEnabled: true,
			workerAvgTps: {
				coordinator: 99.9, // must be ignored (workers only)
				"dev-1": 42.34,
				"dev-2": 55.0,
			},
		};

		const comp = createSwarmBoardComponent({
			tui: { requestRender: () => {}, terminal: { rows: 40 } } as any,
			theme: fakeTheme as any,
			done: () => {},
			getSnapshot: () => snapshot,
			getWorkerLog: () => [],
			subscribe: () => () => {},
			onPost: () => {},
		});

		try {
			// Roster cards: dev-1 has posted -> "⚡42.3/s · <rel>"; dev-2 never posted -> "⚡55.0 tok/s"
			const boardRender = comp.render(120).join("\n");
			assert.match(boardRender, /⚡42\.3\/s · \d+[smhd]/);
			assert.ok(boardRender.includes("⚡55.0 tok/s"));
			assert.ok(!boardRender.includes("99.9"));

			// Focus Roster (coordinator selected) -> Inspector must NOT show coordinator TPS
			comp.handleInput?.("\t");
			const coordInspector = comp.render(120).join("\n");
			assert.ok(!coordInspector.includes("99.9"));

			// Move to dev-2 (sorted first because working) -> inline Inspector shows ⚡55.0 tok/s
			comp.handleInput?.("j");
			const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
			const dev2Inspector = stripAnsi(comp.render(120).join("\n"));
			assert.ok(dev2Inspector.includes("Inspector · dev-2 (working) · claude-sonnet-4 · ⚡55.0 tok/s"));

			// Move to dev-1 and zoom -> zoomed Inspector header & Avg TPS line show ⚡42.3 tok/s
			comp.handleInput?.("j");
			comp.handleInput?.("z");
			const dev1Zoomed = comp.render(120).join("\n");
			assert.ok(dev1Zoomed.includes("⚡42.3 tok/s"));
			assert.ok(dev1Zoomed.includes("Avg TPS: ⚡42.3 tok/s"));

			// When tpsEnabled is false, no TPS appears anywhere
			snapshot.tpsEnabled = false;
			comp.handleInput?.("z"); // unzoom
			const disabledRender = comp.render(120).join("\n");
			assert.ok(!disabledRender.includes("⚡"));
		} finally {
			comp.dispose();
		}
	});
});
