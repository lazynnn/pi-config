import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { SwarmBoard } from "./board.ts";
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
});
