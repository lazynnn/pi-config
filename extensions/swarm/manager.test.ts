import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { SwarmBoard } from "./board.ts";
import {
	type ModelLike,
	type ModelRegistryLike,
	SwarmManager,
	type WorkerSession,
	type WorkerSessionFactoryArgs,
} from "./manager.ts";
import { prepareWorkspace } from "./workspace.ts";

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
	private promptResolvers: Array<() => void> = [];

	public readonly args: WorkerSessionFactoryArgs;
	private readonly opts?: { holdPrompt?: boolean; onPrompt?: (text: string, session: MockWorkerSession) => void };

	constructor(
		args: WorkerSessionFactoryArgs,
		opts?: { holdPrompt?: boolean; onPrompt?: (text: string, session: MockWorkerSession) => void },
	) {
		this.args = args;
		this.opts = opts;
		this.model = args.model;
		this.sessionFile = `/tmp/mock-session-${args.workerName}.jsonl`;
	}

	public async prompt(text: string): Promise<void> {
		this.isStreaming = true;
		this.prompts.push(text);
		this.opts?.onPrompt?.(text, this);
		if (this.opts?.holdPrompt) {
			await new Promise<void>((resolve) => {
				this.promptGate = resolve;
			});
		}
		this.isStreaming = false;
		const resolvers = this.promptResolvers.splice(0);
		for (const r of resolvers) r();
	}

	public releasePrompt(): void {
		const gate = this.promptGate;
		this.promptGate = null;
		gate?.();
	}

	public emit(event: any): void {
		for (const l of this.listeners) l(event);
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

async function waitForCondition(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) {
			throw new Error("Timed out waiting for condition");
		}
		await new Promise((r) => setTimeout(r, 10));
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
		find: (provider, id) => all.find((m) => m.provider === provider && m.id === id),
	};
}

describe("SwarmManager", () => {
	it("spawns single worker, n copies, and sharded tasks", async () => {
		const board = new SwarmBoard();
		const sessions = new Map<string, MockWorkerSession>();
		const manager = new SwarmManager({
			board,
			cwd: "/tmp/repo",
			modelRegistry: createMockRegistry(),
			getCoordinatorModel: () => ({ provider: "anthropic", id: "claude-sonnet-4" }),
			sessionFactory: async (args) => {
				const s = new MockWorkerSession(args);
				sessions.set(args.workerName, s);
				return s;
			},
		});

		const single = await manager.addWorker({ name: "architect", brief: "Design types" }, "coordinator");
		assert.equal(single.length, 1);
		assert.equal(single[0].name, "architect");
		assert.equal(single[0].group, undefined);
		assert.equal(single[0].model, "anthropic/claude-sonnet-4");

		const copies = await manager.addWorker({ name: "review", brief: "Review PR", n: 2 }, "coordinator");
		assert.deepEqual(
			copies.map((w) => w.name),
			["review-1", "review-2"],
		);
		assert.equal(copies[0].group, "review");
		assert.equal(copies[1].group, "review");

		const sharded = await manager.addWorker(
			{ name: "pkg", brief: "Migrate package", tasks: ["auth", "billing"] },
			"coordinator",
		);
		assert.deepEqual(
			sharded.map((w) => w.name),
			["pkg-1", "pkg-2"],
		);
		assert.equal(sharded[0].group, "pkg");

		await waitForCondition(() => sessions.get("pkg-1")!.prompts.length === 1 && sessions.get("pkg-2")!.prompts.length === 1);
		assert.match(sessions.get("pkg-1")!.prompts[0], /Assigned task: auth/);
		assert.match(sessions.get("pkg-2")!.prompts[0], /Assigned task: billing/);

		// Verify worker system prompt includes calm @mention doorbell rules (no CC, no @ in prose, zero-cost park)
		const workerPrompt = sessions.get("architect")!.args.systemPromptAppend;
		assert.match(workerPrompt, /wakeup doorbell, never a CC/);
		assert.match(workerPrompt, /write their name without `@`/);
		assert.match(workerPrompt, /parks you at zero cost/);

		await manager.disposeAll();
	});

	it("validates worker names and disallows reusing existing or killed names", async () => {
		const board = new SwarmBoard();
		const manager = new SwarmManager({
			board,
			cwd: "/tmp/repo",
			sessionFactory: async (args) => new MockWorkerSession(args),
		});

		await assert.rejects(() => manager.addWorker({ name: "BadName", brief: "x" }), /Invalid worker name/);
		await assert.rejects(() => manager.addWorker({ name: "-starts-dash", brief: "x" }), /Invalid worker name/);
		await assert.rejects(
			() => manager.addWorker({ name: "a".repeat(25), brief: "x" }),
			/Invalid worker name/,
		);
		await assert.rejects(() => manager.addWorker({ name: "all", brief: "x" }), /reserved/);
		await assert.rejects(() => manager.addWorker({ name: "coordinator", brief: "x" }), /reserved/);
		await assert.rejects(() => manager.addWorker({ name: "coordinator-1", brief: "x" }), /reserved/);

		await manager.addWorker({ name: "alpha", brief: "First task" });
		await assert.rejects(() => manager.addWorker({ name: "alpha", brief: "Dup" }), /already in use/);

		await manager.killWorker("alpha", "coordinator");
		await assert.rejects(() => manager.addWorker({ name: "alpha", brief: "Reuse killed" }), /already in use/);

		await manager.disposeAll();
	});

	it("automatically wakes waiting workers on @mention and @group prefix", async () => {
		const board = new SwarmBoard();
		const sessions = new Map<string, MockWorkerSession>();
		const manager = new SwarmManager({
			board,
			cwd: "/tmp/repo",
			sessionFactory: async (args) => {
				const s = new MockWorkerSession(args);
				sessions.set(args.workerName, s);
				return s;
			},
		});

		await manager.addWorker({ name: "dev", brief: "Initial work", n: 2 }, "coordinator");

		// Wait until both workers finish their initial turn and transition to waiting
		await waitForCondition(
			() => manager.getWorker("dev-1")?.state === "waiting" && manager.getWorker("dev-2")?.state === "waiting",
		);
		assert.equal(sessions.get("dev-1")!.prompts.length, 1);
		assert.equal(sessions.get("dev-2")!.prompts.length, 1);

		// Mention only @dev-1
		board.post({ agent: "coordinator", text: "@dev-1 fix lint error" });
		await waitForCondition(() => sessions.get("dev-1")!.prompts.length === 2);
		await waitForCondition(() => manager.getWorker("dev-1")?.state === "waiting");
		assert.equal(sessions.get("dev-2")!.prompts.length, 1);
		assert.match(sessions.get("dev-1")!.prompts[1], /fix lint error/);

		// Mention @dev group prefix -> wakes both dev-1 and dev-2
		board.post({ agent: "coordinator", text: "@dev sync up on API" });
		await waitForCondition(
			() => sessions.get("dev-1")!.prompts.length === 3 && sessions.get("dev-2")!.prompts.length === 2,
		);
		assert.match(sessions.get("dev-1")!.prompts[2], /sync up on API/);
		assert.match(sessions.get("dev-2")!.prompts[1], /sync up on API/);

		await manager.disposeAll();
	});

	it("enforces helper ownership rules on killWorker and switchModel", async () => {
		const board = new SwarmBoard();
		const sessions = new Map<string, MockWorkerSession>();
		const manager = new SwarmManager({
			board,
			cwd: "/tmp/repo",
			modelRegistry: createMockRegistry(),
			getCoordinatorModel: () => ({ provider: "anthropic", id: "claude-sonnet-4" }),
			sessionFactory: async (args) => {
				const s = new MockWorkerSession(args);
				sessions.set(args.workerName, s);
				return s;
			},
		});

		await manager.addWorker({ name: "lead", brief: "Lead work" }, "coordinator");
		await manager.addWorker({ name: "peer", brief: "Peer work" }, "coordinator");
		await manager.addWorker({ name: "helper", brief: "Help lead" }, "lead");

		await waitForCondition(
			() =>
				manager.getWorker("lead")?.state === "waiting" &&
				manager.getWorker("peer")?.state === "waiting" &&
				manager.getWorker("helper")?.state === "waiting",
		);

		// peer cannot kill lead's helper or lead
		await assert.rejects(() => manager.killWorker("helper", "peer"), /Permission denied/);
		await assert.rejects(() => manager.killWorker("lead", "peer"), /Permission denied/);

		// peer cannot switch model of lead or helper
		await assert.rejects(() => manager.switchModel("helper", "gpt-4o", "peer"), /Permission denied/);
		await assert.rejects(() => manager.switchModel("lead", "gpt-4o", "peer"), /Permission denied/);

		// lead CAN switch its own helper's model and switch itself
		const switchedHelper = await manager.switchModel("helper", "openai/gpt-4o", "lead", "quota");
		assert.equal(switchedHelper.model, "openai/gpt-4o");
		assert.equal(sessions.get("helper")!.models.length, 1);

		const switchedSelf = await manager.switchModel("lead", "gpt-4o", "lead");
		assert.equal(switchedSelf.model, "openai/gpt-4o");

		// lead CAN kill its own helper
		const killed = await manager.killWorker("helper", "lead");
		assert.equal(killed[0].state, "killed");
		assert.equal(sessions.get("helper")!.disposed, true);

		// coordinator can kill any worker
		await manager.killWorker("peer", "coordinator");
		assert.equal(manager.getWorker("peer")?.state, "killed");

		await manager.disposeAll();
	});

	it("switchModel wakes waiting worker with resume prompt and rejects working target", async () => {
		const board = new SwarmBoard();
		const sessions = new Map<string, MockWorkerSession>();
		const manager = new SwarmManager({
			board,
			cwd: "/tmp/repo",
			modelRegistry: createMockRegistry(),
			getCoordinatorModel: () => ({ provider: "anthropic", id: "claude-sonnet-4" }),
			sessionFactory: async (args) => {
				const s = new MockWorkerSession(args, { holdPrompt: true });
				sessions.set(args.workerName, s);
				return s;
			},
		});

		await manager.addWorker({ name: "busy", brief: "Long task" }, "coordinator");
		await waitForCondition(() => sessions.get("busy")!.prompts.length === 1);
		assert.equal(manager.getWorker("busy")?.state, "working");

		// Reject switching a non-self working worker
		await assert.rejects(
			() => manager.switchModel("busy", "gpt-4o", "coordinator"),
			/must be "waiting"/,
		);

		// Let first turn complete so worker becomes waiting
		sessions.get("busy")!.releasePrompt();
		await waitForCondition(() => manager.getWorker("busy")?.state === "waiting");

		// Switch model -> wakes worker with resume prompt
		await manager.switchModel("busy", "gpt-4o", "coordinator", "capacity");
		await waitForCondition(() => sessions.get("busy")!.prompts.length === 2);
		assert.match(sessions.get("busy")!.prompts[1], /switched to openai\/gpt-4o/);

		sessions.get("busy")!.releasePrompt();
		await manager.disposeAll();
	});

	it("returns accurate getSnapshot(), captures worker activity logs, and cleans up in disposeAll()", async () => {
		const swarmDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-swarm-state-"));
		try {
			const board = new SwarmBoard({ title: "Initial" });
			const sessions = new Map<string, MockWorkerSession>();
			const cleanedUp: string[] = [];

			const manager = new SwarmManager({
				board,
				cwd: "/tmp/repo",
				swarmDir,
				modelRegistry: createMockRegistry(),
				sessionFactory: async (args) => {
					const s = new MockWorkerSession(args);
					sessions.set(args.workerName, s);
					return s;
				},
				workspacePreparer: async (_repoCwd, _swarmId, workerName, mode) => ({
					cwd: `/tmp/ws/${workerName}`,
					branch: mode === "inherit" ? undefined : `swarm/test/${workerName}`,
					cleanup: async () => {
						cleanedUp.push(workerName);
					},
				}),
			});

			let changeCount = 0;
			const unsub = manager.subscribe(() => {
				changeCount++;
			});

			manager.setTitle("Feature Swarm");
			manager.channelOp("create", { channel: "backend", topic: "API work" }, "coordinator");

			await manager.addWorker(
				{ name: "coder", brief: "Build endpoint", workspace: "share", channels: ["backend"] },
				"coordinator",
			);
			await waitForCondition(() => manager.getWorker("coder")?.state === "waiting");

			// Emit session tool & message events to verify activity log capture
			const session = sessions.get("coder")!;
			session.emit({ type: "tool_execution_start", toolName: "bash", args: { command: "ls" } });
			session.emit({ type: "tool_execution_end", toolName: "bash", isError: false, durationMs: 42 });
			session.emit({
				type: "message_end",
				message: { role: "assistant", content: [{ type: "text", text: "Endpoint implemented." }] },
			});

			const log = manager.getWorkerLog("coder");
			assert.ok(log.some((e) => e.kind === "tool" && e.text.includes("▶ bash")));
			assert.ok(log.some((e) => e.kind === "tool" && e.text.includes("✓ bash (42ms)")));
			assert.ok(log.some((e) => e.kind === "message" && e.text.includes("Endpoint implemented.")));

			const snap = manager.getSnapshot();
			assert.equal(snap.title, "Feature Swarm");
			assert.equal(snap.swarmDir, swarmDir);
			assert.ok(snap.head >= 1);
			assert.ok(snap.channels.some((c) => c.name === "backend"));
			assert.equal(snap.workers.length, 1);
			assert.equal(snap.workers[0].name, "coder");
			assert.equal(snap.workers[0].branch, "swarm/test/coder");
			assert.deepEqual(snap.workers[0].channels, ["backend"]);
			assert.ok(changeCount > 0);

			unsub();
			await manager.disposeAll();

			// disposeAll() disposes live sessions and marks non-killed workers stopped,
			// while preserving their worktrees for session resume.
			assert.equal(session.disposed, true);
			assert.deepEqual(cleanedUp, []);
			assert.equal(manager.getWorker("coder")?.state, "stopped");
		} finally {
			await fs.rm(swarmDir, { recursive: true, force: true }).catch(() => {});
		}
	});

	it("persists workers to workers.json across disposeAll() and auto-revives stopped workers on @mention", async () => {
		const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-swarm-persist-"));
		try {
			const cleanedUp: string[] = [];
			const board1 = new SwarmBoard({ storageDir, title: "Persistent Swarm" });
			const sessions1 = new Map<string, MockWorkerSession>();

			const mgr1 = new SwarmManager({
				board: board1,
				cwd: "/tmp/repo",
				swarmDir: storageDir,
				modelRegistry: createMockRegistry(),
				getCoordinatorModel: () => ({ provider: "anthropic", id: "claude-sonnet-4" }),
				sessionFactory: async (args) => {
					const s = new MockWorkerSession(args);
					sessions1.set(args.workerName, s);
					return s;
				},
				workspacePreparer: async (_repoCwd, _swarmId, workerName, mode) => ({
					cwd: `/tmp/ws/${workerName}`,
					branch: mode === "inherit" ? undefined : `swarm/test/${workerName}`,
					cleanup: async () => {
						cleanedUp.push(workerName);
					},
				}),
			});

			await mgr1.addWorker({ name: "alice", brief: "Work on backend", workspace: "share" }, "coordinator");
			await mgr1.addWorker({ name: "bob", brief: "Temporary task", workspace: "share" }, "coordinator");
			await waitForCondition(
				() => mgr1.getWorker("alice")?.state === "waiting" && mgr1.getWorker("bob")?.state === "waiting",
			);

			// Explicitly kill bob -> cleanup runs, marked killed in workers.json
			await mgr1.killWorker("bob", "coordinator");
			assert.deepEqual(cleanedUp, ["bob"]);
			assert.equal(mgr1.getWorker("bob")?.state, "killed");

			// Simulate Pi shutdown -> disposeAll() preserves alice's worktree and non-killed status on disk
			await mgr1.disposeAll();
			assert.deepEqual(cleanedUp, ["bob"]);
			assert.equal(sessions1.get("alice")!.disposed, true);

			// Simulate Pi resume on the same storageDir
			const board2 = new SwarmBoard({ storageDir });
			const revivedSessions: MockWorkerSession[] = [];
			const mgr2 = new SwarmManager({
				board: board2,
				cwd: "/tmp/repo",
				swarmDir: storageDir,
				modelRegistry: createMockRegistry(),
				getCoordinatorModel: () => ({ provider: "anthropic", id: "claude-sonnet-4" }),
				sessionFactory: async (args) => {
					const s = new MockWorkerSession(args);
					revivedSessions.push(s);
					return s;
				},
			});

			// Non-killed worker reloads as "waiting" (zero sessions created on startup); killed stays "killed"
			assert.equal(revivedSessions.length, 0);
			assert.equal(mgr2.getWorker("alice")?.state, "waiting");
			assert.equal(mgr2.getWorker("bob")?.state, "killed");
			// Killed worker name remains reserved after reload
			await assert.rejects(() => mgr2.addWorker({ name: "bob", brief: "Reuse" }), /already in use/);

			// Posting @alice auto-revives alice, passes resumeSessionFile, and delivers the new message
			board2.post({ agent: "coordinator", text: "@alice please resume work" });
			board2.post({ agent: "coordinator", text: "@alice second ping while reviving" });

			await waitForCondition(
				() => revivedSessions.length === 1 && revivedSessions[0].prompts.length >= 1,
			);
			await waitForCondition(() => mgr2.getWorker("alice")?.state === "waiting");

			// Guarded against double-revival
			assert.equal(revivedSessions.length, 1);
			assert.equal(revivedSessions[0].args.resumeSessionFile, "/tmp/mock-session-alice.jsonl");
			const allPrompts = revivedSessions[0].prompts.join("\n");
			assert.match(allPrompts, /please resume work/);
			assert.match(allPrompts, /second ping while reviving/);

			await mgr2.disposeAll();
		} finally {
			await fs.rm(storageDir, { recursive: true, force: true }).catch(() => {});
		}
	});

	it("supports fork, listModels, and channelOp subscribe/unsubscribe/archive", async () => {
		const board = new SwarmBoard();
		const capturedForkFiles: Record<string, string | undefined> = {};
		const manager = new SwarmManager({
			board,
			cwd: "/tmp/repo",
			modelRegistry: createMockRegistry(),
			getCoordinatorSessionFile: () => "/tmp/coord-session.jsonl",
			sessionFactory: async (args) => {
				capturedForkFiles[args.workerName] = args.forkFromSessionFile;
				return new MockWorkerSession(args);
			},
		});

		assert.equal(manager.listModels(false).length, 2);
		assert.equal(manager.listModels(true).length, 3);

		await manager.addWorker({ name: "base", brief: "Base task", fork: "coordinator" }, "coordinator");
		assert.equal(capturedForkFiles.base, "/tmp/coord-session.jsonl");

		await manager.addWorker({ name: "child", brief: "Child task", fork: "base" }, "base");
		assert.equal(capturedForkFiles.child, "/tmp/mock-session-base.jsonl");

		manager.channelOp("create", { channel: "design", topic: "Specs" }, "coordinator");
		manager.channelOp("subscribe", { channel: "design", member: "base" }, "coordinator");
		assert.deepEqual(manager.getWorker("base")?.channels, ["design"]);

		manager.channelOp("unsubscribe", { channel: "design", member: "base" }, "coordinator");
		assert.deepEqual(manager.getWorker("base")?.channels, []);

		const archived = manager.channelOp("archive", { channel: "design" }, "coordinator");
		assert.equal((archived as { archived: boolean }).archived, true);

		await manager.disposeAll();
	});

	it("tracks coordinatorState with default waiting, initialCoordinatorState, and setCoordinatorState change events", async () => {
		const board = new SwarmBoard();
		const manager = new SwarmManager({
			board,
			cwd: "/tmp/repo",
			sessionFactory: async (args) => new MockWorkerSession(args),
		});

		assert.equal(manager.getSnapshot().coordinatorState, "waiting");

		let changes = 0;
		const unsub = manager.subscribe(() => {
			changes++;
		});

		// Setting same state is a no-op
		manager.setCoordinatorState("waiting");
		assert.equal(changes, 0);

		manager.setCoordinatorState("working");
		assert.equal(manager.getSnapshot().coordinatorState, "working");
		assert.equal(changes, 1);

		manager.setCoordinatorState("working");
		assert.equal(changes, 1);

		manager.setCoordinatorState("waiting");
		assert.equal(manager.getSnapshot().coordinatorState, "waiting");
		assert.equal(changes, 2);

		unsub();
		await manager.disposeAll();

		// Also verify initialCoordinatorState option
		const busyManager = new SwarmManager({
			board: new SwarmBoard(),
			cwd: "/tmp/repo",
			initialCoordinatorState: "working",
			sessionFactory: async (args) => new MockWorkerSession(args),
		});
		assert.equal(busyManager.getSnapshot().coordinatorState, "working");
		await busyManager.disposeAll();
	});

	it("records coordinator activity in ring buffer and returns it via getWorkerLog('coordinator')", async () => {
		const board = new SwarmBoard();
		const manager = new SwarmManager({
			board,
			cwd: "/tmp/repo",
			maxLogEntries: 3,
			sessionFactory: async (args) => new MockWorkerSession(args),
		});

		assert.deepEqual(manager.getWorkerLog("coordinator"), []);

		let changes = 0;
		const unsub = manager.subscribe(() => {
			changes++;
		});

		manager.recordCoordinatorActivity("info", "Turn started");
		manager.recordCoordinatorActivity("tool", "▶ swarm status");
		assert.equal(changes, 2);

		// Posting on the board as coordinator is also logged automatically
		board.post({ agent: "coordinator", text: "@dev-1 please check tests" });
		assert.equal(changes, 3);

		const log3 = manager.getWorkerLog("coordinator");
		assert.equal(log3.length, 3);
		assert.equal(log3[0].kind, "info");
		assert.equal(log3[0].text, "Turn started");
		assert.equal(log3[1].kind, "tool");
		assert.equal(log3[1].text, "▶ swarm status");
		assert.equal(log3[2].kind, "message");
		assert.match(log3[2].text, /#1: @dev-1 please check tests/);

		// Ring buffer caps at maxLogEntries (3)
		manager.recordCoordinatorActivity("error", "Rate limited");
		const capped = manager.getWorkerLog("coordinator");
		assert.equal(capped.length, 3);
		assert.equal(capped[0].text, "▶ swarm status");
		assert.equal(capped[2].kind, "error");
		assert.equal(capped[2].text, "Rate limited");

		unsub();
		await manager.disposeAll();
	});

	it("forwards workerExtraSystemPrompt and setWorkerExtraSystemPrompt into spawned workers", async () => {
		const board = new SwarmBoard();
		const promptsByWorker = new Map<string, string>();
		const manager = new SwarmManager({
			board,
			cwd: "/tmp/repo",
			workerExtraSystemPrompt: "<code_comment_guidelines>Initial rule</code_comment_guidelines>",
			sessionFactory: async (args) => {
				promptsByWorker.set(args.workerName, args.systemPromptAppend);
				return new MockWorkerSession(args);
			},
		});

		await manager.addWorker({ name: "w1", brief: "First" }, "coordinator");
		assert.match(promptsByWorker.get("w1")!, /<code_comment_guidelines>Initial rule<\/code_comment_guidelines>/);

		manager.setWorkerExtraSystemPrompt("<code_comment_guidelines>Updated rule</code_comment_guidelines>");
		await manager.addWorker({ name: "w2", brief: "Second" }, "coordinator");
		assert.match(promptsByWorker.get("w2")!, /<code_comment_guidelines>Updated rule<\/code_comment_guidelines>/);

		manager.setWorkerExtraSystemPrompt(undefined);
		await manager.addWorker({ name: "w3", brief: "Third" }, "coordinator");
		assert.doesNotMatch(promptsByWorker.get("w3")!, /code_comment_guidelines/);

		await manager.disposeAll();
	});

	it("enforces maxConcurrentWorkers with FIFO queueing, kill cleanup, and dynamic resizing", async () => {
		const board = new SwarmBoard();
		const sessions = new Map<string, MockWorkerSession>();
		const startOrder: string[] = [];
		let activeTurns = 0;
		let peakConcurrent = 0;

		const manager = new SwarmManager({
			board,
			cwd: "/tmp/repo",
			maxConcurrentWorkers: 2,
			sessionFactory: async (args) => {
				const s = new MockWorkerSession(args, {
					holdPrompt: true,
					onPrompt: () => {
						startOrder.push(args.workerName);
						activeTurns++;
						if (activeTurns > peakConcurrent) peakConcurrent = activeTurns;
					},
				});
				const origRelease = s.releasePrompt.bind(s);
				s.releasePrompt = () => {
					if (s.isStreaming) activeTurns = Math.max(0, activeTurns - 1);
					origRelease();
				};
				sessions.set(args.workerName, s);
				return s;
			},
		});

		const created = await manager.addWorker({ name: "job", n: 4, brief: "Process shard" });
		assert.deepEqual(
			created.map((w) => [w.name, w.state]),
			[
				["job-1", "working"],
				["job-2", "working"],
				["job-3", "queued"],
				["job-4", "queued"],
			],
		);

		const st1 = manager.getStatus();
		assert.equal(st1.maxConcurrentWorkers, 2);
		assert.equal(st1.workingCount, 2);
		assert.equal(st1.queuedCount, 2);
		assert.equal(manager.getSnapshot().maxConcurrentWorkers, 2);
		assert.deepEqual(startOrder, ["job-1", "job-2"]);
		assert.equal(peakConcurrent, 2);

		// Completing job-1 promotes job-3 (FIFO) while job-4 remains queued
		sessions.get("job-1")!.releasePrompt();
		await waitForCondition(
			() =>
				manager.getWorker("job-1")?.state === "waiting" &&
				manager.getWorker("job-3")?.state === "working" &&
				startOrder.length === 3,
		);
		assert.deepEqual(startOrder, ["job-1", "job-2", "job-3"]);
		assert.equal(manager.getWorker("job-4")?.state, "queued");
		assert.equal(peakConcurrent, 2);

		// Raising maxConcurrentWorkers to 3 immediately promotes queued job-4
		manager.setMaxConcurrentWorkers(3);
		await waitForCondition(
			() => manager.getWorker("job-4")?.state === "working" && startOrder.length === 4,
		);
		assert.deepEqual(startOrder, ["job-1", "job-2", "job-3", "job-4"]);
		assert.equal(manager.getStatus().workingCount, 3);
		assert.equal(manager.getStatus().queuedCount, 0);

		// Lowering maxConcurrentWorkers to 1 does not kill active turns, but queues new work
		manager.setMaxConcurrentWorkers(1);
		assert.equal(manager.getWorker("job-2")?.state, "working");
		assert.equal(manager.getWorker("job-3")?.state, "working");
		assert.equal(manager.getWorker("job-4")?.state, "working");

		// Add two more workers -> both queued while 3 turns still run
		await manager.addWorker({ name: "extra", n: 2, brief: "Extra work" });
		assert.equal(manager.getWorker("extra-1")?.state, "queued");
		assert.equal(manager.getWorker("extra-2")?.state, "queued");

		// Killing queued extra-1 removes it cleanly without leaking slots
		await manager.killWorker("extra-1");
		assert.equal(manager.getWorker("extra-1")?.state, "killed");
		assert.equal(manager.getWorker("extra-2")?.state, "queued");

		// Release job-2, job-3, job-4 -> once active turns drop below 1, extra-2 runs
		sessions.get("job-2")!.releasePrompt();
		sessions.get("job-3")!.releasePrompt();
		await waitForCondition(
			() =>
				manager.getWorker("job-2")?.state === "waiting" &&
				manager.getWorker("job-3")?.state === "waiting",
		);
		// Still 1 working (job-4) so extra-2 remains queued
		assert.equal(manager.getWorker("extra-2")?.state, "queued");

		// Killing working job-4 frees the last slot and immediately wakes extra-2
		await manager.killWorker("job-4");
		await waitForCondition(() => manager.getWorker("extra-2")?.state === "working");
		assert.equal(sessions.get("extra-2")!.prompts.length, 1);

		sessions.get("extra-2")!.releasePrompt();
		await waitForCondition(() => manager.getWorker("extra-2")?.state === "waiting");

		assert.throws(() => manager.setMaxConcurrentWorkers(0), /positive integer/);

		await manager.disposeAll();
	});

	it("tracks and persists worker avg TPS only when tpsTrackingEnabled is true", async () => {
		const swarmDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-swarm-tps-"));
		try {
			// 1. Disabled by default: ignores session TPS events and omits workerAvgTps
			const disabledBoard = new SwarmBoard();
			const disabledSessions = new Map<string, MockWorkerSession>();
			const disabledMgr = new SwarmManager({
				board: disabledBoard,
				cwd: "/tmp/repo",
				sessionFactory: async (args) => {
					const s = new MockWorkerSession(args);
					disabledSessions.set(args.workerName, s);
					return s;
				},
			});
			await disabledMgr.addWorker({ name: "idle-w", brief: "Check" });
			const ds = disabledSessions.get("idle-w")!;
			ds.emit({ type: "agent_start" });
			ds.emit({ type: "turn_start" });
			await new Promise((r) => setTimeout(r, 20));
			ds.emit({ type: "message_end", message: { role: "assistant", usage: { output: 100 } } });
			ds.emit({ type: "agent_end", messages: [] });
			assert.equal(disabledMgr.getSnapshot().tpsEnabled, false);
			assert.equal(disabledMgr.getSnapshot().workerAvgTps, undefined);
			await disabledMgr.disposeAll();

			// 2. Enabled: updates live mid-turn, commits on agent_end, persists across reload
			const board1 = new SwarmBoard({ storageDir: swarmDir });
			const sessions1 = new Map<string, MockWorkerSession>();
			const mgr1 = new SwarmManager({
				board: board1,
				cwd: "/tmp/repo",
				swarmDir,
				tpsTrackingEnabled: true,
				sessionFactory: async (args) => {
					const s = new MockWorkerSession(args);
					sessions1.set(args.workerName, s);
					return s;
				},
			});
			await mgr1.addWorker({ name: "speedy", brief: "Build" });
			const s1 = sessions1.get("speedy")!;
			s1.emit({ type: "agent_start" });
			s1.emit({ type: "turn_start" });
			await new Promise((r) => setTimeout(r, 25));
			s1.emit({ type: "message_end", message: { role: "assistant", usage: { output: 50 } } });

			// Live avg TPS available mid-turn before agent_end
			const midSnap = mgr1.getSnapshot();
			assert.equal(midSnap.tpsEnabled, true);
			const midTps = midSnap.workerAvgTps?.speedy;
			assert.ok(typeof midTps === "number" && midTps > 0);
			assert.equal(midSnap.workerAvgTps?.coordinator, undefined);

			// Tool status output stays untouched (no avgTps on WorkerInfo)
			const statusObj = mgr1.getStatus();
			assert.equal("avgTps" in statusObj.workers[0], false);

			s1.emit({ type: "agent_end", messages: [] });
			const finalTps = mgr1.getSnapshot().workerAvgTps?.speedy;
			assert.ok(typeof finalTps === "number" && finalTps > 0);
			await mgr1.disposeAll();

			// 3. Reloading persisted workers restores saved TPS history
			const board2 = new SwarmBoard({ storageDir: swarmDir });
			const mgr2 = new SwarmManager({
				board: board2,
				cwd: "/tmp/repo",
				swarmDir,
				tpsTrackingEnabled: true,
				sessionFactory: async (args) => new MockWorkerSession(args),
			});
			const restoredSnap = mgr2.getSnapshot();
			assert.equal(restoredSnap.tpsEnabled, true);
			assert.equal(restoredSnap.workerAvgTps?.speedy, finalTps);
			await mgr2.disposeAll();
		} finally {
			await fs.rm(swarmDir, { recursive: true, force: true }).catch(() => {});
		}
	});
});

describe("prepareWorkspace", () => {
	it("handles inherit, share (worktree), branch (local clone), and rejects non-git repos", async () => {
		const nonGitDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-swarm-nongit-"));
		const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-swarm-repo-"));
		try {
			const inherited = await prepareWorkspace(nonGitDir, "sw1", "w1", "inherit");
			assert.equal(inherited.cwd, nonGitDir);
			assert.equal(inherited.branch, undefined);
			assert.equal(inherited.cleanup, undefined);

			await assert.rejects(
				() => prepareWorkspace(nonGitDir, "sw1", "w1", "share"),
				/not inside a git repository/,
			);

			// Initialize a real temporary git repo with one commit
			execFileSync("git", ["init", "-q"], { cwd: repoDir });
			execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
			execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
			await fs.writeFile(path.join(repoDir, "README.md"), "hello\n");
			execFileSync("git", ["add", "README.md"], { cwd: repoDir });
			execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

			const shared = await prepareWorkspace(repoDir, "swtest", "wt-worker", "share");
			assert.equal(shared.branch, "swarm/swtest/wt-worker");
			assert.equal((await fs.readFile(path.join(shared.cwd, "README.md"), "utf8")).trim(), "hello");
			await shared.cleanup?.();
			await assert.rejects(() => fs.access(shared.cwd));

			const cloned = await prepareWorkspace(repoDir, "swtest", "br-worker", "branch");
			assert.equal(cloned.branch, "swarm/swtest/br-worker");
			assert.equal((await fs.readFile(path.join(cloned.cwd, "README.md"), "utf8")).trim(), "hello");
			await cloned.cleanup?.();
			await assert.rejects(() => fs.access(cloned.cwd));
		} finally {
			await fs.rm(nonGitDir, { recursive: true, force: true }).catch(() => {});
			await fs.rm(repoDir, { recursive: true, force: true }).catch(() => {});
		}
	});
});

