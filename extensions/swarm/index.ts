import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
	type BeforeAgentStartEvent,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	type ExtensionToolContext,
	getAgentDir,
	type SessionStartEvent,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
	TPS_TRACKER_PING_EVENT,
	TPS_TRACKER_READY_EVENT,
} from "../tps-tracker/tracker.ts";
import { SwarmBoard } from "./board.ts";
import { createSwarmBoardComponent, formatSwarmStatus } from "./board-ui.ts";
import {
	getGlobalSwarmConfigPath,
	getProjectSwarmConfigPath,
	loadSwarmConfig,
	MAX_CONCURRENT_WORKERS_ENV,
	parsePositiveInt,
	saveSwarmConfig,
	type SwarmConfigSource,
} from "./config.ts";
import { SwarmManager } from "./manager.ts";
import { createSwarmTools } from "./tools.ts";

const SKILL_PATH = fileURLToPath(
	new URL("../../skills/swarm/SKILL.md", import.meta.url),
);

const FALLBACK_COORDINATOR_GUIDE = [
	"You coordinate a swarm of Pi workers over the shared message board using `swarm`, `post_message`, `read_board`, and `swarm_wait`.",
	"Delegate technical work to workers, reuse `waiting` workers via `@name` before spawning new ones, wait with `swarm_wait{since}`, and leave finished workers `waiting`.",
].join("\n");

let cachedSkillBody: string | undefined;

function loadCoordinatorGuide(): string {
	if (cachedSkillBody !== undefined) {
		return cachedSkillBody;
	}
	try {
		const raw = fs.readFileSync(SKILL_PATH, "utf8");
		cachedSkillBody = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, "").trim();
		return cachedSkillBody || FALLBACK_COORDINATOR_GUIDE;
	} catch {
		return FALLBACK_COORDINATOR_GUIDE;
	}
}

function sanitizeSessionId(raw: string | undefined): string {
	const cleaned = (raw ?? "").trim().replace(/[^a-zA-Z0-9_-]/g, "_");
	return cleaned || "default";
}

function getSwarmStorageDir(cwd: string, sessionId: string): string {
	return path.join(cwd, ".pi", "swarm", sessionId);
}

function buildCoordinatorPrompt(
	storageDir: string,
	maxConcurrentWorkers: number,
): string {
	const planPath = path.join(storageDir, "plan.json");
	const guide = loadCoordinatorGuide();
	return [
		"<swarm_coordinator>",
		guide,
		"",
		`Session \`plan.json\` path: \`${planPath}\``,
		`Max concurrent workers: ${maxConcurrentWorkers} (workers beyond this limit queue automatically until a turn slot opens)`,
		"</swarm_coordinator>",
	].join("\n");
}

function wrapSwarmTaskMessage(task: string): string {
	return `Coordinate this request as a Pi Swarm following your swarm coordinator instructions.\n\n${task}`;
}

function summarizeToolArgs(args: unknown): string {
	if (!args || typeof args !== "object") return "";
	try {
		const json = JSON.stringify(args);
		return json.length > 120 ? `${json.slice(0, 117)}...` : json;
	} catch {
		return "";
	}
}

function extractAssistantText(message: unknown): string {
	if (!message || typeof message !== "object") return "";
	const msg = message as { role?: unknown; content?: unknown };
	if (msg.role !== "assistant") return "";
	if (typeof msg.content === "string") return msg.content.trim();
	if (Array.isArray(msg.content)) {
		const parts: string[] = [];
		for (const block of msg.content) {
			if (
				block &&
				typeof block === "object" &&
				(block as { type?: unknown }).type === "text" &&
				typeof (block as { text?: unknown }).text === "string"
			) {
				parts.push((block as { text: string }).text);
			}
		}
		return parts.join(" ").replace(/\s+/g, " ").trim();
	}
	return "";
}

function extractCodeCommentGuidelines(
	systemPrompt: string | undefined,
): string | undefined {
	if (typeof systemPrompt !== "string") return undefined;
	const match = systemPrompt.match(
		/<code_comment_guidelines>[\s\S]*?<\/code_comment_guidelines>/,
	);
	return match ? match[0] : undefined;
}

function resolveAgentDirSafe(): string | undefined {
	try {
		return typeof getAgentDir === "function" ? getAgentDir() : undefined;
	} catch {
		return undefined;
	}
}

function formatConfigSource(
	source: SwarmConfigSource,
	globalPath: string,
	projectPath: string,
): string {
	switch (source) {
		case "default":
			return "default";
		case "global":
			return `global (${globalPath})`;
		case "project":
			return `project (${projectPath})`;
		case "env":
			return `env ${MAX_CONCURRENT_WORKERS_ENV}`;
		case "runtime":
			return "runtime override";
	}
}

function formatNotifyStatus(manager: SwarmManager): string {
	const snap = manager.getSnapshot();
	const compact = formatSwarmStatus(snap);
	const titlePart = snap.title ? ` (${snap.title})` : "";
	const maxPart =
		typeof snap.maxConcurrentWorkers === "number"
			? ` · max ${snap.maxConcurrentWorkers}`
			: "";
	if (!compact) {
		return `🐝 swarm${titlePart} · idle · #${snap.head}${maxPart}`;
	}
	return `${compact}${maxPart}${titlePart}`;
}

export default function (pi: ExtensionAPI) {
	let manager: SwarmManager | undefined;
	let managerSessionId: string | undefined;
	let unsubscribeManager: (() => void) | undefined;
	let unsubscribeBoardWakeup: (() => void) | undefined;
	let lastCtx: ExtensionContext | undefined;
	let coordinatorActive = false;
	let coordinatorBusy = false;
	let boardOverlayOpen = false;
	let activeCoordinatorWaits = 0;
	let pendingWakeupTimer: ReturnType<typeof setTimeout> | undefined;
	let pendingWakeupInfo: { seq: number; agent: string } | undefined;
	let workerExtraSystemPrompt: string | undefined;
	let runtimeMaxConcurrentWorkers: number | undefined;
	let tpsTrackerDetected = false;

	const NO_ACTIVE_SWARM_MSG =
		"No active swarm in this session. Start one with /swarm <task>.";
	const WAKEUP_DEBOUNCE_MS = 150;

	pi.events?.on(TPS_TRACKER_READY_EVENT, () => {
		tpsTrackerDetected = true;
		manager?.setTpsTrackingEnabled(true);
	});

	function detectTpsTracker(): boolean {
		if (tpsTrackerDetected) {
			manager?.setTpsTrackingEnabled(true);
			return true;
		}
		try {
			pi.events?.emit(TPS_TRACKER_PING_EVENT);
		} catch {
			// Ignore event bus errors in minimal harnesses
		}
		if (!tpsTrackerDetected) {
			try {
				const cmds = pi.getCommands?.();
				if (Array.isArray(cmds) && cmds.some((c) => c?.name === "tps")) {
					tpsTrackerDetected = true;
				}
			} catch {
				// Ignore if getCommands is unavailable during early load
			}
		}
		if (tpsTrackerDetected) {
			manager?.setTpsTrackingEnabled(true);
		}
		return tpsTrackerDetected;
	}

	detectTpsTracker();

	function resolveEffectiveMaxWorkers(cwd: string): {
		maxConcurrentWorkers: number;
		source: SwarmConfigSource;
		globalPath: string;
		projectPath: string;
	} {
		const loaded = loadSwarmConfig({
			cwd,
			agentDir: resolveAgentDirSafe(),
		});
		if (runtimeMaxConcurrentWorkers !== undefined) {
			return {
				maxConcurrentWorkers: runtimeMaxConcurrentWorkers,
				source: "runtime",
				globalPath: loaded.globalPath,
				projectPath: loaded.projectPath,
			};
		}
		return {
			maxConcurrentWorkers: loaded.maxConcurrentWorkers,
			source: loaded.sources.maxConcurrentWorkers,
			globalPath: loaded.globalPath,
			projectPath: loaded.projectPath,
		};
	}

	function clearPendingWakeup(): void {
		if (pendingWakeupTimer !== undefined) {
			clearTimeout(pendingWakeupTimer);
			pendingWakeupTimer = undefined;
		}
		pendingWakeupInfo = undefined;
	}

	function scheduleCoordinatorWakeup(seq: number, agent: string): void {
		pendingWakeupInfo = { seq, agent };
		if (pendingWakeupTimer !== undefined) {
			clearTimeout(pendingWakeupTimer);
		}
		pendingWakeupTimer = setTimeout(() => {
			pendingWakeupTimer = undefined;
			const info = pendingWakeupInfo;
			pendingWakeupInfo = undefined;
			if (!info || !manager || !lastCtx?.hasUI || activeCoordinatorWaits > 0) {
				return;
			}
			pi.sendMessage(
				{
					customType: "swarm.wakeup",
					content: `[swarm] new board message #${info.seq} from ${info.agent}. Call read_board to inspect missed messages and decide next steps.`,
					display: false,
					details: { seq: info.seq, agent: info.agent },
				},
				{ triggerTurn: true, deliverAs: "followUp" },
			);
		}, WAKEUP_DEBOUNCE_MS);
		if (
			typeof pendingWakeupTimer === "object" &&
			pendingWakeupTimer !== null &&
			"unref" in pendingWakeupTimer
		) {
			(pendingWakeupTimer as { unref?: () => void }).unref?.();
		}
	}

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
		const tpsEnabled = detectTpsTracker();
		const sessionId = sanitizeSessionId(ctx.sessionManager.getSessionId?.());
		if (manager && managerSessionId === sessionId) {
			manager.setTpsTrackingEnabled(tpsEnabled);
			return manager;
		}

		if (manager) {
			unsubscribeManager?.();
			unsubscribeManager = undefined;
			unsubscribeBoardWakeup?.();
			unsubscribeBoardWakeup = undefined;
			clearPendingWakeup();
			void manager.disposeAll().catch(() => {});
			manager = undefined;
		}

		const storageDir = getSwarmStorageDir(ctx.cwd, sessionId);
		const board = new SwarmBoard({ storageDir });
		const { maxConcurrentWorkers } = resolveEffectiveMaxWorkers(ctx.cwd);
		const mgr = new SwarmManager({
			board,
			cwd: ctx.cwd,
			swarmId: sessionId,
			swarmDir: storageDir,
			modelRegistry: ctx.modelRegistry,
			maxConcurrentWorkers,
			tpsTrackingEnabled: tpsEnabled,
			initialCoordinatorState: coordinatorBusy ? "working" : "waiting",
			workerExtraSystemPrompt,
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
		unsubscribeBoardWakeup = mgr.board.subscribe((event) => {
			if (event.type !== "message") return;
			const msg = event.message;
			if (msg.agent === "coordinator") return;
			const targetsCoordinator =
				msg.mentions.includes("coordinator") || msg.mentions.includes("all");
			if (!targetsCoordinator) return;
			if (!lastCtx?.hasUI) return;
			if (activeCoordinatorWaits > 0) return;
			scheduleCoordinatorWakeup(msg.seq, msg.agent);
		});
		updateStatusBar(ctx);
		return mgr;
	}

	async function disposeManager(ctx?: ExtensionContext): Promise<void> {
		unsubscribeManager?.();
		unsubscribeManager = undefined;
		unsubscribeBoardWakeup?.();
		unsubscribeBoardWakeup = undefined;
		clearPendingWakeup();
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
		mgr.setTpsTrackingEnabled(detectTpsTracker());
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
				if (tool.name === "swarm_wait") {
					activeCoordinatorWaits += 1;
					clearPendingWakeup();
					try {
						const result = await tool.execute(
							toolCallId,
							params,
							signal,
							onUpdate,
							ctx,
						);
						updateStatusBar(ctx);
						return result;
					} finally {
						activeCoordinatorWaits = Math.max(0, activeCoordinatorWaits - 1);
					}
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
			"Start a swarm (/swarm <task>), or manage an active swarm (board | status | max-workers | stop)",
		getArgumentCompletions: (prefix: string) => {
			if (!isSwarmActive()) {
				return null;
			}
			const trimmed = prefix.trim().toLowerCase();
			const subcommands = [
				{ value: "board", label: "board", description: "Open the live Swarm Board overlay (alt+s)" },
				{ value: "status", label: "status", description: "Show current swarm status" },
				{ value: "max-workers", label: "max-workers", description: "View or set max concurrent worker turns" },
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

			if (lower === "max-workers" || lower.startsWith("max-workers ")) {
				const rest = trimmed.slice("max-workers".length).trim();
				const tokens = rest ? rest.split(/\s+/) : [];
				let isGlobal = false;
				const positional: string[] = [];
				for (const tok of tokens) {
					if (tok === "--global" || tok === "-g") {
						isGlobal = true;
					} else {
						positional.push(tok);
					}
				}

				if (positional.length === 0) {
					const eff = resolveEffectiveMaxWorkers(ctx.cwd);
					const activeLimit = manager
						? manager.getMaxConcurrentWorkers()
						: eff.maxConcurrentWorkers;
					const src = formatConfigSource(eff.source, eff.globalPath, eff.projectPath);
					let extra = "";
					if (manager) {
						const st = manager.getStatus();
						extra = ` · ${st.workingCount}/${activeLimit} working` +
							(st.queuedCount > 0 ? `, ${st.queuedCount} queued` : "");
					}
					const msg = `Max concurrent workers: ${activeLimit} (${src})${extra}`;
					if (ctx.hasUI) ctx.ui.notify(msg, "info");
					else console.log(msg);
					return;
				}

				const parsed = positional.length === 1 ? parsePositiveInt(positional[0]) : undefined;
				if (parsed === undefined) {
					const usage = "Usage: /swarm max-workers [<positive-integer>] [--global]";
					if (ctx.hasUI) ctx.ui.notify(usage, "error");
					else console.log(usage);
					return;
				}

				const targetPath = isGlobal
					? getGlobalSwarmConfigPath(resolveAgentDirSafe())
					: getProjectSwarmConfigPath(ctx.cwd);
				try {
					saveSwarmConfig(targetPath, { maxConcurrentWorkers: parsed });
				} catch (err) {
					const errMsg = err instanceof Error ? err.message : String(err);
					if (ctx.hasUI) ctx.ui.notify(`Failed to save config: ${errMsg}`, "error");
					else console.log(`Failed to save config: ${errMsg}`);
					return;
				}

				runtimeMaxConcurrentWorkers = parsed;
				if (manager) {
					manager.setMaxConcurrentWorkers(parsed);
					updateStatusBar(ctx);
				}

				const envNote =
					parsePositiveInt(process.env[MAX_CONCURRENT_WORKERS_ENV]) !== undefined
						? ` (note: ${MAX_CONCURRENT_WORKERS_ENV} env var is set and takes precedence on restart)`
						: "";
				const msg = `Max concurrent workers set to ${parsed} (saved to ${targetPath})${envNote}.`;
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

			const taskMessage = wrapSwarmTaskMessage(trimmed);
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
		detectTpsTracker();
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

	// Track live coordinator working/waiting state and activity across agent turns.
	pi.on("agent_start", (_event, ctx: ExtensionContext) => {
		lastCtx = ctx;
		coordinatorBusy = true;
		manager?.setCoordinatorState("working");
		manager?.recordCoordinatorActivity?.("info", "Turn started");
	});

	pi.on("agent_end", (_event, ctx: ExtensionContext) => {
		lastCtx = ctx;
		coordinatorBusy = false;
		manager?.setCoordinatorState("waiting");
		manager?.recordCoordinatorActivity?.("info", "Turn completed (waiting)");
	});

	pi.on("tool_execution_start", (event, ctx: ExtensionContext) => {
		lastCtx = ctx;
		if (!manager) return;
		const summary = summarizeToolArgs(event.args);
		const label = summary ? `▶ ${event.toolName} ${summary}` : `▶ ${event.toolName}`;
		manager.recordCoordinatorActivity?.("tool", label);
	});

	pi.on("message_end", (event, ctx: ExtensionContext) => {
		lastCtx = ctx;
		if (!manager) return;
		const text = extractAssistantText(event.message);
		if (!text) return;
		const clipped = text.length > 200 ? `${text.slice(0, 197)}...` : text;
		manager.recordCoordinatorActivity?.("message", clipped);
	});

	// Inject coordinator instructions when coordinator mode is active.
	pi.on("before_agent_start", (event: BeforeAgentStartEvent, ctx: ExtensionContext) => {
		lastCtx = ctx;
		workerExtraSystemPrompt = extractCodeCommentGuidelines(event.systemPrompt);
		manager?.setWorkerExtraSystemPrompt?.(workerExtraSystemPrompt);
		if (!coordinatorActive) {
			return;
		}
		const mgr = ensureManager(ctx);
		mgr.setWorkerExtraSystemPrompt?.(workerExtraSystemPrompt);
		const storageDir =
			mgr.swarmDir ?? getSwarmStorageDir(ctx.cwd, mgr.swarmId);
		return {
			systemPrompt: `${event.systemPrompt}\n\n${buildCoordinatorPrompt(storageDir, mgr.getMaxConcurrentWorkers())}`,
		};
	});

	// Clean up all workers and status bar on session shutdown.
	pi.on("session_shutdown", async (_event, ctx: ExtensionContext) => {
		coordinatorBusy = false;
		await disposeManager(ctx);
	});
}
