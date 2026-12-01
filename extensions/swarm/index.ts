import * as fs from "node:fs";
import * as path from "node:path";
import type {
	BeforeAgentStartEvent,
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionToolContext,
	SessionStartEvent,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { SwarmBoard } from "./board.ts";
import { createSwarmBoardComponent, formatSwarmStatus } from "./board-ui.ts";
import { SwarmManager } from "./manager.ts";
import { createSwarmTools } from "./tools.ts";

function sanitizeSessionId(raw: string | undefined): string {
	const cleaned = (raw ?? "").trim().replace(/[^a-zA-Z0-9_-]/g, "_");
	return cleaned || "default";
}

function getSwarmStorageDir(cwd: string, sessionId: string): string {
	return path.join(cwd, ".pi", "swarm", sessionId);
}

function buildCoordinatorPrompt(planPath: string): string {
	return [
		"<swarm_coordinator>",
		"You are acting as the coordinator of a Pi Swarm.",
		"",
		"Core coordinator rule — do not do the work yourself:",
		"- Delegate all technical work (coding, investigations, builds, tests, fixes) to workers and keep your own turns short. Only run quick read-only lookups inline when needed to frame or dispatch work.",
		"",
		"Available swarm tools:",
		"- `swarm`: Manage the swarm (`title`, `add`, `status`, `models`, `model`, `kill`, `channel`).",
		"  - Set a concise title with `swarm({ action: \"title\", title: \"...\" })`.",
		"  - Spawn focused workers with `swarm({ action: \"add\", name, brief, workspace?, model?, fork?, n?, tasks?, channels? })`.",
		"  - Model choice: leave `model` unset on `add` so workers run on your own model unless the user explicitly asks for another model or quota/capacity runs out. Prefer `swarm({ action: \"model\", ... })` hot-swap over `kill` + `add`.",
		"  - Use `workspace: \"share\"` (git worktree) or `\"branch\"` (local git clone) when multiple workers edit code concurrently; use `\"inherit\"` (default) for readers/verifiers or non-overlapping files.",
		"  - Worker-spawned helpers: workers may `add` their own helpers and may `kill`/`model` only the helpers they added; killing a parent worker does not kill its helpers.",
		"  - Do NOT `kill` workers just because they finished their task — `waiting` workers sleep at zero token cost and stay ready for follow-ups. Only `kill` (retire) a worker via `swarm({ action: \"kill\", name })` when replacing a stuck/looping worker or when permanently retiring a worker after landing its worktree/branch changes.",
		"- `post_message`: Post to the shared board. Always `@name`, `@group`, `@all`, or `@#channel` to wake recipients.",
		"- `read_board`: Read board messages (`since`, `limit`, `seqs`, `channel`) or check roster (`status: true`).",
		"- `swarm_wait`: Wait for replies (`since: <last-read-seq>`, `mentions_only: true` by default) instead of polling in a loop.",
		"",
		"Coordination & board guidelines:",
		"- Give each worker a self-contained brief stating what files/scope it owns, what it must not touch, and what done looks like.",
		"- Workers post `@coordinator [done] <summary>` when finished.",
		"- When you create a swarm, end your reply to the user with the `open_board` hint on its own line (`Run /swarm board (default shortcut alt+s) to open the live board.`). Users can press `z` in `/swarm board` to zoom details.",
		"- When wrapping up the swarm, post a bare `[done] <summary>` (no `@mention`) to the board before replying to the user.",
		`- Maintain the live Overview section by writing \`${planPath}\` with the canonical schema:`,
		'  `{ "goal": { "title": "Short 4-8 word goal title", "line": "One concise sentence (<= 12 words)." }, "tasks": { "worker-a": "Short task description", "worker-b": "Short task description" }, "threads": [{ "id": "t-core", "title": "Outcome-based group title", "goal": "What this group delivers.", "tasks": ["worker-a", "worker-b"] }] }`',
		"- Rewrite `plan.json` when adding workers, moving work, or changing the goal; never put status or blockers in `plan.json`.",
		"</swarm_coordinator>",
	].join("\n");
}

function formatNotifyStatus(manager: SwarmManager): string {
	const snap = manager.getSnapshot();
	const compact = formatSwarmStatus(snap);
	const titlePart = snap.title ? ` (${snap.title})` : "";
	if (!compact) {
		return `🐝 swarm${titlePart} · idle · #${snap.head}`;
	}
	return `${compact}${titlePart}`;
}

export default function (pi: ExtensionAPI) {
	let manager: SwarmManager | undefined;
	let managerSessionId: string | undefined;
	let unsubscribeManager: (() => void) | undefined;
	let lastCtx: ExtensionContext | undefined;
	let coordinatorActive = false;
	let coordinatorBusy = false;
	let boardOverlayOpen = false;

	const NO_ACTIVE_SWARM_MSG =
		"No active swarm in this session. Start one with /swarm <task>.";

	function updateStatusBar(ctx?: ExtensionContext): void {
		const activeCtx = ctx ?? lastCtx;
		if (!activeCtx?.hasUI) return;
		if (!manager) {
			activeCtx.ui.setStatus("swarm", undefined);
			return;
		}
		const statusText = formatSwarmStatus(manager.getSnapshot());
		if (statusText) {
			activeCtx.ui.setStatus("swarm", statusText);
		} else if (coordinatorActive) {
			activeCtx.ui.setStatus("swarm", `🐝 swarm · idle · #${manager.board.getHead()}`);
		} else {
			activeCtx.ui.setStatus("swarm", undefined);
		}
	}

	function ensureManager(ctx: ExtensionContext): SwarmManager {
		lastCtx = ctx;
		const sessionId = sanitizeSessionId(ctx.sessionManager.getSessionId?.());
		if (manager && managerSessionId === sessionId) {
			return manager;
		}

		if (manager) {
			unsubscribeManager?.();
			unsubscribeManager = undefined;
			void manager.disposeAll().catch(() => {});
			manager = undefined;
		}

		const storageDir = getSwarmStorageDir(ctx.cwd, sessionId);
		const board = new SwarmBoard({ storageDir });
		const mgr = new SwarmManager({
			board,
			cwd: ctx.cwd,
			swarmId: sessionId,
			swarmDir: storageDir,
			modelRegistry: ctx.modelRegistry,
			initialCoordinatorState: coordinatorBusy ? "working" : "waiting",
			getCoordinatorModel: () => (lastCtx ?? ctx).model,
			getCoordinatorSessionFile: () =>
				(lastCtx ?? ctx).sessionManager.getSessionFile?.(),
			toolFactory: (name, m) => createSwarmTools(name, () => m),
		});

		manager = mgr;
		managerSessionId = sessionId;
		unsubscribeManager = mgr.subscribe(() => {
			updateStatusBar();
		});
		updateStatusBar(ctx);
		return mgr;
	}

	async function disposeManager(ctx?: ExtensionContext): Promise<void> {
		unsubscribeManager?.();
		unsubscribeManager = undefined;
		const current = manager;
		manager = undefined;
		managerSessionId = undefined;
		coordinatorActive = false;
		coordinatorBusy = false;
		if (current) {
			await current.disposeAll().catch(() => {});
		}
		const activeCtx = ctx ?? lastCtx;
		if (activeCtx?.hasUI) {
			activeCtx.ui.setStatus("swarm", undefined);
		}
	}

	function isSwarmActive(): boolean {
		if (coordinatorActive) return true;
		if (!manager) return false;
		const snap = manager.getSnapshot();
		return snap.workers.length > 0 || snap.head > 0 || snap.messages.length > 0;
	}

	async function openBoardOverlay(ctx: ExtensionContext): Promise<void> {
		lastCtx = ctx;
		if (!isSwarmActive()) {
			if (ctx.hasUI) ctx.ui.notify(NO_ACTIVE_SWARM_MSG, "info");
			else console.log(NO_ACTIVE_SWARM_MSG);
			return;
		}
		if (!ctx.hasUI) {
			console.log("Swarm board UI requires interactive TUI mode.");
			return;
		}
		if (boardOverlayOpen) {
			return;
		}

		const mgr = manager ?? ensureManager(ctx);
		boardOverlayOpen = true;
		try {
			await ctx.ui.custom<void>(
				(tui, theme, _kb, done) =>
					createSwarmBoardComponent({
						tui,
						theme,
						done: () => done(undefined),
						getSnapshot: () => mgr.getSnapshot(),
						getWorkerLog: (name) => mgr.getWorkerLog(name),
						subscribe: (listener) => mgr.subscribe(listener),
						onPost: (text, channel) => {
							try {
								mgr.board.post({
									agent: "user",
									text,
									channel,
								});
							} catch (err) {
								const msg = err instanceof Error ? err.message : String(err);
								ctx.ui.notify(`Failed to post: ${msg}`, "error");
							}
						},
					}),
				{
					overlay: true,
					overlayOptions: {
						width: "100%",
						maxHeight: "100%",
						anchor: "top-left",
						row: 0,
						col: 0,
						margin: 0,
					},
				},
			);
		} finally {
			boardOverlayOpen = false;
			updateStatusBar(ctx);
		}
	}

	// Register the 4 swarm tools for the coordinator, lazily initializing the session manager.
	const baseTools = createSwarmTools("coordinator", () => {
		if (!manager) {
			throw new Error("Swarm manager is not initialized.");
		}
		return manager;
	});

	for (const tool of baseTools) {
		const wrapped: ToolDefinition = {
			...tool,
			execute: async (toolCallId, params, signal, onUpdate, ctx: ExtensionToolContext) => {
				lastCtx = ctx;
				ensureManager(ctx);
				if (
					tool.name === "post_message" ||
					(tool.name === "swarm" &&
						typeof params === "object" &&
						params !== null &&
						["add", "title", "channel"].includes(
							String((params as { action?: unknown }).action),
						))
				) {
					coordinatorActive = true;
					updateStatusBar(ctx);
				}
				const result = await tool.execute(toolCallId, params, signal, onUpdate, ctx);
				updateStatusBar(ctx);
				return result;
			},
		};
		pi.registerTool(wrapped);
	}

	// Register `/swarm` command.
	pi.registerCommand("swarm", {
		description:
			"Start a swarm (/swarm <task>), or manage an active swarm (board | status | stop)",
		getArgumentCompletions: (prefix: string) => {
			if (!isSwarmActive()) {
				return null;
			}
			const trimmed = prefix.trim().toLowerCase();
			const subcommands = [
				{ value: "board", label: "board", description: "Open the live Swarm Board overlay (alt+s)" },
				{ value: "status", label: "status", description: "Show current swarm status" },
				{ value: "stop", label: "stop", description: "Stop and dispose the active swarm" },
			];
			const filtered = subcommands.filter((item) => item.value.startsWith(trimmed));
			return filtered.length > 0 ? filtered : null;
		},
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			lastCtx = ctx;
			const trimmed = args.trim();
			const lower = trimmed.toLowerCase();

			if (lower === "board" || trimmed === "") {
				await openBoardOverlay(ctx);
				return;
			}

			if (lower === "status") {
				const msg = manager
					? formatNotifyStatus(manager)
					: "No active swarm in this session.";
				if (ctx.hasUI) ctx.ui.notify(msg, "info");
				else console.log(msg);
				return;
			}

			if (lower === "stop") {
				await disposeManager(ctx);
				const msg = "Swarm stopped and all workers disposed.";
				if (ctx.hasUI) ctx.ui.notify(msg, "info");
				else console.log(msg);
				return;
			}

			// `/swarm <task>`
			coordinatorActive = true;
			ensureManager(ctx);
			updateStatusBar(ctx);

			const taskMessage = trimmed;
			if (ctx.isIdle()) {
				pi.sendUserMessage(taskMessage);
			} else {
				pi.sendUserMessage(taskMessage, { deliverAs: "followUp" });
			}
		},
	});

	// Register `alt+s` shortcut to open the live Swarm Board overlay.
	pi.registerShortcut("alt+s", {
		description: "Open the live Swarm Board overlay",
		handler: async (ctx: ExtensionContext) => {
			await openBoardOverlay(ctx);
		},
	});

	// Restore persisted swarm board/workers on session start if present.
	pi.on("session_start", (_event: SessionStartEvent, ctx: ExtensionContext) => {
		lastCtx = ctx;
		coordinatorBusy = false;
		const sessionId = sanitizeSessionId(ctx.sessionManager.getSessionId?.());
		if (manager && managerSessionId !== sessionId) {
			void disposeManager(ctx);
		}
		const storageDir = getSwarmStorageDir(ctx.cwd, sessionId);
		const boardFile = path.join(storageDir, "board.jsonl");
		const workersFile = path.join(storageDir, "workers.json");
		if (fs.existsSync(boardFile) || fs.existsSync(workersFile)) {
			coordinatorActive = true;
			ensureManager(ctx);
		}
		updateStatusBar(ctx);
	});

	// Track live coordinator working/waiting state across agent turns.
	pi.on("agent_start", (_event, ctx: ExtensionContext) => {
		lastCtx = ctx;
		coordinatorBusy = true;
		manager?.setCoordinatorState("working");
	});

	pi.on("agent_end", (_event, ctx: ExtensionContext) => {
		lastCtx = ctx;
		coordinatorBusy = false;
		manager?.setCoordinatorState("waiting");
	});

	// Inject coordinator instructions when coordinator mode is active.
	pi.on("before_agent_start", (event: BeforeAgentStartEvent, ctx: ExtensionContext) => {
		lastCtx = ctx;
		if (!coordinatorActive) {
			return;
		}
		const mgr = ensureManager(ctx);
		const planPath = path.join(
			mgr.swarmDir ?? getSwarmStorageDir(ctx.cwd, mgr.swarmId),
			"plan.json",
		);
		return {
			systemPrompt: `${event.systemPrompt}\n\n${buildCoordinatorPrompt(planPath)}`,
		};
	});

	// Clean up all workers and status bar on session shutdown.
	pi.on("session_shutdown", async (_event, ctx: ExtensionContext) => {
		coordinatorBusy = false;
		await disposeManager(ctx);
	});
}
