/**
 * Clean, borderless vertical-section Swarm Board TUI with pixel-art bees
 * and compact status bar formatter.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	Input,
	Key,
	matchesKey,
	type TUI,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type {
	BoardMessage,
	SwarmPlan,
	SwarmSnapshot,
	WorkerInfo,
	WorkerState,
} from "./types.ts";

export interface WorkerLogEntry {
	time: string;
	kind: "info" | "tool" | "message" | "error";
	text: string;
}

export interface SwarmBoardOptions {
	tui: TUI;
	theme: Theme;
	done: () => void;
	getSnapshot: () => SwarmSnapshot;
	getWorkerLog: (name: string) => WorkerLogEntry[];
	subscribe: (listener: () => void) => () => void;
	onPost: (text: string, channel?: string) => void;
}

type FocusedPane = "posts" | "roster";

const BUZZ_INTERVAL_MS = 500;
const PAGE_SCROLL_STEP = 8;

type Rgb = readonly [number, number, number];

const WORKER_ACCENT_PALETTE: readonly Rgb[] = [
	[245, 158, 11], // amber #f59e0b
	[244, 63, 94], // rose/pink #f43f5e
	[251, 146, 60], // orange #fb923c
	[52, 211, 153], // emerald/mint #34d399
	[96, 165, 250], // periwinkle/blue #60a5fa
	[34, 211, 238], // cyan #22d3ee
	[192, 132, 252], // purple #c084fc
	[163, 230, 53], // lime #a3e635
];

const COORDINATOR_GOLD: Rgb = [250, 204, 21]; // #facc15
const PURPLE_MENTION: Rgb = [192, 132, 252]; // #c084fc
const GREEN_DONE: Rgb = [134, 239, 172]; // #86efac
const BLUE_ACCENT: Rgb = [125, 166, 255]; // #7da6ff

const ANSI_RESET = "\x1b[0m";
const ANSI_FG_RESET = "\x1b[39m";
const ANSI_BOLD_ON = "\x1b[1m";
const ANSI_BOLD_OFF = "\x1b[22m";

function fgRgb(rgb: Rgb): string {
	return `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m`;
}

function bgRgb(rgb: Rgb): string {
	return `\x1b[48;2;${rgb[0]};${rgb[1]};${rgb[2]}m`;
}

function rgbEq(a: Rgb, b: Rgb): boolean {
	return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

function scaleRgb(rgb: Rgb, factor: number): Rgb {
	return [
		Math.max(0, Math.min(255, Math.round(rgb[0] * factor))),
		Math.max(0, Math.min(255, Math.round(rgb[1] * factor))),
		Math.max(0, Math.min(255, Math.round(rgb[2] * factor))),
	];
}

/**
 * Deterministic per-worker accent RGB color.
 */
export function workerAccentRgb(name: string): Rgb {
	if (name === "coordinator") return COORDINATOR_GOLD;
	let hash = 2166136261;
	for (let i = 0; i < name.length; i++) {
		hash ^= name.charCodeAt(i);
		hash = Math.imul(hash, 16777619);
	}
	return WORKER_ACCENT_PALETTE[(hash >>> 0) % WORKER_ACCENT_PALETTE.length];
}

function colorizeRgb(rgb: Rgb, text: string, bold = false): string {
	if (bold) {
		return `${fgRgb(rgb)}${ANSI_BOLD_ON}${text}${ANSI_BOLD_OFF}${ANSI_FG_RESET}`;
	}
	return `${fgRgb(rgb)}${text}${ANSI_FG_RESET}`;
}

function colorizeWorker(name: string, text: string, bold = false): string {
	return colorizeRgb(workerAccentRgb(name), text, bold);
}

const QUEEN_PALETTE: Readonly<Record<string, Rgb | null>> = {
	".": null,
	G: [253, 224, 71], // crown gold #fde047
	H: [254, 249, 195], // warm highlight #fef9c3
	Y: [250, 204, 21], // gold body #facc15
	A: [245, 158, 11], // amber shading #f59e0b
	B: [120, 53, 15], // warm brown outline #78350f
	K: [39, 21, 10], // dark stripe/eye #27150a
	W: [224, 242, 254], // bright wing #e0f2fe
	w: [147, 197, 253], // soft blue wing shade #93c5fd
};

/**
 * Render an even-height character grid into half-block (`▀`, `▄`, `█`) ANSI lines.
 * Every returned line has exact visible width equal to `grid[0].length`.
 */
function renderPixelGrid(
	grid: readonly string[],
	palette: Readonly<Record<string, Rgb | null>>,
): string[] {
	const lines: string[] = [];
	const cols = grid[0]?.length ?? 0;
	for (let r = 0; r < grid.length; r += 2) {
		const topRow = grid[r] ?? "";
		const botRow = grid[r + 1] ?? "";
		let line = "";
		for (let c = 0; c < cols; c++) {
			const top = palette[topRow[c] ?? "."] ?? null;
			const bot = palette[botRow[c] ?? "."] ?? null;
			if (!top && !bot) {
				line += " ";
			} else if (top && !bot) {
				line += `${fgRgb(top)}▀${ANSI_RESET}`;
			} else if (!top && bot) {
				line += `${fgRgb(bot)}▄${ANSI_RESET}`;
			} else if (top && bot && rgbEq(top, bot)) {
				line += `${fgRgb(top)}█${ANSI_RESET}`;
			} else if (top && bot) {
				line += `${fgRgb(top)}${bgRgb(bot)}▀${ANSI_RESET}`;
			}
		}
		lines.push(line);
	}
	return lines;
}

// 10x10 crowned header queen bee -> 5 terminal lines x 10 cols
const HEADER_QUEEN_GRID: readonly string[] = [
	".....WW...",
	"..G.GWwW..",
	"..GGGWw...",
	".BHYKYKB..",
	"BYYKYKYKB.",
	"BYYKYKYKBB",
	".AAKAKABB.",
	"..BKAKBB..",
	"..B...B...",
	"..........",
];

// 6x6 roster card bees -> 3 terminal lines x 6 cols
const CARD_COORD_GRID_0: readonly string[] = [
	".G.GW.",
	".GGWw.",
	"BTKTB.",
	"BTKTKB",
	".SKSSB",
	"......",
];

const CARD_COORD_GRID_1: readonly string[] = [
	".G.G..",
	".GGWW.",
	"BTKTB.",
	"BTKTKB",
	".SKSSB",
	"......",
];

const CARD_WORKER_GRID_0: readonly string[] = [
	"..WW..",
	"..wW..",
	"KTKTK.",
	"KTKTKK",
	".SKSS.",
	"......",
];

const CARD_WORKER_GRID_1: readonly string[] = [
	"......",
	".wWWw.",
	"KTKTK.",
	"KTKTKK",
	".SKSS.",
	"......",
];

// 2x5 mini bee for compact/exported usage
const MINI_BEE_GRID_0: readonly string[] = [".WW..", "KYKYA"];
const MINI_BEE_GRID_1: readonly string[] = ["..WW.", "KYKYA"];

/**
 * Render the 5-line crowned pixel-art queen bee for the top header (10 cols wide).
 */
export function renderHeaderQueenBee(): string[] {
	return renderPixelGrid(HEADER_QUEEN_GRID, QUEEN_PALETTE);
}

/**
 * Render a 3-line tinted half-block pixel-art bee for a roster card (7 cols wide including z/pad).
 */
export function renderRosterCardBee(
	name: string,
	state: WorkerState | "coordinator",
	frame: number,
	theme: Theme,
): readonly [string, string, string] {
	const isCoord = state === "coordinator" || name === "coordinator";
	const isKilled = state === "killed";
	const baseRgb: Rgb = isKilled
		? [113, 113, 122]
		: isCoord
			? COORDINATOR_GOLD
			: workerAccentRgb(name);

	const palette: Record<string, Rgb | null> = {
		".": null,
		G: [253, 224, 71],
		T: baseRgb,
		S: scaleRgb(baseRgb, 0.65),
		B: scaleRgb(baseRgb, 0.42),
		K: isKilled ? [45, 45, 50] : scaleRgb(baseRgb, 0.2),
		W: isKilled ? [140, 140, 150] : [224, 242, 254],
		w: isKilled ? [100, 100, 110] : [147, 197, 253],
	};

	const flap = state === "working" && frame % 2 === 1;
	const grid = isCoord
		? flap
			? CARD_COORD_GRID_1
			: CARD_COORD_GRID_0
		: flap
			? CARD_WORKER_GRID_1
			: CARD_WORKER_GRID_0;

	const raw = renderPixelGrid(grid, palette);
	const zPrefix = state === "waiting" ? theme.fg("dim", "z") : " ";
	return [
		`${zPrefix}${raw[0] ?? "      "}`,
		` ${raw[1] ?? "      "}`,
		` ${raw[2] ?? "      "}`,
	];
}

/**
 * Backwards-compatible 3-line bee sprite helper.
 */
export function renderBeeSprite(
	mode: "working" | "idle",
	frame: number,
	theme: Theme,
): readonly [string, string, string] {
	return renderRosterCardBee(
		"coordinator",
		mode === "working" ? "working" : "waiting",
		frame,
		theme,
	);
}

/**
 * Backwards-compatible 1-line, 5-column mini bee helper.
 */
export function renderMiniBee(state: WorkerState | "idle", frame: number): string {
	const grid = state === "working" && frame % 2 === 1 ? MINI_BEE_GRID_1 : MINI_BEE_GRID_0;
	return renderPixelGrid(grid, QUEEN_PALETTE)[0] ?? "";
}

const WORKER_STATE_ORDER: Record<WorkerState, number> = {
	working: 0,
	waiting: 1,
	stopped: 2,
	killed: 3,
};

/**
 * Format a compact status bar string for `ctx.ui.setStatus("swarm", ...)`.
 * Returns `undefined` when no swarm is active.
 */
export function formatSwarmStatus(snapshot: SwarmSnapshot): string | undefined {
	if (
		snapshot.workers.length === 0 &&
		snapshot.head === 0 &&
		snapshot.messages.length === 0
	) {
		return undefined;
	}

	let working = 0;
	let waiting = 0;
	let stopped = 0;

	for (const worker of snapshot.workers) {
		if (worker.state === "working") working++;
		else if (worker.state === "waiting") waiting++;
		else if (worker.state === "stopped") stopped++;
	}

	const parts: string[] = ["🐝 swarm"];
	if (working > 0) {
		parts.push(`${working} working`);
		if (waiting > 0) parts.push(`${waiting} waiting`);
		if (stopped > 0) parts.push(`${stopped} stopped`);
	} else if (stopped > 0 && waiting === 0) {
		parts.push(`${stopped} stopped`);
	} else {
		parts.push("idle");
	}

	parts.push(`#${snapshot.head}`);
	return parts.join(" · ");
}

function fitWidth(text: string, width: number): string {
	if (width <= 0) return "";
	return truncateToWidth(text, width, "…", true);
}

function clipWidth(text: string, width: number): string {
	if (width <= 0) return "";
	return truncateToWidth(text, width, "…", false);
}

function formatTimeHMS(raw: string): string {
	if (!raw) return "--:--:--";
	const match = raw.match(/(\d{2}:\d{2}:\d{2})/);
	if (match) return match[1];
	const parsed = new Date(raw);
	if (!Number.isNaN(parsed.getTime())) {
		return parsed.toTimeString().slice(0, 8);
	}
	return raw.slice(0, 8);
}

function formatTimeHM(raw: string): string {
	return formatTimeHMS(raw).slice(0, 5);
}

function formatRelativeTime(raw: string | undefined): string {
	if (!raw) return "";
	const parsed = new Date(raw.includes("T") ? raw : raw.replace(" ", "T"));
	if (Number.isNaN(parsed.getTime())) return "";
	const diffSec = Math.max(0, Math.floor((Date.now() - parsed.getTime()) / 1000));
	if (diffSec < 60) return `${diffSec}s ago`;
	const diffMin = Math.floor(diffSec / 60);
	if (diffMin < 60) return `${diffMin}m ago`;
	const diffHr = Math.floor(diffMin / 60);
	if (diffHr < 24) return `${diffHr}h ago`;
	return `${Math.floor(diffHr / 24)}d ago`;
}

function shortModelName(model: string): string {
	if (!model) return "";
	const slash = model.lastIndexOf("/");
	return slash >= 0 ? model.slice(slash + 1) : model;
}

function sortWorkers(workers: readonly WorkerInfo[]): WorkerInfo[] {
	return [...workers].sort((a, b) => {
		const stateDiff = WORKER_STATE_ORDER[a.state] - WORKER_STATE_ORDER[b.state];
		if (stateDiff !== 0) return stateDiff;
		return a.name.localeCompare(b.name);
	});
}

function extractPlanGoal(plan: SwarmPlan): { title: string; line?: string } {
	const rawGoal = plan.goal as unknown;
	if (typeof rawGoal === "string") {
		const lines = rawGoal.split(/\r?\n/).filter((l) => l.trim().length > 0);
		return {
			title: lines[0] ?? "Swarm Plan",
			line: lines.length > 1 ? lines.slice(1).join(" ") : undefined,
		};
	}
	if (rawGoal && typeof rawGoal === "object") {
		const obj = rawGoal as { title?: unknown; line?: unknown };
		return {
			title: typeof obj.title === "string" && obj.title ? obj.title : "Swarm Plan",
			line: typeof obj.line === "string" && obj.line ? obj.line : undefined,
		};
	}
	return { title: "Swarm Plan" };
}

function getAvailableChannels(snapshot: SwarmSnapshot): string[] {
	const seen = new Set<string>();
	const ordered: string[] = ["*"];

	for (const def of ["main", "general"]) {
		const hasInChannels = snapshot.channels.some((c) => c.name === def);
		const hasInMessages = snapshot.messages.some((m) => m.channel === def);
		if (hasInChannels || hasInMessages) {
			seen.add(def);
			ordered.push(def);
		}
	}

	for (const ch of snapshot.channels) {
		if (ch.name && !seen.has(ch.name)) {
			seen.add(ch.name);
			ordered.push(ch.name);
		}
	}
	for (const msg of snapshot.messages) {
		if (msg.channel && !seen.has(msg.channel)) {
			seen.add(msg.channel);
			ordered.push(msg.channel);
		}
	}

	if (ordered.length === 1) {
		ordered.push("main");
	}
	return ordered;
}

function parsePostPreview(text: string): {
	badgeType: "done" | "mention" | "none";
	badgeText: string;
	body: string;
} {
	const flat = (text || "").replace(/\s+/g, " ").trim();
	// Leading [done]
	const leadDone = flat.match(/^\[done\]\s*(.*)$/i);
	if (leadDone) {
		return { badgeType: "done", badgeText: "done", body: leadDone[1] ?? "" };
	}
	// Leading @mention (with optional [done] right after)
	const leadMention = flat.match(/^(@#?[a-zA-Z0-9_-]+)\s+(.*)$/);
	if (leadMention) {
		const mention = leadMention[1];
		const rest = leadMention[2] ?? "";
		return { badgeType: "mention", badgeText: mention, body: rest };
	}
	return { badgeType: "none", badgeText: "", body: flat };
}

function highlightBody(
	text: string,
	theme: Theme,
	knownWorkers?: ReadonlySet<string>,
): string {
	return text
		.replace(/\[done\]/gi, (m) => colorizeRgb(GREEN_DONE, m, true))
		.replace(
			/(^|[\s([{"'])((?:@#?[a-zA-Z0-9_-]+))/g,
			(_full, prefix: string, mention: string) => {
				const lower = mention.toLowerCase();
				if (lower === "@all") {
					return `${prefix}${theme.fg("warning", theme.bold(mention))}`;
				}
				if (lower === "@coordinator") {
					return `${prefix}${colorizeWorker("coordinator", mention, true)}`;
				}
				const target = lower.slice(1);
				if (knownWorkers?.has(target)) {
					return `${prefix}${colorizeWorker(target, mention, true)}`;
				}
				return `${prefix}${colorizeRgb(PURPLE_MENTION, mention, true)}`;
			},
		);
}

function summarizeModels(workers: readonly WorkerInfo[]): string {
	const models = new Set<string>();
	for (const w of workers) {
		if (w.model) models.add(shortModelName(w.model));
	}
	if (models.size === 0) return "";
	if (models.size === 1) return `all on ${[...models][0]}`;
	return `${models.size} models`;
}

/**
 * Create the interactive borderless vertical-section Swarm Board TUI overlay component.
 */
export function createSwarmBoardComponent(
	options: SwarmBoardOptions,
): Component & { dispose(): void } {
	const { tui, theme, done, getSnapshot, getWorkerLog, subscribe, onPost } = options;

	let focusedPane: FocusedPane = "posts";
	let selectedMember = "coordinator";
	let selectedPostSeq: number | null = null;
	let followLatest = true;
	let showDetail = true;
	let channelFilter = "*";
	let composing = false;
	let animFrame = 0;
	let disposed = false;

	const composeInput = new Input({
		prompt: "",
		placeholder: "Type message… (Enter to post, Esc to cancel)",
		placeholderStyle: (t) => theme.fg("dim", t),
	});

	composeInput.onSubmit = (raw: string) => {
		const text = raw.trim();
		composing = false;
		composeInput.focused = false;
		composeInput.setValue("");
		if (text.length > 0) {
			const targetChannel = channelFilter === "*" ? undefined : channelFilter;
			followLatest = true;
			onPost(text, targetChannel);
		}
		tui.requestRender();
	};

	composeInput.onEscape = () => {
		composing = false;
		composeInput.focused = false;
		composeInput.setValue("");
		tui.requestRender();
	};

	const unsubscribe = subscribe(() => {
		if (disposed) return;
		tui.requestRender();
	});

	const buzzTimer = setInterval(() => {
		if (disposed) return;
		const snapshot = getSnapshot();
		const anyWorking = snapshot.workers.some((w) => w.state === "working");
		if (anyWorking) {
			animFrame = animFrame === 0 ? 1 : 0;
			tui.requestRender();
		}
	}, BUZZ_INTERVAL_MS);

	if (typeof buzzTimer === "object" && buzzTimer !== null && "unref" in buzzTimer) {
		(buzzTimer as { unref?: () => void }).unref?.();
	}

	function getFilteredPosts(snapshot: SwarmSnapshot): BoardMessage[] {
		return channelFilter === "*"
			? snapshot.messages
			: snapshot.messages.filter((m) => m.channel === channelFilter);
	}

	function getRosterNames(snapshot: SwarmSnapshot): string[] {
		return ["coordinator", ...sortWorkers(snapshot.workers).map((w) => w.name)];
	}

	function resolveSelectedPostIndex(posts: readonly BoardMessage[]): number {
		if (posts.length === 0) {
			selectedPostSeq = null;
			return -1;
		}
		if (followLatest || selectedPostSeq === null) {
			selectedPostSeq = posts[posts.length - 1].seq;
			return posts.length - 1;
		}
		const idx = posts.findIndex((p) => p.seq === selectedPostSeq);
		if (idx >= 0) return idx;
		selectedPostSeq = posts[posts.length - 1].seq;
		return posts.length - 1;
	}

	function moveSelection(delta: number): void {
		const snapshot = getSnapshot();
		if (focusedPane === "roster") {
			const names = getRosterNames(snapshot);
			const idx = Math.max(0, names.indexOf(selectedMember));
			const nextIdx = Math.max(0, Math.min(names.length - 1, idx + delta));
			if (nextIdx !== idx) {
				selectedMember = names[nextIdx];
				tui.requestRender();
			}
			return;
		}

		const posts = getFilteredPosts(snapshot);
		if (posts.length === 0) return;
		const curIdx = resolveSelectedPostIndex(posts);
		const nextIdx = Math.max(0, Math.min(posts.length - 1, curIdx + delta));
		selectedPostSeq = posts[nextIdx].seq;
		if (nextIdx < posts.length - 1) {
			followLatest = false;
		} else if (delta > 0 && nextIdx === posts.length - 1) {
			followLatest = true;
		}
		tui.requestRender();
	}

	function jumpToEdge(edge: "top" | "bottom"): void {
		const snapshot = getSnapshot();
		if (focusedPane === "roster") {
			const names = getRosterNames(snapshot);
			selectedMember = edge === "top" ? names[0] : names[names.length - 1];
			tui.requestRender();
			return;
		}
		const posts = getFilteredPosts(snapshot);
		if (posts.length === 0) return;
		if (edge === "top") {
			selectedPostSeq = posts[0].seq;
			followLatest = false;
		} else {
			selectedPostSeq = posts[posts.length - 1].seq;
			followLatest = true;
		}
		tui.requestRender();
	}

	function cycleChannel(): void {
		const snapshot = getSnapshot();
		const channels = getAvailableChannels(snapshot);
		const idx = channels.indexOf(channelFilter);
		channelFilter = channels[(idx + 1) % channels.length] ?? "*";
		followLatest = true;
		tui.requestRender();
	}

	function enterComposeMode(): void {
		const snapshot = getSnapshot();
		const selectedWorker = snapshot.workers.find((w) => w.name === selectedMember);
		const prefill =
			focusedPane === "roster" && selectedWorker && selectedWorker.state !== "killed"
				? `@${selectedWorker.name} `
				: "";
		composing = true;
		composeInput.setValue(prefill);
		composeInput.focused = true;
		tui.requestRender();
	}

	function buildHeaderSection(snapshot: SwarmSnapshot, width: number): string[] {
		const title = snapshot.title || "Swarm";
		const followTag = followLatest
			? colorizeRgb(GREEN_DONE, "[follow: on]")
			: theme.fg("muted", "[follow: off]");
		const chTag =
			channelFilter === "*" ? "" : ` · ${theme.fg("accent", `#${channelFilter}`)}`;
		const headerText = `${colorizeRgb(BLUE_ACCENT, "Swarm board", true)} ${theme.bold(`"${title}"`)} ${theme.fg("dim", "·")} ${theme.fg("muted", `${snapshot.messages.length} posts`)} ${theme.fg("dim", "·")} ${followTag}${chTag}`;

		if (width < 58) {
			const mini = renderMiniBee(
				snapshot.workers.some((w) => w.state === "working") ? "working" : "idle",
				animFrame,
			);
			return [clipWidth(` ${mini} ${headerText}`, width)];
		}

		const bee = renderHeaderQueenBee();
		const lines: string[] = [];
		for (let i = 0; i < bee.length; i++) {
			const left = `  ${bee[i]}   `;
			const right = i === 1 ? headerText : "";
			lines.push(clipWidth(`${left}${right}`, width));
		}
		return lines;
	}

	function buildOverviewSection(
		snapshot: SwarmSnapshot,
		width: number,
		maxLines: number,
	): string[] {
		if (maxLines <= 0) return [];
		const workerMap = new Map<string, WorkerInfo>();
		for (const w of snapshot.workers) workerMap.set(w.name, w);

		const lines: string[] = [];

		if (snapshot.plan) {
			const tasks = snapshot.plan.tasks ?? [];
			const doneCount = tasks.filter((t) => t.status === "done").length;
			const countText =
				tasks.length > 0
					? `${doneCount} of ${tasks.length} tasks done`
					: `${snapshot.plan.threads?.length ?? 0} threads`;

			lines.push(
				clipWidth(
					`${theme.bold("Overview")} ${theme.fg("dim", "·")} ${theme.fg("muted", countText)}`,
					width,
				),
			);

			const { title, line } = extractPlanGoal(snapshot.plan);
			const goalLine = line
				? `  ${theme.bold(title)}  ${theme.fg("muted", line)}`
				: `  ${theme.bold(title)}`;
			lines.push(clipWidth(goalLine, width));

			const threads = snapshot.plan.threads ?? [];
			const titleCol = Math.max(16, Math.min(26, Math.floor(width * 0.25)));
			const maxThreads = Math.max(0, maxLines - lines.length);

			for (const thread of threads.slice(0, maxThreads)) {
				const participants = thread.participants ?? [];
				const threadTasks = tasks.filter(
					(t) => t.owner && participants.includes(t.owner),
				);
				const tTotal = threadTasks.length > 0 ? threadTasks.length : 1;
				const tDone =
					threadTasks.length > 0
						? threadTasks.filter((t) => t.status === "done").length
						: thread.status === "resolved"
							? 1
							: 0;
				const isDone = thread.status === "resolved" || (tTotal > 0 && tDone === tTotal);
				const activeWorker = participants
					.map((p) => workerMap.get(p))
					.find((w) => w && w.state === "working");

				const dot = isDone
					? colorizeRgb(GREEN_DONE, "●")
					: activeWorker
						? colorizeRgb(BLUE_ACCENT, "●")
						: theme.fg("muted", "●");

				const tTitle = fitWidth(thread.title, titleCol);
				const barLen = Math.max(1, Math.min(6, Math.round((tDone / tTotal) * 6)));
				const bar = isDone
					? colorizeRgb(GREEN_DONE, "█".repeat(barLen))
					: colorizeRgb(BLUE_ACCENT, "█".repeat(Math.max(1, barLen)));
				const barPadded = fitWidth(bar, 6);
				const frac = theme.fg("muted", `${tDone}/${tTotal}`.padStart(4, " "));

				let statusStr = theme.fg("muted", "done");
				if (!isDone) {
					if (activeWorker) {
						statusStr = `${colorizeWorker(activeWorker.name, activeWorker.name)} ${theme.fg("muted", "working")}`;
					} else if (participants.length > 0) {
						statusStr = `${colorizeWorker(participants[0], participants[0])} ${theme.fg("muted", thread.status ?? "open")}`;
					} else {
						statusStr = theme.fg("muted", thread.status ?? "open");
					}
				}

				lines.push(
					clipWidth(`  ${dot} ${tTitle} ${barPadded}  ${frac}  ${statusStr}`, width),
				);
			}
			return lines.slice(0, maxLines);
		}

		// Clean compact fallback when plan.json is null
		const working = snapshot.workers.filter((w) => w.state === "working").length;
		const summary =
			snapshot.workers.length === 0
				? "no workers spawned yet"
				: `${working} of ${snapshot.workers.length} workers active`;
		lines.push(
			clipWidth(
				`${theme.bold("Overview")} ${theme.fg("dim", "·")} ${theme.fg("muted", summary)}`,
				width,
			),
		);
		return lines.slice(0, maxLines);
	}

	function buildRosterSection(
		snapshot: SwarmSnapshot,
		width: number,
		maxRowsOfCards: number,
	): string[] {
		const workers = sortWorkers(snapshot.workers);
		const totalMembers = workers.length + 1;
		const workingCount = workers.filter((w) => w.state === "working").length;
		const waitingCount = workers.filter((w) => w.state === "waiting").length;
		const modelSummary = summarizeModels(workers);

		const titleStyled =
			focusedPane === "roster"
				? colorizeRgb(BLUE_ACCENT, "Roster", true)
				: theme.bold("Roster");

		const statsParts = [`${totalMembers} members`];
		if (workingCount > 0) statsParts.push(`${workingCount} working`);
		if (waitingCount > 0) statsParts.push(`${waitingCount} waiting`);
		const metaSuffix = modelSummary ? ` · ${modelSummary}` : "";
		const headerLine = clipWidth(
			`${titleStyled} ${theme.fg("dim", "·")} ${theme.fg("muted", `${statsParts.join(", ")}${metaSuffix}`)}`,
			width,
		);

		// Compute latest message timestamp per member
		const lastPosted = new Map<string, string>();
		for (const msg of snapshot.messages) {
			lastPosted.set(msg.agent, msg.time);
		}

		type RosterMember = {
			name: string;
			state: WorkerState | "coordinator";
		};
		const members: RosterMember[] = [
			{ name: "coordinator", state: "coordinator" },
			...workers.map((w) => ({ name: w.name, state: w.state })),
		];

		const cardWidth = width >= 120 ? 24 : width >= 72 ? 23 : Math.max(18, width);
		const cols = Math.max(1, Math.floor(width / cardWidth));
		const maxVisibleCards = Math.max(cols, cols * Math.max(1, maxRowsOfCards));

		// Ensure selectedMember is within the visible slice when Roster is focused
		let startIdx = 0;
		if (members.length > maxVisibleCards) {
			const selIdx = Math.max(
				0,
				members.findIndex((m) => m.name === selectedMember),
			);
			const selRow = Math.floor(selIdx / cols);
			const maxStartRow = Math.max(
				0,
				Math.ceil(members.length / cols) - maxRowsOfCards,
			);
			const startRow = Math.min(selRow, maxStartRow);
			startIdx = startRow * cols;
		}
		const visibleMembers = members.slice(startIdx, startIdx + maxVisibleCards);

		const out: string[] = [headerLine];
		const textWidth = Math.max(8, cardWidth - 9); // 7-col bee + 2 spacing

		for (let i = 0; i < visibleMembers.length; i += cols) {
			const rowMembers = visibleMembers.slice(i, i + cols);
			const line0Parts: string[] = [];
			const line1Parts: string[] = [];
			const line2Parts: string[] = [];

			for (const member of rowMembers) {
				const isSelected =
					focusedPane === "roster" && selectedMember === member.name;
				const bee = renderRosterCardBee(member.name, member.state, animFrame, theme);

				const nameText =
					member.state === "killed"
						? theme.fg("dim", member.name)
						: colorizeWorker(member.name, member.name, true);
				const selMark = isSelected ? colorizeRgb(BLUE_ACCENT, " ▸") : "";

				let stateText: string;
				if (member.state === "coordinator" || member.state === "working") {
					stateText = colorizeRgb(GREEN_DONE, "● working");
				} else if (member.state === "waiting") {
					stateText = theme.fg("muted", "○ waiting");
				} else if (member.state === "stopped") {
					stateText = theme.fg("muted", "⏸ stopped");
				} else {
					stateText = theme.fg("dim", "✖ killed");
				}

				const rel = formatRelativeTime(lastPosted.get(member.name));
				const relText = rel ? theme.fg("dim", `posted ${rel}`) : "";

				const c0 = `${bee[0]} ${fitWidth(`${nameText}${selMark}`, textWidth)} `;
				const c1 = `${bee[1]} ${fitWidth(stateText, textWidth)} `;
				const c2 = `${bee[2]} ${fitWidth(relText, textWidth)} `;

				line0Parts.push(fitWidth(c0, cardWidth));
				line1Parts.push(fitWidth(c1, cardWidth));
				line2Parts.push(fitWidth(c2, cardWidth));
			}

			out.push(clipWidth(line0Parts.join(""), width));
			out.push(clipWidth(line1Parts.join(""), width));
			out.push(clipWidth(line2Parts.join(""), width));
		}

		return out;
	}

	function buildPostsSection(
		snapshot: SwarmSnapshot,
		posts: readonly BoardMessage[],
		selectedIdx: number,
		width: number,
		maxLines: number,
	): string[] {
		const titleStyled =
			focusedPane === "posts"
				? colorizeRgb(BLUE_ACCENT, "Posts", true)
				: theme.bold("Posts");
		const chSuffix =
			channelFilter === "*" ? "" : ` · #${channelFilter}`;

		if (posts.length === 0) {
			const header = clipWidth(
				`${titleStyled} ${theme.fg("dim", "·")} ${theme.fg("muted", `0 total${chSuffix}`)}`,
				width,
			);
			const lines = [
				header,
				clipWidth(theme.fg("muted", "  No posts yet. Press p to post to the board."), width),
			];
			while (lines.length < maxLines) lines.push("");
			return lines.slice(0, maxLines);
		}

		const rowSlots = Math.max(1, maxLines - 1);
		let startIdx = 0;
		if (posts.length > rowSlots) {
			if (followLatest) {
				startIdx = posts.length - rowSlots;
			} else {
				const half = Math.floor(rowSlots / 2);
				startIdx = Math.max(
					0,
					Math.min(posts.length - rowSlots, selectedIdx - half),
				);
			}
		}
		const endIdx = Math.min(posts.length, startIdx + rowSlots);
		const rangeText = `rows ${startIdx + 1}-${endIdx} of ${posts.length}`;
		const header = clipWidth(
			`${titleStyled} ${theme.fg("dim", "·")} ${theme.fg("muted", `${posts.length} total · ${rangeText}${chSuffix}`)}`,
			width,
		);

		const maxSeqDigits = Math.max(2, String(snapshot.head || 1).length);
		const agentCol = width >= 90 ? 12 : width >= 68 ? 10 : 8;

		const out: string[] = [header];
		for (let i = startIdx; i < endIdx; i++) {
			const msg = posts[i];
			const isSelected = i === selectedIdx;
			const cursor = isSelected ? colorizeRgb(BLUE_ACCENT, ">", true) : " ";
			const seqRaw = `#${msg.seq}`.padStart(maxSeqDigits + 1, " ");
			const seqStyled = isSelected
				? colorizeRgb(BLUE_ACCENT, seqRaw, true)
				: theme.fg("dim", seqRaw);
			const timeRaw = formatTimeHM(msg.time);
			const timeStyled = isSelected
				? colorizeRgb(BLUE_ACCENT, timeRaw)
				: theme.fg("dim", timeRaw);
			const agentFit = fitWidth(msg.agent, agentCol);
			const agentStyled = isSelected
				? colorizeRgb(BLUE_ACCENT, agentFit, true)
				: theme.fg("text", agentFit);

			const parsed = parsePostPreview(msg.text);
			let badge = "";
			if (parsed.badgeType === "done") {
				badge = `${colorizeRgb(GREEN_DONE, "done", true)} `;
			} else if (parsed.badgeType === "mention") {
				badge = `${colorizeRgb(PURPLE_MENTION, parsed.badgeText, true)} `;
			}

			const prefix = `${cursor} ${seqStyled}  ${timeStyled}  ${agentStyled}  ${badge}`;
			const prefixW = visibleWidth(prefix);
			const bodyW = Math.max(4, width - prefixW);
			const bodyText = clipWidth(theme.fg("text", parsed.body), bodyW);
			const row = clipWidth(`${prefix}${bodyText}`, width);
			out.push(isSelected ? theme.bg("selectedBg", fitWidth(row, width)) : row);
		}

		while (out.length < maxLines) out.push("");
		return out.slice(0, maxLines);
	}

	function buildDetailSection(
		snapshot: SwarmSnapshot,
		selectedPost: BoardMessage | undefined,
		width: number,
		maxLines: number,
	): string[] {
		if (maxLines <= 0) return [];
		const knownWorkers = new Set(snapshot.workers.map((w) => w.name.toLowerCase()));

		// When Roster pane is focused, show selected member's inspector + live activity log
		if (focusedPane === "roster") {
			const worker = snapshot.workers.find((w) => w.name === selectedMember);
			const headerText = worker
				? `${theme.bold("Inspector")} ${theme.fg("dim", "·")} ${colorizeWorker(worker.name, worker.name, true)} ${theme.fg("muted", `(${worker.state})`)} ${theme.fg("dim", "·")} ${theme.fg("muted", shortModelName(worker.model) || "default")}`
				: `${theme.bold("Inspector")} ${theme.fg("dim", "·")} ${colorizeWorker("coordinator", "coordinator", true)} ${theme.fg("muted", "(Swarm Coordinator)")}`;

			const lines: string[] = [clipWidth(headerText, width)];
			if (worker) {
				const ws = `${worker.workspaceMode}${worker.branch ? ` (${worker.branch})` : ""} · ${worker.workspacePath}`;
				lines.push(clipWidth(`  ${theme.fg("dim", ws)}`, width));
				if (worker.error) {
					lines.push(clipWidth(`  ${theme.fg("error", `Error: ${worker.error}`)}`, width));
				}
			}

			const entries = getWorkerLog(selectedMember) ?? [];
			const remaining = Math.max(0, maxLines - lines.length);
			if (entries.length === 0) {
				if (remaining > 0) {
					lines.push(clipWidth(`  ${theme.fg("dim", "No activity logged yet.")}`, width));
				}
			} else {
				const tail = entries.slice(-remaining);
				for (const e of tail) {
					const t = theme.fg("dim", formatTimeHMS(e.time));
					const k =
						e.kind === "error"
							? theme.fg("error", "[err]")
							: e.kind === "tool"
								? theme.fg("accent", "[tool]")
								: e.kind === "message"
									? colorizeRgb(GREEN_DONE, "[msg]")
									: theme.fg("muted", "[info]");
					lines.push(clipWidth(`  ${t} ${k} ${e.text}`, width));
				}
			}
			while (lines.length < maxLines) lines.push("");
			return lines.slice(0, maxLines);
		}

		// Posts pane focused: show full wrapped body of the selected post
		if (!selectedPost) {
			const lines = [
				clipWidth(`${theme.bold("Message")} ${theme.fg("dim", "· no post selected")}`, width),
			];
			while (lines.length < maxLines) lines.push("");
			return lines.slice(0, maxLines);
		}

		const isDone = /\[done\]/i.test(selectedPost.text);
		const doneTag = isDone ? `  ${colorizeRgb(GREEN_DONE, "done", true)}` : "";
		const chTag =
			selectedPost.channel && selectedPost.channel !== "main"
				? ` ${theme.fg("accent", `#${selectedPost.channel}`)}`
				: "";
		const header = clipWidth(
			`${theme.bold("Message")} ${theme.fg("dim", "·")} ${theme.fg("muted", `#${selectedPost.seq} ${selectedPost.agent}`)}${doneTag}${chTag} ${theme.fg("dim", "·")} ${theme.fg("muted", formatTimeHMS(selectedPost.time))}`,
			width,
		);

		const lines: string[] = [header];
		const bodySlots = Math.max(0, maxLines - 1);
		if (bodySlots > 0) {
			const highlighted = highlightBody(selectedPost.text || "", theme, knownWorkers);
			const wrapped = wrapTextWithAnsi(highlighted, Math.max(10, width - 2));
			for (const wl of wrapped.slice(0, bodySlots)) {
				lines.push(clipWidth(`  ${wl}`, width));
			}
		}
		while (lines.length < maxLines) lines.push("");
		return lines.slice(0, maxLines);
	}

	function buildFooterSection(
		posts: readonly BoardMessage[],
		selectedIdx: number,
		width: number,
	): string[] {
		if (composing) {
			const target = channelFilter === "*" ? "#main" : `#${channelFilter}`;
			const prefix = `${colorizeRgb(BLUE_ACCENT, `Post ${target} ›`, true)} `;
			const inputW = Math.max(10, width - visibleWidth(prefix));
			const rendered = composeInput.render(inputW);
			return [
				clipWidth(`${prefix}${rendered[0] ?? ""}`, width),
				clipWidth(theme.fg("dim", "  enter send · esc cancel"), width),
			];
		}

		let statusLine: string;
		if (selectedIdx >= 0 && posts[selectedIdx]) {
			const p = posts[selectedIdx];
			const rel = formatRelativeTime(p.time);
			const relPart = rel ? `, ${rel}` : "";
			statusLine = theme.fg(
				"muted",
				`Post ${selectedIdx + 1}/${posts.length} (seq #${p.seq} by ${p.agent} at ${formatTimeHMS(p.time)}${relPart})`,
			);
		} else {
			statusLine = theme.fg("muted", "No posts on the board yet");
		}

		const detailToggle = showDetail ? "hide message" : "show message";
		const keyHint = [
			`${theme.bold("tab")} ${theme.fg("dim", "switch pane")}`,
			`${theme.bold("enter")} ${theme.fg("dim", detailToggle)}`,
			`${theme.bold("f")} ${theme.fg("dim", "follow")}`,
			`${theme.bold("p")} ${theme.fg("dim", "post")}`,
			`${theme.bold("c")} ${theme.fg("dim", "filter")}`,
			`${theme.bold("esc")} ${theme.fg("dim", "back")}`,
		].join(theme.fg("dim", " · "));

		return [clipWidth(statusLine, width), clipWidth(`  ${keyHint}`, width)];
	}

	const component: Component & { dispose(): void } = {
		render(width: number): readonly string[] {
			const safeWidth = Math.max(40, width);
			const snapshot = getSnapshot();
			const posts = getFilteredPosts(snapshot);
			const selectedIdx = resolveSelectedPostIndex(posts);
			const selectedPost = selectedIdx >= 0 ? posts[selectedIdx] : undefined;

			const termRows = tui.terminal?.rows ?? 40;
			const targetHeight = Math.max(20, Math.floor(termRows * 0.88));
			const rule = theme.fg("borderMuted", "─".repeat(safeWidth));

			const headerLines = buildHeaderSection(snapshot, safeWidth);
			const footerLines = buildFooterSection(posts, selectedIdx, safeWidth);

			// Budget vertical space cleanly across Overview, Roster, Posts, and Detail
			const showOverview = targetHeight >= 24;
			const overviewMax = showOverview ? (snapshot.plan ? 6 : 1) : 0;
			const overviewLines = showOverview
				? buildOverviewSection(snapshot, safeWidth, overviewMax)
				: [];

			const rosterCardRows = targetHeight >= 34 ? 2 : 1;
			const rosterLines = buildRosterSection(snapshot, safeWidth, rosterCardRows);

			const detailLinesBudget = showDetail
				? Math.max(3, Math.min(6, Math.floor(targetHeight * 0.16)))
				: 0;

			// Count fixed lines + thin horizontal rules
			const ruleCount =
				1 + // after header
				(overviewLines.length > 0 ? 1 : 0) +
				1 + // after roster
				(showDetail ? 1 : 0) + // after posts
				1; // before footer

			const usedLines =
				headerLines.length +
				overviewLines.length +
				rosterLines.length +
				detailLinesBudget +
				footerLines.length +
				ruleCount;

			const postsLinesBudget = Math.max(4, targetHeight - usedLines);
			const postsLines = buildPostsSection(
				snapshot,
				posts,
				selectedIdx,
				safeWidth,
				postsLinesBudget,
			);
			const detailLines = showDetail
				? buildDetailSection(snapshot, selectedPost, safeWidth, detailLinesBudget)
				: [];

			const out: string[] = [];
			out.push(...headerLines);
			out.push(rule);
			if (overviewLines.length > 0) {
				out.push(...overviewLines);
				out.push(rule);
			}
			out.push(...rosterLines);
			out.push(rule);
			out.push(...postsLines);
			if (showDetail) {
				out.push(rule);
				out.push(...detailLines);
			}
			out.push(rule);
			out.push(...footerLines);

			return out.map((l) => clipWidth(l, safeWidth));
		},

		handleInput(data: string): void {
			if (disposed) return;

			if (composing) {
				if (matchesKey(data, Key.escape)) {
					composing = false;
					composeInput.focused = false;
					composeInput.setValue("");
					tui.requestRender();
					return;
				}
				composeInput.handleInput(data);
				tui.requestRender();
				return;
			}

			if (matchesKey(data, Key.escape) || matchesKey(data, "q")) {
				done();
				return;
			}

			if (matchesKey(data, Key.tab) || matchesKey(data, Key.shift("tab"))) {
				focusedPane = focusedPane === "posts" ? "roster" : "posts";
				tui.requestRender();
				return;
			}

			if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) {
				showDetail = !showDetail;
				tui.requestRender();
				return;
			}

			if (matchesKey(data, Key.up) || matchesKey(data, "k")) {
				moveSelection(-1);
				return;
			}
			if (matchesKey(data, Key.down) || matchesKey(data, "j")) {
				moveSelection(1);
				return;
			}
			if (matchesKey(data, Key.left) && focusedPane === "roster") {
				moveSelection(-1);
				return;
			}
			if (matchesKey(data, Key.right) && focusedPane === "roster") {
				moveSelection(1);
				return;
			}

			if (matchesKey(data, Key.pageUp) || matchesKey(data, Key.ctrl("u"))) {
				moveSelection(-PAGE_SCROLL_STEP);
				return;
			}
			if (matchesKey(data, Key.pageDown) || matchesKey(data, Key.ctrl("d"))) {
				moveSelection(PAGE_SCROLL_STEP);
				return;
			}
			if (matchesKey(data, Key.home)) {
				jumpToEdge("top");
				return;
			}
			if (matchesKey(data, Key.end)) {
				jumpToEdge("bottom");
				return;
			}

			if (matchesKey(data, "f")) {
				followLatest = !followLatest;
				if (followLatest) {
					const posts = getFilteredPosts(getSnapshot());
					if (posts.length > 0) {
						selectedPostSeq = posts[posts.length - 1].seq;
					}
				}
				tui.requestRender();
				return;
			}

			if (matchesKey(data, "c")) {
				cycleChannel();
				return;
			}

			if (matchesKey(data, "p")) {
				enterComposeMode();
				return;
			}
		},

		invalidate(): void {
			composeInput.invalidate();
		},

		dispose(): void {
			if (disposed) return;
			disposed = true;
			clearInterval(buzzTimer);
			unsubscribe();
		},
	};

	return component;
}
