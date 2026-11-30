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
		"Available swarm tools:",
		"- `swarm`: Manage the swarm (`title`, `add`, `status`, `models`, `model`, `kill`, `channel`).",
		"  - Set a concise title with `swarm({ action: \"title\", title: \"...\" })`.",
		"  - Spawn focused workers with `swarm({ action: \"add\", name, brief, workspace?, model?, fork?, n?, tasks?, channels? })`.",
		"  - Use `workspace: \"share\"` (git worktree) or `\"branch\"` (local git clone) when multiple workers edit code concurrently; use `\"inherit\"` (default) for readers/verifiers or non-overlapping files.",
		"  - Kill finished workers with `swarm({ action: \"kill\", name })` once their work is landed/integrated.",
		"- `post_message`: Post to the shared board. Always `@name`, `@group`, `@all`, or `@#channel` to wake recipients.",
		"- `read_board`: Read board messages (`since`, `limit`, `seqs`, `channel`) or check roster (`status: true`).",
		"- `swarm_wait`: Wait for replies (`since: <last-read-seq>`, `mentions_only: true` by default) instead of polling in a loop.",
		"",
		"Coordination guidelines:",
		"- Give each worker a self-contained brief stating what files/scope it owns, what it must not touch, and what done looks like.",
		"- Workers post `@coordinator [done] <summary>` when finished.",
		`- Maintain the live Overview tab by writing/updating \`${planPath}\` as JSON with schema:`,
		'  `{ "goal": "...", "tasks": [{ "id": "t1", "title": "...", "owner": "worker", "status": "pending|in_progress|done|blocked|failed", "notes": "..." }], "threads": [{ "id": "th1", "title": "...", "channel": "main", "summary": "...", "status": "open|resolved|blocked", "participants": ["coordinator", "worker"] }], "updatedAt": "<iso>" }`',
		"- Users can view the live Swarm Board anytime via `/swarm board` or `alt+s`.",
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
	let boardOverlayOpen = false;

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
		if (!ctx.hasUI) {
			console.log("Swarm board UI requires interactive TUI mode.");
			return;
		}
		if (boardOverlayOpen) {
			return;
		}

		const mgr = ensureManager(ctx);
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
						width: "95%",
						maxHeight: "90%",
						anchor: "center",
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
		description: "Run or manage a Pi Swarm (/swarm <task> | board | status | stop)",
		getArgumentCompletions: (prefix: string) => {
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

			if (lower === "board" || (trimmed === "" && isSwarmActive())) {
				await openBoardOverlay(ctx);
				return;
			}

			if (trimmed === "") {
				const usage = "Usage: /swarm <task> | /swarm board (alt+s) | /swarm status | /swarm stop";
				if (ctx.hasUI) ctx.ui.notify(usage, "info");
				else console.log(usage);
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

	// Restore persisted swarm board on session start if present.
	pi.on("session_start", (_event: SessionStartEvent, ctx: ExtensionContext) => {
		lastCtx = ctx;
		const sessionId = sanitizeSessionId(ctx.sessionManager.getSessionId?.());
		if (manager && managerSessionId !== sessionId) {
			void disposeManager(ctx);
		}
		const boardFile = path.join(getSwarmStorageDir(ctx.cwd, sessionId), "board.jsonl");
		if (fs.existsSync(boardFile)) {
			ensureManager(ctx);
		}
		updateStatusBar(ctx);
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
		await disposeManager(ctx);
	});
}
