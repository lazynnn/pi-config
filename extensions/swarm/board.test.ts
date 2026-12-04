import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SwarmBoard, parseMentions } from "./board.ts";
import type { BoardEvent, SwarmPlan } from "./types.ts";

function makeTempDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "swarm-board-test-"));
}

describe("parseMentions", () => {
	it("extracts @mentions and @#channel mentions without duplicates", () => {
		const res = parseMentions(
			"@coordinator please sync with @board-dev, @worker_1, @board-dev and @#backend-api (@#design-v2).",
		);
		assert.deepEqual(res.mentions, ["coordinator", "board-dev", "worker_1"]);
		assert.deepEqual(res.channelMentions, ["backend-api", "design-v2"]);
	});

	it("ignores email addresses and non-mention @ characters", () => {
		const res = parseMentions(
			"Contact admin@example.com or user_1@sub.domain.org, ping @alice and @#ops!",
		);
		assert.deepEqual(res.mentions, ["alice"]);
		assert.deepEqual(res.channelMentions, ["ops"]);
	});

	it("handles @all and @#main parsing", () => {
		const res = parseMentions("@all please check @#main and @worker");
		assert.deepEqual(res.mentions, ["all", "worker"]);
		assert.deepEqual(res.channelMentions, ["main"]);
	});

	it("ignores mentions inside inline code spans while parsing real mentions outside", () => {
		const res = parseMentions(
			"Post `@coordinator [done]` or ``use `@all` and `@#backend` `` when ready; @verifier please check @#qa.",
		);
		assert.deepEqual(res.mentions, ["verifier"]);
		assert.deepEqual(res.channelMentions, ["qa"]);

		// Unclosed stray backtick should not swallow real mentions
		const unclosed = parseMentions("stray ` here @alice and @#ops");
		assert.deepEqual(unclosed.mentions, ["alice"]);
		assert.deepEqual(unclosed.channelMentions, ["ops"]);
	});

	it("ignores mentions inside fenced code blocks while parsing real mentions outside", () => {
		const text = [
			"@coordinator summary below:",
			"```ts",
			"// @worker-1 @all @#backend",
			'const cmd = "@verifier [done]";',
			"```",
			"Also check:",
			"~~~",
			"@worker-2 @#ops",
			"~~~",
			"Real ping for @board-dev and @#design.",
		].join("\n");

		const res = parseMentions(text);
		assert.deepEqual(res.mentions, ["coordinator", "board-dev"]);
		assert.deepEqual(res.channelMentions, ["design"]);
	});

	it("allows posting `@#main` inside inline code without triggering @#main rejection", () => {
		const board = new SwarmBoard();
		const msg = board.post({
			agent: "coordinator",
			text: "Do not use `@#main`; use @all instead.",
		});
		assert.deepEqual(msg.mentions, ["all"]);
		assert.deepEqual(msg.channelMentions, []);
	});
});

describe("SwarmBoard messages, seq numbering, and title", () => {
	it("assigns monotonic 1-based seq numbers and defaults channel to main", () => {
		const board = new SwarmBoard({ title: "Initial Swarm" });
		assert.equal(board.getHead(), 0);
		assert.equal(board.getTitle(), "Initial Swarm");

		const m1 = board.post({ agent: "coordinator", text: "hello @dev" });
		const m2 = board.post({ agent: "dev", text: "working on it" });

		assert.equal(m1.seq, 1);
		assert.equal(m1.channel, "main");
		assert.deepEqual(m1.mentions, ["dev"]);
		assert.equal(m2.seq, 2);
		assert.equal(board.getHead(), 2);
		assert.equal(board.getMessages().length, 2);

		board.setTitle("Updated Swarm");
		assert.equal(board.getTitle(), "Updated Swarm");
	});

	it("rejects @#main mentions with a clear error telling caller to use @all", () => {
		const board = new SwarmBoard();
		assert.throws(
			() => board.post({ agent: "dev", text: "heads up @#main" }),
			/@all/,
		);
		assert.equal(board.getHead(), 0);
	});

	it("rejects null, undefined, empty, and non-string titles in setTitle", () => {
		const board = new SwarmBoard({ title: null as unknown as string });
		assert.equal(board.getTitle(), "");

		board.setTitle("  Valid Title  ");
		assert.equal(board.getTitle(), "Valid Title");

		for (const bad of [null, undefined, "", "   ", 123, {}]) {
			assert.throws(
				() => board.setTitle(bad as unknown as string),
				/non-empty string/i,
			);
		}
		assert.equal(board.getTitle(), "Valid Title");
	});
});

describe("SwarmBoard channels", () => {
	it("always has main channel and forbids archiving main", () => {
		const board = new SwarmBoard();
		const main = board.getChannel("main");
		assert.ok(main);
		assert.equal(main.name, "main");
		assert.equal(main.archived, false);

		assert.throws(() => board.archiveChannel("main"), /main/);
		assert.throws(
			() => board.createChannel("main", "dup", "coordinator"),
			/already exists/,
		);
	});

	it("supports create, list, get, subscribe, unsubscribe, and archive", () => {
		const board = new SwarmBoard();
		const created = board.createChannel("design", "API design", "architect");
		assert.equal(created.name, "design");
		assert.equal(created.topic, "API design");
		assert.equal(created.createdBy, "architect");
		assert.equal(created.archived, false);
		assert.deepEqual(created.subscribers, []);

		const sub1 = board.subscribeChannel("design", "architect");
		assert.deepEqual(sub1.subscribers, ["architect"]);
		// Idempotent subscribe
		const sub2 = board.subscribeChannel("design", "architect");
		assert.deepEqual(sub2.subscribers, ["architect"]);
		board.subscribeChannel("design", "board-dev");

		const unsub = board.unsubscribeChannel("design", "architect");
		assert.deepEqual(unsub.subscribers, ["board-dev"]);

		const list = board.listChannels();
		assert.deepEqual(
			list.map((c) => c.name),
			["main", "design"],
		);

		// Posting to active channel succeeds
		const msg = board.post({
			agent: "board-dev",
			channel: "design",
			text: "proposal ready",
		});
		assert.equal(msg.channel, "design");

		// Archiving prevents future posts and subscriptions
		const archived = board.archiveChannel("design");
		assert.equal(archived.archived, true);
		assert.equal(board.getChannel("design")?.archived, true);

		assert.throws(
			() => board.post({ agent: "board-dev", channel: "design", text: "late" }),
			/archived/,
		);
		assert.throws(
			() => board.subscribeChannel("design", "verifier"),
			/archived/,
		);
		assert.throws(
			() => board.post({ agent: "board-dev", channel: "nope", text: "hi" }),
			/Unknown channel/,
		);
	});
});

describe("SwarmBoard JSONL persistence and readPlan", () => {
	it("persists and reloads messages, channels, subscriptions, archives, and title", () => {
		const dir = makeTempDir();
		try {
			const b1 = new SwarmBoard({ storageDir: dir, title: "Init" });
			b1.setTitle("Alpha Build");
			b1.createChannel("backend", "Server work", "coordinator");
			b1.subscribeChannel("backend", "dev-1");
			b1.subscribeChannel("backend", "dev-2");
			b1.unsubscribeChannel("backend", "dev-2");
			b1.createChannel("old", "Legacy", "coordinator");
			b1.archiveChannel("old");
			b1.post({ agent: "coordinator", text: "@dev-1 start" });
			b1.post({ agent: "dev-1", channel: "backend", text: "on it" });

			// Append a corrupted trailing line to verify resilient reload
			fs.appendFileSync(path.join(dir, "board.jsonl"), "{not-valid-json\n", "utf8");

			const b2 = new SwarmBoard({ storageDir: dir });
			assert.equal(b2.getTitle(), "Alpha Build");
			assert.equal(b2.getHead(), 2);
			assert.equal(b2.getMessages().length, 2);
			assert.equal(b2.getMessages()[1]?.channel, "backend");

			const backend = b2.getChannel("backend");
			assert.ok(backend);
			assert.deepEqual(backend.subscribers, ["dev-1"]);
			assert.equal(backend.archived, false);

			const old = b2.getChannel("old");
			assert.ok(old);
			assert.equal(old.archived, true);

			// Subsequent posts continue seq monotonically
			const m3 = b2.post({ agent: "dev-1", text: "done" });
			assert.equal(m3.seq, 3);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("readPlan returns parsed SwarmPlan when valid and null when missing/invalid/in-memory", () => {
		const inMem = new SwarmBoard();
		assert.equal(inMem.readPlan(), null);

		const dir = makeTempDir();
		try {
			const board = new SwarmBoard({ storageDir: dir });
			assert.equal(board.readPlan(), null);

			const planPath = path.join(dir, "plan.json");
			fs.writeFileSync(planPath, "{bad json", "utf8");
			assert.equal(board.readPlan(), null);

			fs.writeFileSync(planPath, JSON.stringify({ foo: "bar" }), "utf8");
			assert.equal(board.readPlan(), null);

			const plan: SwarmPlan = {
				goal: "Ship swarm board",
				tasks: [{ id: "t1", title: "Write board.ts", status: "done" }],
				threads: [{ title: "API", status: "open" }],
				updatedAt: "2026-12-01T00:00:00Z",
			};
			fs.writeFileSync(planPath, JSON.stringify(plan), "utf8");
			assert.deepEqual(board.readPlan(), plan);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("ignores corrupt or non-string title records during JSONL replay", () => {
		const dir = makeTempDir();
		try {
			const b1 = new SwarmBoard({ storageDir: dir });
			b1.setTitle("Safe Title");

			const boardFile = path.join(dir, "board.jsonl");
			fs.appendFileSync(
				boardFile,
				[
					JSON.stringify({ type: "title", title: null }),
					JSON.stringify({ type: "title", title: 42 }),
					JSON.stringify({ type: "title", title: "   " }),
					JSON.stringify({ type: "title" }),
				].join("\n") + "\n",
				"utf8",
			);

			const b2 = new SwarmBoard({ storageDir: dir });
			assert.equal(b2.getTitle(), "Safe Title");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("normalizes malformed plan.json entries with null titles, tasks, and threads", () => {
		const dir = makeTempDir();
		try {
			const board = new SwarmBoard({ storageDir: dir });
			const planPath = path.join(dir, "plan.json");

			fs.writeFileSync(
				planPath,
				JSON.stringify({
					goal: "Harden swarm",
					tasks: [
						null,
						"not-an-object",
						{ id: null, title: null, status: "bogus", owner: null, notes: 123 },
						{ id: "t2", title: "Fix crash", status: "done", owner: "board-dev" },
					],
					threads: [
						null,
						{
							title: null,
							status: "invalid",
							participants: ["board-dev", null, 5, ""],
							tasks: [null, "Subtask A", { id: null, title: null, status: "done" }],
						},
					],
					updatedAt: null,
				}),
				"utf8",
			);

			const normalized = board.readPlan();
			assert.ok(normalized);
			assert.equal(normalized.goal, "Harden swarm");
			assert.equal(normalized.updatedAt, undefined);
			assert.deepEqual(normalized.tasks, [
				{ id: "task-3", title: "Untitled task", status: "pending" },
				{ id: "t2", title: "Fix crash", status: "done", owner: "board-dev" },
			]);
			assert.deepEqual(normalized.threads, [
				{
					title: "Untitled thread",
					participants: ["board-dev"],
					tasks: [
						{ id: "task-2", title: "Subtask A", status: "pending" },
						{ id: "task-3", title: "Untitled task", status: "done" },
					],
				},
			]);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("preserves canonical plan.json shape and falls back to thread.topic when title is missing", () => {
		const dir = makeTempDir();
		try {
			const board = new SwarmBoard({ storageDir: dir });
			const planPath = path.join(dir, "plan.json");

			const canonical = {
				goal: {
					title: "Ship Pi Swarm v1",
					line: "Align board, manager, TUI, and skill.",
				},
				tasks: {
					"board-dev": "Harden board.ts and readPlan()",
					"wiring-dev": "Update SKILL.md and prompts",
					"bad-entry": null,
				},
				threads: [
					{
						id: "t-core",
						title: "Core Board & Wiring",
						goal: "Stabilize board persistence and coordinator instructions.",
						tasks: ["board-dev", "wiring-dev", null, ""],
					},
					{
						id: "t-legacy",
						topic: "Legacy Topic Fallback",
						tasks: ["tui-dev"],
					},
				],
			};

			fs.writeFileSync(planPath, JSON.stringify(canonical), "utf8");
			const parsed = board.readPlan() as unknown as Record<string, unknown>;
			assert.ok(parsed);
			assert.deepEqual(parsed, {
				goal: {
					title: "Ship Pi Swarm v1",
					line: "Align board, manager, TUI, and skill.",
				},
				tasks: {
					"board-dev": "Harden board.ts and readPlan()",
					"wiring-dev": "Update SKILL.md and prompts",
				},
				threads: [
					{
						id: "t-core",
						title: "Core Board & Wiring",
						goal: "Stabilize board persistence and coordinator instructions.",
						tasks: ["board-dev", "wiring-dev"],
					},
					{
						id: "t-legacy",
						title: "Legacy Topic Fallback",
						tasks: ["tui-dev"],
					},
				],
			});
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("SwarmBoard read() filtering", () => {
	it("supports since, limit, seqs, and channel/viewer filters", () => {
		const board = new SwarmBoard();
		board.createChannel("design", "Design", "coordinator");
		board.createChannel("ops", "Ops", "coordinator");
		board.subscribeChannel("design", "alice");

		for (let i = 1; i <= 25; i++) {
			board.post({ agent: "coordinator", text: `main-${i}` });
		}
		board.post({ agent: "alice", channel: "design", text: "design-1" }); // seq 26
		board.post({ agent: "bob", channel: "ops", text: "ops-1" }); // seq 27

		// Default limit 20, default view is main only
		const def = board.read();
		assert.equal(def.head, 27);
		assert.equal(def.messages.length, 20);
		assert.equal(def.messages[0]?.seq, 6);
		assert.equal(def.messages[19]?.seq, 25);

		// since returns oldest messages strictly after since, up to limit
		const after = board.read({ since: 22, limit: 2 });
		assert.deepEqual(
			after.messages.map((m) => m.seq),
			[23, 24],
		);

		// channel "*" includes all channels
		const all = board.read({ channel: "*", since: 24 });
		assert.deepEqual(
			all.messages.map((m) => m.seq),
			[25, 26, 27],
		);

		// specific channel
		const ops = board.read({ channel: "ops" });
		assert.deepEqual(
			ops.messages.map((m) => m.text),
			["ops-1"],
		);

		// default viewer view: main + viewerChannels
		const viewerView = board.read({
			viewerChannels: ["design"],
			since: 24,
		});
		assert.deepEqual(
			viewerView.messages.map((m) => m.seq),
			[25, 26],
		);

		// viewer subscription fallback when viewerChannels omitted
		const viewerSubView = board.read({ viewer: "alice", since: 24 });
		assert.deepEqual(
			viewerSubView.messages.map((m) => m.seq),
			[25, 26],
		);

		// seqs exact match ignores since and limit, omits missing
		const exact = board.read({ seqs: [27, 2, 999, 26], since: 25, limit: 1 });
		assert.deepEqual(
			exact.messages.map((m) => m.seq),
			[2, 26, 27],
		);
	});
});

describe("SwarmBoard wait() wakeups", () => {
	it("resolves immediately when matching messages already exist after since", async () => {
		const board = new SwarmBoard();
		board.post({ agent: "coordinator", text: "hi @other" }); // seq 1
		board.post({ agent: "coordinator", text: "hi @dev-1" }); // seq 2

		const res = await board.wait({ since: 0, agent: "dev-1" });
		assert.equal(res.head, 2);
		assert.equal(res.aborted, undefined);
		assert.deepEqual(
			res.messages.map((m) => m.seq),
			[2],
		);
	});

	it("wakes asynchronously on direct @mention, group prefix, @all, and @#channel", async () => {
		const board = new SwarmBoard();
		board.createChannel("backend", "Backend", "coordinator");

		// Direct mention
		const pDirect = board.wait({ since: 0, agent: "worker-1", group: "worker" });
		// Non-matching posts should not wake
		board.post({ agent: "worker-1", text: "@worker-1 self post" }); // own message ignored
		board.post({ agent: "coordinator", text: "@other-agent hi" });
		// Matching post
		board.post({ agent: "coordinator", text: "ping @worker-1" });
		const rDirect = await pDirect;
		assert.deepEqual(
			rDirect.messages.map((m) => m.seq),
			[3],
		);

		// Group prefix mention
		const pGroup = board.wait({ since: 3, agent: "worker-1", group: "worker" });
		board.post({ agent: "coordinator", text: "attention @worker" });
		const rGroup = await pGroup;
		assert.deepEqual(
			rGroup.messages.map((m) => m.seq),
			[4],
		);

		// @all mention
		const pAll = board.wait({ since: 4, agent: "worker-1" });
		board.post({ agent: "coordinator", text: "@all standup" });
		const rAll = await pAll;
		assert.deepEqual(
			rAll.messages.map((m) => m.seq),
			[5],
		);

		// @#channel mention
		const pChannel = board.wait({
			since: 5,
			agent: "worker-1",
			channels: ["backend"],
		});
		board.post({ agent: "coordinator", text: "review @#backend please" });
		const rChannel = await pChannel;
		assert.deepEqual(
			rChannel.messages.map((m) => m.seq),
			[6],
		);
	});

	it("supports mentionsOnly: false with channel scoping", async () => {
		const board = new SwarmBoard();
		board.createChannel("backend", "Backend", "coordinator");
		board.createChannel("frontend", "Frontend", "coordinator");

		const p = board.wait({
			since: 0,
			agent: "dev-1",
			mentionsOnly: false,
			channels: ["backend"],
		});

		// Own message ignored
		board.post({ agent: "dev-1", text: "self" });
		// Unsubscribed channel ignored
		board.post({ agent: "dev-2", channel: "frontend", text: "css tweak" });
		// Subscribed channel wakes
		board.post({ agent: "dev-2", channel: "backend", text: "db migrated" });

		const res = await p;
		assert.deepEqual(
			res.messages.map((m) => m.seq),
			[3],
		);

		// When channels omitted, mentionsOnly: false matches any channel
		const pAny = board.wait({
			since: 3,
			agent: "dev-1",
			mentionsOnly: false,
		});
		board.post({ agent: "dev-2", channel: "frontend", text: "ui ready" });
		const resAny = await pAny;
		assert.deepEqual(
			resAny.messages.map((m) => m.seq),
			[4],
		);
	});

	it("handles AbortSignal both pre-aborted and aborted while parked", async () => {
		const board = new SwarmBoard();

		const pre = new AbortController();
		pre.abort();
		const rPre = await board.wait({
			since: 0,
			agent: "dev-1",
			signal: pre.signal,
		});
		assert.equal(rPre.aborted, true);
		assert.deepEqual(rPre.messages, []);

		const ac = new AbortController();
		const p = board.wait({ since: 0, agent: "dev-1", signal: ac.signal });
		ac.abort();
		const rParked = await p;
		assert.equal(rParked.aborted, true);
		assert.deepEqual(rParked.messages, []);
	});
});

describe("SwarmBoard subscribe()", () => {
	it("emits lifecycle events and supports unsubscribing", () => {
		const board = new SwarmBoard();
		const events: BoardEvent[] = [];
		const unsub = board.subscribe((e) => events.push(e));

		board.setTitle("Test");
		board.createChannel("dev", "Dev", "coordinator");
		board.subscribeChannel("dev", "alice");
		board.post({ agent: "alice", channel: "dev", text: "hello" });

		unsub();
		board.post({ agent: "alice", channel: "dev", text: "after unsub" });

		assert.deepEqual(
			events.map((e) => e.type),
			["title_changed", "channel_created", "channel_updated", "message"],
		);
	});
});
