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

function safeStr(value: unknown, fallback = ""): string {
	if (typeof value === "string") return value;
	if (value == null) return fallback;
	return String(value);
}

function safeNonEmptyStr(value: unknown, fallback: string): string {
	if (typeof value === "string" && value.trim().length > 0) return value;
	return fallback;
}

function getCoordinatorState(snapshot: SwarmSnapshot | null | undefined): WorkerState {
	const s = (snapshot as { coordinatorState?: unknown } | null | undefined)
		?.coordinatorState;
	if (
		s === "working" ||
		s === "queued" ||
		s === "waiting" ||
		s === "stopped" ||
		s === "killed"
	) {
		return s;
	}
	return "waiting";
}

function safeArray<T>(value: unknown): T[] {
	return Array.isArray(value) ? (value as T[]) : [];
}

/**
 * Deterministic per-worker accent RGB color.
 */
export function workerAccentRgb(name: string): Rgb {
	const key = safeStr(name);
	if (key === "coordinator") return COORDINATOR_GOLD;
	let hash = 2166136261;
	for (let i = 0; i < key.length; i++) {
		hash ^= key.charCodeAt(i);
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

// 6x6 worker card bees (from 1461340) -> 3 terminal lines x 6 cols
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

// 6x6 coordinator card bee: horizontally mirrored worker bee -> 3 terminal lines x 6 cols
const CARD_COORD_GRID_0: readonly string[] = CARD_WORKER_GRID_0.map((row) =>
	row.split("").reverse().join(""),
);

const CARD_COORD_GRID_1: readonly string[] = CARD_WORKER_GRID_1.map((row) =>
	row.split("").reverse().join(""),
);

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
	const zPrefix =
		state === "waiting"
			? theme.fg("dim", "z")
			: state === "queued"
				? theme.fg("warning", "·")
				: " ";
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
	queued: 1,
	waiting: 2,
	stopped: 3,
	killed: 4,
};

/**
 * Format a compact status bar string for `ctx.ui.setStatus("swarm", ...)`.
 * Returns `undefined` when no swarm is active.
 */
export function formatSwarmStatus(snapshot: SwarmSnapshot): string | undefined {
	if (!snapshot || typeof snapshot !== "object") return undefined;
	const workers = safeArray<WorkerInfo>(snapshot.workers);
	const messages = safeArray<BoardMessage>(snapshot.messages);
	const head = typeof snapshot.head === "number" && Number.isFinite(snapshot.head) ? snapshot.head : 0;

	if (workers.length === 0 && head === 0 && messages.length === 0) {
		return undefined;
	}

	let working = 0;
	let queued = 0;
	let waiting = 0;
	let stopped = 0;

	for (const worker of workers) {
		if (!worker || typeof worker !== "object") continue;
		if (worker.state === "working") working++;
		else if (worker.state === "queued") queued++;
		else if (worker.state === "waiting") waiting++;
		else if (worker.state === "stopped") stopped++;
	}

	const parts: string[] = ["🐝 swarm"];
	if (working > 0 || queued > 0) {
		if (working > 0) parts.push(`${working} working`);
		if (queued > 0) parts.push(`${queued} queued`);
		if (waiting > 0) parts.push(`${waiting} waiting`);
		if (stopped > 0) parts.push(`${stopped} stopped`);
	} else if (stopped > 0 && waiting === 0) {
		parts.push(`${stopped} stopped`);
	} else {
		parts.push("idle");
	}

	parts.push(`#${head}`);
	return parts.join(" · ");
}

function fitWidth(text: unknown, width: number): string {
	if (width <= 0) return "";
	return truncateToWidth(safeStr(text), width, "…", true);
}

function clipWidth(text: unknown, width: number): string {
	if (width <= 0) return "";
	return truncateToWidth(safeStr(text), width, "…", false);
}

function pad2(n: number): string {
	return String(n).padStart(2, "0");
}

function parseTimestamp(raw: string): Date | null {
	const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(raw)
		? raw.replace(" ", "T")
		: raw;
	const parsed = new Date(normalized);
	return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function formatLocalHMS(d: Date): string {
	return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function formatLocalDateTime(d: Date): string {
	return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${formatLocalHMS(d)}`;
}

export function formatTimeHMS(raw: unknown): string {
	if (typeof raw !== "string" || !raw) return "--:--:--";
	const trimmed = raw.trim();
	// Bare clock strings like "22:10:18" are already formatted in local time.
	if (/^\d{2}:\d{2}:\d{2}$/.test(trimmed)) {
		return trimmed;
	}
	const parsed = parseTimestamp(trimmed);
	if (parsed) {
		return formatLocalHMS(parsed);
	}
	const match = trimmed.match(/(\d{2}:\d{2}:\d{2})/);
	if (match) return match[1];
	return trimmed.slice(0, 8);
}

export function formatTimeHM(raw: unknown): string {
	return formatTimeHMS(raw).slice(0, 5);
}

export function formatDateTimeLocal(raw: unknown): string {
	if (typeof raw !== "string" || !raw) return "";
	const trimmed = raw.trim();
	const parsed = parseTimestamp(trimmed);
	if (parsed) {
		return formatLocalDateTime(parsed);
	}
	return trimmed;
}

function formatRelativeTimeCompact(raw: unknown): string {
	if (typeof raw !== "string" || !raw) return "";
	const parsed = parseTimestamp(raw.trim());
	if (!parsed) return "";
	const diffSec = Math.max(0, Math.floor((Date.now() - parsed.getTime()) / 1000));
	if (diffSec < 60) return `${diffSec}s`;
	const diffMin = Math.floor(diffSec / 60);
	if (diffMin < 60) return `${diffMin}m`;
	const diffHr = Math.floor(diffMin / 60);
	if (diffHr < 24) return `${diffHr}h`;
	return `${Math.floor(diffHr / 24)}d`;
}

function formatRelativeTime(raw: unknown): string {
	const compact = formatRelativeTimeCompact(raw);
	return compact ? `${compact} ago` : "";
}

function formatCompactTps(tps: number): string {
	return `⚡${tps.toFixed(1)}/s`;
}

function formatFullTps(tps: number): string {
	return `⚡${tps.toFixed(1)} tok/s`;
}

function getWorkerAvgTps(
	snapshot: SwarmSnapshot | null | undefined,
	name: string,
): number | undefined {
	if (!snapshot || name === "coordinator" || snapshot.tpsEnabled === false) {
		return undefined;
	}
	const val = snapshot.workerAvgTps?.[name];
	if (typeof val === "number" && Number.isFinite(val) && val > 0) {
		return val;
	}
	return undefined;
}

function shortModelName(model: unknown): string {
	if (typeof model !== "string" || !model) return "";
	const slash = model.lastIndexOf("/");
	return slash >= 0 ? model.slice(slash + 1) : model;
}

function sortWorkers(workers: readonly WorkerInfo[] | undefined | null): WorkerInfo[] {
	return safeArray<WorkerInfo>(workers)
		.filter((w): w is WorkerInfo => Boolean(w && typeof w === "object"))
		.sort((a, b) => {
			const stateDiff =
				(WORKER_STATE_ORDER[a.state] ?? 99) - (WORKER_STATE_ORDER[b.state] ?? 99);
			if (stateDiff !== 0) return stateDiff;
			return safeStr(a.name).localeCompare(safeStr(b.name));
		});
}

function extractPlanGoal(plan: SwarmPlan): { title: string; line?: string } {
	const rawGoal = (plan as { goal?: unknown } | null)?.goal;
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
			title: safeNonEmptyStr(obj.title, "Swarm Plan"),
			line: typeof obj.line === "string" && obj.line.trim() ? obj.line : undefined,
		};
	}
	return { title: "Swarm Plan" };
}

function getAvailableChannels(snapshot: SwarmSnapshot): string[] {
	const seen = new Set<string>();
	const ordered: string[] = ["*"];
	const channels = safeArray<{ name?: unknown }>(snapshot?.channels);
	const messages = safeArray<{ channel?: unknown }>(snapshot?.messages);

	for (const def of ["main", "general"]) {
		const hasInChannels = channels.some((c) => c?.name === def);
		const hasInMessages = messages.some((m) => m?.channel === def);
		if (hasInChannels || hasInMessages) {
			seen.add(def);
			ordered.push(def);
		}
	}

	for (const ch of channels) {
		if (typeof ch?.name === "string" && ch.name && !seen.has(ch.name)) {
			seen.add(ch.name);
			ordered.push(ch.name);
		}
	}
	for (const msg of messages) {
		if (typeof msg?.channel === "string" && msg.channel && !seen.has(msg.channel)) {
			seen.add(msg.channel);
			ordered.push(msg.channel);
		}
	}

	if (ordered.length === 1) {
		ordered.push("main");
	}
	return ordered;
}

function parsePostPreview(text: unknown): {
	badgeType: "done" | "mention" | "none";
	badgeText: string;
	body: string;
} {
	const flat = safeStr(text).replace(/\s+/g, " ").trim();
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
	text: unknown,
	theme: Theme,
	knownWorkers?: ReadonlySet<string>,
): string {
	return safeStr(text)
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

function extractMessageMentionSet(msg: BoardMessage): Set<string> {
	const out = new Set<string>();
	for (const m of safeArray<unknown>(msg?.mentions)) {
		if (typeof m === "string" && m.trim()) {
			out.add(m.trim().toLowerCase());
		}
	}
	const text = safeStr(msg?.text);
	const re = /(?:^|[\s([{"'])@([a-zA-Z0-9_-]+)/g;
	let match: RegExpExecArray | null;
	while ((match = re.exec(text)) !== null) {
		if (match[1]) out.add(match[1].toLowerCase());
	}
	return out;
}

function hasAnyMention(msg: BoardMessage, mentions: ReadonlySet<string>): boolean {
	if (mentions.size > 0) return true;
	if (safeArray<unknown>(msg?.channelMentions).length > 0) return true;
	return /(?:^|[\s([{"'])@#?[a-zA-Z0-9_-]+/.test(safeStr(msg?.text));
}

function inferWorkerDoneMap(
	snapshot: SwarmSnapshot,
	workerMap: ReadonlyMap<string, WorkerInfo>,
	trackedNames: ReadonlySet<string>,
): Map<string, boolean> {
	const result = new Map<string, boolean>();
	const messages = safeArray<BoardMessage>(snapshot?.messages)
		.filter((m): m is BoardMessage => Boolean(m && typeof m === "object"))
		.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));

	const parsedMessages = messages.map((msg) => {
		const mentions = extractMessageMentionSet(msg);
		const text = safeStr(msg.text);
		return {
			sender: safeStr(msg.agent).toLowerCase(),
			hasDone: /\[done\]/i.test(text),
			mentions,
			hasAnyAt: hasAnyMention(msg, mentions),
		};
	});

	for (const rawName of trackedNames) {
		const nameLower = rawName.toLowerCase();
		if (!nameLower) continue;
		const worker = workerMap.get(rawName) ?? workerMap.get(nameLower);
		const explicitGroup =
			typeof worker?.group === "string" && worker.group.trim()
				? worker.group.trim().toLowerCase()
				: undefined;
		const inferredGroupMatch = nameLower.match(/^(.+)-\d+$/);
		const groupLower = explicitGroup ?? inferredGroupMatch?.[1];

		let done = false;
		for (const pm of parsedMessages) {
			if (
				pm.sender !== nameLower &&
				(pm.mentions.has(nameLower) ||
					pm.mentions.has("all") ||
					(groupLower !== undefined && pm.mentions.has(groupLower)))
			) {
				done = false;
			} else if (pm.sender === nameLower && pm.hasDone) {
				done = true;
			} else if (pm.sender === "coordinator" && pm.hasDone && !pm.hasAnyAt) {
				done = true;
			}
		}

		if (worker?.state === "working" || worker?.state === "queued") {
			done = false;
		}
		result.set(nameLower, done);
	}

	return result;
}

function summarizeModels(workers: readonly WorkerInfo[]): string {
	const models = new Set<string>();
	for (const w of safeArray<WorkerInfo>(workers)) {
		const m = shortModelName(w?.model);
		if (m) models.add(m);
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
	let zoomed = false;
	let zoomScrollOffset = 0;
	let lastZoomMaxScroll = 0;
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
		const hasWorking =
			getCoordinatorState(snapshot) === "working" ||
			safeArray<WorkerInfo>(snapshot?.workers).some((w) => w?.state === "working");
		if (hasWorking) {
			animFrame = animFrame === 0 ? 1 : 0;
			tui.requestRender();
		}
	}, BUZZ_INTERVAL_MS);

	if (typeof buzzTimer === "object" && buzzTimer !== null && "unref" in buzzTimer) {
		(buzzTimer as { unref?: () => void }).unref?.();
	}

	function getFilteredPosts(snapshot: SwarmSnapshot): BoardMessage[] {
		const msgs = safeArray<BoardMessage>(snapshot?.messages).filter(
			(m): m is BoardMessage => Boolean(m && typeof m === "object"),
		);
		return channelFilter === "*"
			? msgs
			: msgs.filter((m) => m.channel === channelFilter);
	}

	function getRosterNames(snapshot: SwarmSnapshot): string[] {
		return [
			"coordinator",
			...sortWorkers(snapshot?.workers)
				.filter((w) => w.state !== "killed")
				.map((w) => safeNonEmptyStr(w.name, "worker")),
		];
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
		let prefill = "";
		if (focusedPane === "roster") {
			if (selectedMember === "coordinator") {
				prefill = "@coordinator ";
			} else {
				const selectedWorker = safeArray<WorkerInfo>(snapshot?.workers).find(
					(w) => w?.name === selectedMember,
				);
				if (selectedWorker && selectedWorker.state !== "killed") {
					prefill = `@${selectedWorker.name} `;
				}
			}
		}
		composing = true;
		composeInput.setValue(prefill);
		composeInput.focused = true;
		tui.requestRender();
	}

	function buildHeaderSection(snapshot: SwarmSnapshot, width: number): string[] {
		const title = safeNonEmptyStr(snapshot?.title, "Swarm");
		const messages = safeArray<BoardMessage>(snapshot?.messages);
		const workers = safeArray<WorkerInfo>(snapshot?.workers);
		const followTag = followLatest
			? colorizeRgb(GREEN_DONE, "[follow: on]")
			: theme.fg("muted", "[follow: off]");
		const chTag =
			channelFilter === "*" ? "" : ` · ${theme.fg("accent", `#${channelFilter}`)}`;
		const headerText = `${colorizeRgb(BLUE_ACCENT, "Swarm board", true)} ${theme.bold(`"${title}"`)} ${theme.fg("dim", "·")} ${theme.fg("muted", `${messages.length} posts`)} ${theme.fg("dim", "·")} ${followTag}${chTag}`;

		if (width < 58) {
			const hasWorking =
				getCoordinatorState(snapshot) === "working" ||
				workers.some((w) => w?.state === "working");
			const mini = renderMiniBee(hasWorking ? "working" : "idle", animFrame);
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
		const workers = sortWorkers(snapshot?.workers);
		const workerMap = new Map<string, WorkerInfo>();
		for (const w of workers) {
			const name = safeNonEmptyStr(w.name, "");
			if (name) workerMap.set(name, w);
		}

		const lines: string[] = [];

		if (snapshot?.plan && typeof snapshot.plan === "object") {
			const rawTasks = (snapshot.plan as { tasks?: unknown }).tasks;
			const legacyTaskArray = Array.isArray(rawTasks)
				? rawTasks.filter(
						(
							t,
						): t is {
							id?: unknown;
							title?: unknown;
							owner?: unknown;
							status?: unknown;
						} => Boolean(t && typeof t === "object"),
					)
				: [];
			const canonicalTaskNames =
				rawTasks && typeof rawTasks === "object" && !Array.isArray(rawTasks)
					? Object.keys(rawTasks as Record<string, unknown>).filter(
							(k) => k.trim().length > 0,
						)
					: [];

			const threads = safeArray<{
				title?: unknown;
				status?: unknown;
				participants?: unknown;
				tasks?: unknown;
			}>(snapshot.plan.threads).filter((t) => Boolean(t && typeof t === "object"));

			// Collect all tracked worker names for live [done] inference
			const trackedNames = new Set<string>();
			for (const w of workers) {
				const n = safeNonEmptyStr(w.name, "");
				if (n) trackedNames.add(n);
			}
			for (const k of canonicalTaskNames) trackedNames.add(k);
			for (const t of legacyTaskArray) {
				if (typeof t.owner === "string" && t.owner.trim()) trackedNames.add(t.owner);
			}
			for (const th of threads) {
				for (const p of safeArray<unknown>(th.participants)) {
					if (typeof p === "string" && p.trim()) trackedNames.add(p);
				}
				for (const t of safeArray<unknown>(th.tasks)) {
					if (typeof t === "string" && t.trim()) trackedNames.add(t);
					else if (t && typeof t === "object") {
						const owner = (t as { owner?: unknown }).owner;
						if (typeof owner === "string" && owner.trim()) trackedNames.add(owner);
					}
				}
			}

			const workerDoneMap = inferWorkerDoneMap(snapshot, workerMap, trackedNames);
			const isWorkerDone = (name: string): boolean =>
				workerDoneMap.get(name.toLowerCase()) === true;

			const isTaskObjDone = (t: { status?: unknown; owner?: unknown }): boolean => {
				if (typeof t.status === "string" && t.status.trim()) {
					return t.status === "done";
				}
				if (typeof t.owner === "string" && t.owner.trim()) {
					return isWorkerDone(t.owner);
				}
				return false;
			};

			// Compute header "X of Y tasks done" across canonical or legacy plan shapes
			const allThreadStringTasks = Array.from(
				new Set(
					threads.flatMap((th) =>
						safeArray<unknown>(th.tasks).filter(
							(t): t is string => typeof t === "string" && t.trim().length > 0,
						),
					),
				),
			);
			const allNestedObjTasks = threads.flatMap((th) =>
				safeArray<{ status?: unknown; owner?: unknown }>(th.tasks).filter((t) =>
					Boolean(t && typeof t === "object"),
				),
			);

			let totalTasksCount = 0;
			let doneTasksCount = 0;
			if (canonicalTaskNames.length > 0) {
				totalTasksCount = canonicalTaskNames.length;
				doneTasksCount = canonicalTaskNames.filter(isWorkerDone).length;
			} else if (legacyTaskArray.length > 0) {
				totalTasksCount = legacyTaskArray.length;
				doneTasksCount = legacyTaskArray.filter(isTaskObjDone).length;
			} else if (allThreadStringTasks.length > 0) {
				totalTasksCount = allThreadStringTasks.length;
				doneTasksCount = allThreadStringTasks.filter(isWorkerDone).length;
			} else if (allNestedObjTasks.length > 0) {
				totalTasksCount = allNestedObjTasks.length;
				doneTasksCount = allNestedObjTasks.filter(isTaskObjDone).length;
			}

			const countText =
				totalTasksCount > 0
					? `${doneTasksCount} of ${totalTasksCount} tasks done`
					: `${threads.length} threads`;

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

			const titleCol = Math.max(16, Math.min(26, Math.floor(width * 0.25)));
			const maxThreads = Math.max(0, maxLines - lines.length);

			for (const thread of threads.slice(0, maxThreads)) {
				const threadStringTasks = safeArray<unknown>(thread.tasks).filter(
					(t): t is string => typeof t === "string" && t.trim().length > 0,
				);
				const nestedObjTasks = safeArray<{ status?: unknown; owner?: unknown }>(
					thread.tasks,
				).filter((t) => Boolean(t && typeof t === "object"));
				const explicitParticipants = safeArray<unknown>(thread.participants).filter(
					(p): p is string => typeof p === "string" && p.length > 0,
				);
				const participants =
					explicitParticipants.length > 0
						? explicitParticipants
						: threadStringTasks;

				let tTotal = 1;
				let tDone = 0;
				if (threadStringTasks.length > 0) {
					tTotal = threadStringTasks.length;
					tDone = threadStringTasks.filter(isWorkerDone).length;
				} else if (nestedObjTasks.length > 0) {
					tTotal = nestedObjTasks.length;
					tDone = nestedObjTasks.filter(isTaskObjDone).length;
				} else {
					const matchedLegacy = legacyTaskArray.filter(
						(t) =>
							typeof t.owner === "string" &&
							participants.includes(t.owner),
					);
					if (matchedLegacy.length > 0) {
						tTotal = matchedLegacy.length;
						tDone = matchedLegacy.filter(isTaskObjDone).length;
					} else {
						tTotal = 1;
						tDone = thread.status === "resolved" ? 1 : 0;
					}
				}

				const isDone =
					thread.status === "resolved" || (tTotal > 0 && tDone === tTotal);
				const activeWorker = participants
					.map((p) => workerMap.get(p))
					.find((w) => w && w.state === "working");
				const pendingName = participants.find((p) => !isWorkerDone(p));

				const dot = isDone
					? colorizeRgb(GREEN_DONE, "●")
					: activeWorker
						? colorizeRgb(BLUE_ACCENT, "●")
						: theme.fg("muted", "●");

				const threadTitle = safeNonEmptyStr(thread.title, "Untitled");
				const tTitle = fitWidth(threadTitle, titleCol);
				const barLen =
					tDone === 0
						? 1
						: Math.max(1, Math.min(6, Math.round((tDone / tTotal) * 6)));
				const bar = isDone
					? colorizeRgb(GREEN_DONE, "█".repeat(barLen))
					: colorizeRgb(BLUE_ACCENT, "█".repeat(barLen));
				const barPadded = fitWidth(bar, 6);
				const frac = theme.fg("muted", `${tDone}/${tTotal}`.padStart(4, " "));

				const statusLabel = safeNonEmptyStr(thread.status, "open");
				let statusStr = theme.fg("muted", "done");
				if (!isDone) {
					if (activeWorker) {
						const awName = safeNonEmptyStr(activeWorker.name, "worker");
						statusStr = `${colorizeWorker(awName, awName)} ${theme.fg("muted", "working")}`;
					} else if (pendingName) {
						const pw = workerMap.get(pendingName);
						const pwState = pw ? safeNonEmptyStr(pw.state, statusLabel) : statusLabel;
						statusStr = `${colorizeWorker(pendingName, pendingName)} ${theme.fg("muted", pwState)}`;
					} else if (participants.length > 0) {
						statusStr = `${colorizeWorker(participants[0], participants[0])} ${theme.fg("muted", statusLabel)}`;
					} else {
						statusStr = theme.fg("muted", statusLabel);
					}
				}

				lines.push(
					clipWidth(`  ${dot} ${tTitle} ${barPadded}  ${frac}  ${statusStr}`, width),
				);
			}
			return lines.slice(0, maxLines);
		}

		// Clean compact fallback when plan.json is null
		const working = workers.filter((w) => w.state === "working").length;
		const queued = workers.filter((w) => w.state === "queued").length;
		const summary =
			workers.length === 0
				? "no workers spawned yet"
				: queued > 0
					? `${working} of ${workers.length} workers active (${queued} queued)`
					: `${working} of ${workers.length} workers active`;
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
		const activeWorkers = workers.filter((w) => w.state !== "killed");
		const retiredWorkers = workers.filter((w) => w.state === "killed");
		const coordState = getCoordinatorState(snapshot);
		const totalMembers = activeWorkers.length + 1;
		const workingCount =
			activeWorkers.filter((w) => w.state === "working").length +
			(coordState === "working" ? 1 : 0);
		const queuedCount = activeWorkers.filter((w) => w.state === "queued").length;
		const waitingCount =
			activeWorkers.filter((w) => w.state === "waiting").length +
			(coordState === "waiting" ? 1 : 0);
		const modelSummary = summarizeModels(
			activeWorkers.length > 0 ? activeWorkers : workers,
		);

		const titleStyled =
			focusedPane === "roster"
				? colorizeRgb(BLUE_ACCENT, "Roster", true)
				: theme.bold("Roster");

		const statsParts = [`${totalMembers} members`];
		if (workingCount > 0) statsParts.push(`${workingCount} working`);
		if (queuedCount > 0) statsParts.push(`${queuedCount} queued`);
		if (waitingCount > 0) statsParts.push(`${waitingCount} waiting`);
		const maxMeta =
			typeof snapshot.maxConcurrentWorkers === "number" &&
			snapshot.maxConcurrentWorkers > 0
				? ` · max ${snapshot.maxConcurrentWorkers}`
				: "";
		const metaSuffix = `${maxMeta}${modelSummary ? ` · ${modelSummary}` : ""}`;
		const headerLine = clipWidth(
			`${titleStyled} ${theme.fg("dim", "·")} ${theme.fg("muted", `${statsParts.join(", ")}${metaSuffix}`)}`,
			width,
		);

		// Compute latest message timestamp per member
		const lastPosted = new Map<string, string>();
		for (const msg of safeArray<BoardMessage>(snapshot?.messages)) {
			if (msg && typeof msg.agent === "string" && typeof msg.time === "string") {
				lastPosted.set(msg.agent, msg.time);
			}
		}

		type RosterMember = {
			name: string;
			state: WorkerState;
		};
		const members: RosterMember[] = [
			{ name: "coordinator", state: coordState },
			...activeWorkers.map((w) => ({
				name: safeNonEmptyStr(w.name, "worker"),
				state: w.state ?? "waiting",
			})),
		];
		if (!members.some((m) => m.name === selectedMember)) {
			selectedMember = "coordinator";
		}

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
				if (member.state === "working") {
					stateText = colorizeRgb(GREEN_DONE, "● working");
				} else if (member.state === "queued") {
					stateText = theme.fg("warning", "◌ queued");
				} else if (member.state === "waiting") {
					stateText = theme.fg("muted", "○ waiting");
				} else if (member.state === "stopped") {
					stateText = theme.fg("muted", "⏸ stopped");
				} else {
					stateText = theme.fg("dim", "✖ killed");
				}

				const avgTps = getWorkerAvgTps(snapshot, member.name);
				let metaText: string;
				if (avgTps !== undefined) {
					const shortRel = formatRelativeTimeCompact(lastPosted.get(member.name));
					metaText = shortRel
						? `${theme.fg("accent", formatCompactTps(avgTps))} ${theme.fg("dim", `· ${shortRel}`)}`
						: theme.fg("accent", formatFullTps(avgTps));
				} else {
					const rel = formatRelativeTime(lastPosted.get(member.name));
					metaText = rel ? theme.fg("dim", `posted ${rel}`) : "";
				}

				const c0 = `${bee[0]} ${fitWidth(`${nameText}${selMark}`, textWidth)} `;
				const c1 = `${bee[1]} ${fitWidth(stateText, textWidth)} `;
				const c2 = `${bee[2]} ${fitWidth(metaText, textWidth)} `;

				line0Parts.push(fitWidth(c0, cardWidth));
				line1Parts.push(fitWidth(c1, cardWidth));
				line2Parts.push(fitWidth(c2, cardWidth));
			}

			out.push(clipWidth(line0Parts.join(""), width));
			out.push(clipWidth(line1Parts.join(""), width));
			out.push(clipWidth(line2Parts.join(""), width));
		}

		if (retiredWorkers.length > 0) {
			const retiredNames = retiredWorkers
				.map((w) => safeNonEmptyStr(w.name, "worker"))
				.join(", ");
			out.push(
				clipWidth(
					theme.fg("dim", `Retired (${retiredWorkers.length}): ${retiredNames}`),
					width,
				),
			);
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

		const maxSeqDigits = Math.max(2, String(snapshot?.head || 1).length);
		const agentCol = width >= 90 ? 12 : width >= 68 ? 10 : 8;

		const out: string[] = [header];
		for (let i = startIdx; i < endIdx; i++) {
			const msg = posts[i];
			const isSelected = i === selectedIdx;
			const cursor = isSelected ? colorizeRgb(BLUE_ACCENT, ">", true) : " ";
			const seqRaw = `#${msg.seq ?? 0}`.padStart(maxSeqDigits + 1, " ");
			const seqStyled = isSelected
				? colorizeRgb(BLUE_ACCENT, seqRaw, true)
				: theme.fg("dim", seqRaw);
			const timeRaw = formatTimeHM(msg.time);
			const timeStyled = isSelected
				? colorizeRgb(BLUE_ACCENT, timeRaw)
				: theme.fg("dim", timeRaw);
			const agentFit = fitWidth(safeNonEmptyStr(msg.agent, "unknown"), agentCol);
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
		const knownWorkers = new Set(
			sortWorkers(snapshot?.workers).map((w) => safeStr(w.name).toLowerCase()),
		);

		// When Roster pane is focused, show selected member's inspector + live activity log
		if (focusedPane === "roster") {
			const worker = sortWorkers(snapshot?.workers).find(
				(w) => w.name === selectedMember,
			);
			const coordState = getCoordinatorState(snapshot);
			const workerName = worker ? safeNonEmptyStr(worker.name, "worker") : "coordinator";
			const workerTps = worker ? getWorkerAvgTps(snapshot, workerName) : undefined;
			const tpsSuffix =
				workerTps !== undefined
					? ` ${theme.fg("dim", "·")} ${theme.fg("accent", formatFullTps(workerTps))}`
					: "";
			const headerText = worker
				? `${theme.bold("Inspector")} ${theme.fg("dim", "·")} ${colorizeWorker(workerName, workerName, true)} ${theme.fg("muted", `(${safeNonEmptyStr(worker.state, "waiting")})`)} ${theme.fg("dim", "·")} ${theme.fg("muted", shortModelName(worker.model) || "default")}${tpsSuffix}`
				: `${theme.bold("Inspector")} ${theme.fg("dim", "·")} ${colorizeWorker("coordinator", "coordinator", true)} ${theme.fg("muted", `(${coordState})`)} ${theme.fg("dim", "·")} ${theme.fg("muted", "Swarm Coordinator")}`;

			const lines: string[] = [clipWidth(headerText, width)];
			if (worker) {
				const wsMode = safeNonEmptyStr(worker.workspaceMode, "inherit");
				const wsPath = safeStr(worker.workspacePath);
				const wsBranch =
					typeof worker.branch === "string" && worker.branch
						? ` (${worker.branch})`
						: "";
				const ws = `${wsMode}${wsBranch}${wsPath ? ` · ${wsPath}` : ""}`;
				lines.push(clipWidth(`  ${theme.fg("dim", ws)}`, width));
				if (typeof worker.error === "string" && worker.error) {
					lines.push(
						clipWidth(`  ${theme.fg("error", `Error: ${worker.error}`)}`, width),
					);
				}
			}

			const entries = safeArray<WorkerLogEntry>(getWorkerLog(selectedMember));
			const remaining = Math.max(0, maxLines - lines.length);
			if (entries.length === 0) {
				if (remaining > 0) {
					lines.push(
						clipWidth(`  ${theme.fg("dim", "No activity logged yet.")}`, width),
					);
				}
			} else {
				const tail = entries.slice(-remaining);
				for (const e of tail) {
					if (!e || typeof e !== "object") continue;
					const t = theme.fg("dim", formatTimeHMS(e.time));
					const k =
						e.kind === "error"
							? theme.fg("error", "[err]")
							: e.kind === "tool"
								? theme.fg("accent", "[tool]")
								: e.kind === "message"
									? colorizeRgb(GREEN_DONE, "[msg]")
									: theme.fg("muted", "[info]");
					lines.push(clipWidth(`  ${t} ${k} ${safeStr(e.text)}`, width));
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

		const postText = safeStr(selectedPost.text);
		const postAgent = safeNonEmptyStr(selectedPost.agent, "unknown");
		const isDone = /\[done\]/i.test(postText);
		const doneTag = isDone ? `  ${colorizeRgb(GREEN_DONE, "done", true)}` : "";
		const chTag =
			typeof selectedPost.channel === "string" &&
			selectedPost.channel &&
			selectedPost.channel !== "main"
				? ` ${theme.fg("accent", `#${selectedPost.channel}`)}`
				: "";
		const header = clipWidth(
			`${theme.bold("Message")} ${theme.fg("dim", "·")} ${theme.fg("muted", `#${selectedPost.seq ?? 0} ${postAgent}`)}${doneTag}${chTag} ${theme.fg("dim", "·")} ${theme.fg("muted", formatTimeHMS(selectedPost.time))}`,
			width,
		);

		const lines: string[] = [header];
		const bodySlots = Math.max(0, maxLines - 1);
		if (bodySlots > 0) {
			const highlighted = highlightBody(postText, theme, knownWorkers);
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
			`${theme.bold("z")} ${theme.fg("dim", "zoom")}`,
			`${theme.bold("f")} ${theme.fg("dim", "follow")}`,
			`${theme.bold("p")} ${theme.fg("dim", "post")}`,
			`${theme.bold("c")} ${theme.fg("dim", "filter")}`,
			`${theme.bold("esc")} ${theme.fg("dim", "back")}`,
		].join(theme.fg("dim", " · "));

		return [clipWidth(statusLine, width), clipWidth(`  ${keyHint}`, width)];
	}

	function buildZoomedView(
		snapshot: SwarmSnapshot,
		posts: readonly BoardMessage[],
		selectedIdx: number,
		selectedPost: BoardMessage | undefined,
		width: number,
		targetHeight: number,
	): string[] {
		const rule = theme.fg("borderMuted", "─".repeat(width));
		const bodyHeight = Math.max(4, targetHeight - 5); // header(1) + rule(1) + body + rule(1) + footer(2)
		const wrapWidth = Math.max(10, width - 2);
		const knownWorkers = new Set(
			sortWorkers(snapshot?.workers).map((w) => safeStr(w.name).toLowerCase()),
		);

		let headerBase: string;
		let footerSubject: string;
		const contentLines: string[] = [];

		if (focusedPane === "roster") {
			const workers = sortWorkers(snapshot?.workers);
			const names = getRosterNames(snapshot);
			const memberIdx = Math.max(0, names.indexOf(selectedMember));
			const worker = workers.find((w) => w.name === selectedMember);
			const memberName = worker
				? safeNonEmptyStr(worker.name, "worker")
				: "coordinator";
			const coordState = getCoordinatorState(snapshot);
			const stateLabel = worker
				? safeNonEmptyStr(worker.state, "waiting")
				: coordState;
			const modelLabel = worker
				? shortModelName(worker.model) || "default"
				: "Swarm Coordinator";
			const workerTps = worker ? getWorkerAvgTps(snapshot, memberName) : undefined;
			const tpsSuffix =
				workerTps !== undefined
					? ` ${theme.fg("dim", "·")} ${theme.fg("accent", formatFullTps(workerTps))}`
					: "";

			headerBase = `${colorizeRgb(BLUE_ACCENT, "Inspector (zoomed)", true)} ${theme.fg("dim", "·")} ${colorizeWorker(memberName, memberName, true)} ${theme.fg("muted", `(${stateLabel})`)} ${theme.fg("dim", "·")} ${theme.fg("muted", modelLabel)}${tpsSuffix}`;
			footerSubject = `Member ${memberIdx + 1}/${names.length} (${memberName})`;

			if (worker) {
				const role = safeNonEmptyStr(worker.role, "");
				if (role) {
					contentLines.push(`  ${theme.fg("muted", "Role:")} ${role}`);
				}
				const modelFull = safeNonEmptyStr(worker.model, "default");
				const owner = safeNonEmptyStr(worker.owner, "coordinator");
				contentLines.push(
					`  ${theme.fg("muted", "Model:")} ${modelFull}   ${theme.fg("muted", "Owner:")} ${owner}`,
				);
				if (workerTps !== undefined) {
					contentLines.push(
						`  ${theme.fg("muted", "Avg TPS:")} ${theme.fg("accent", formatFullTps(workerTps))}`,
					);
				}
				const wsMode = safeNonEmptyStr(worker.workspaceMode, "inherit");
				const wsPath = safeStr(worker.workspacePath);
				const wsBranch =
					typeof worker.branch === "string" && worker.branch
						? ` (${worker.branch})`
						: "";
				contentLines.push(
					`  ${theme.fg("muted", "Workspace:")} ${wsMode}${wsBranch}${wsPath ? ` · ${theme.fg("dim", wsPath)}` : ""}`,
				);
				const channels = safeArray<unknown>(worker.channels)
					.filter((c): c is string => typeof c === "string" && c.length > 0)
					.map((c) => `#${c}`);
				contentLines.push(
					`  ${theme.fg("muted", "Channels:")} ${theme.fg("accent", channels.length > 0 ? channels.join(", ") : "#main")}   ${theme.fg("muted", "Last seq:")} #${worker.lastSeq ?? 0}`,
				);
				if (typeof worker.lastActivity === "string" && worker.lastActivity) {
					const formattedActivity = formatDateTimeLocal(worker.lastActivity);
					const rel = formatRelativeTime(worker.lastActivity);
					const relSuffix = rel ? ` (${rel})` : "";
					contentLines.push(
						`  ${theme.fg("muted", "Activity:")} ${formattedActivity}${relSuffix}`,
					);
				}
				if (typeof worker.error === "string" && worker.error) {
					for (const el of wrapTextWithAnsi(
						theme.fg("error", `Error: ${worker.error}`),
						wrapWidth,
					)) {
						contentLines.push(`  ${el}`);
					}
				}
			} else {
				const chs = safeArray<{ name?: unknown }>(snapshot?.channels)
					.filter((c) => typeof c?.name === "string" && c.name)
					.map((c) => `#${c.name}`);
				contentLines.push(
					`  ${theme.fg("muted", "Role:")} Swarm Coordinator`,
				);
				contentLines.push(
					`  ${theme.fg("muted", "Board:")} #${snapshot?.head ?? 0} · ${posts.length} post(s) · ${workers.length} worker(s)`,
				);
				contentLines.push(
					`  ${theme.fg("muted", "Channels:")} ${theme.fg("accent", chs.length > 0 ? chs.join(", ") : "#main")}`,
				);
			}

			contentLines.push("");
			contentLines.push(`  ${theme.fg("muted", theme.bold("Activity Log"))}`);

			const entries = safeArray<WorkerLogEntry>(getWorkerLog(selectedMember)).filter(
				(e): e is WorkerLogEntry => Boolean(e && typeof e === "object"),
			);
			if (entries.length === 0) {
				contentLines.push(`  ${theme.fg("dim", "No activity logged yet.")}`);
			} else {
				for (const entry of entries) {
					const t = theme.fg("dim", formatTimeHMS(entry.time));
					const k =
						entry.kind === "error"
							? theme.fg("error", "[err] ")
							: entry.kind === "tool"
								? theme.fg("accent", "[tool]")
								: entry.kind === "message"
									? colorizeRgb(GREEN_DONE, "[msg] ")
									: theme.fg("muted", "[info]");
					const prefix = `  ${t} ${k} `;
					const prefixW = visibleWidth(prefix);
					const logWrapW = Math.max(8, width - prefixW);
					const entryText =
						entry.kind === "error"
							? theme.fg("error", safeStr(entry.text))
							: safeStr(entry.text);
					const wrapped = wrapTextWithAnsi(entryText, logWrapW);
					if (wrapped.length === 0) {
						contentLines.push(prefix);
					} else {
						contentLines.push(`${prefix}${wrapped[0]}`);
						const indent = " ".repeat(prefixW);
						for (let i = 1; i < wrapped.length; i++) {
							contentLines.push(`${indent}${wrapped[i]}`);
						}
					}
				}
			}
		} else {
			if (!selectedPost) {
				headerBase = `${colorizeRgb(BLUE_ACCENT, "Message (zoomed)", true)} ${theme.fg("dim", "· no post selected")}`;
				footerSubject = "No posts on the board yet";
				contentLines.push(`  ${theme.fg("muted", "No post selected.")}`);
			} else {
				const postText = safeStr(selectedPost.text);
				const postAgent = safeNonEmptyStr(selectedPost.agent, "unknown");
				const postChannel = safeNonEmptyStr(selectedPost.channel, "main");
				const isDone = /\[done\]/i.test(postText);
				const doneTag = isDone
					? ` ${colorizeRgb(GREEN_DONE, "[done]", true)}`
					: "";
				headerBase = `${colorizeRgb(BLUE_ACCENT, "Message (zoomed)", true)} ${theme.fg("dim", "·")} ${theme.fg("muted", `#${selectedPost.seq ?? 0}`)} ${colorizeWorker(postAgent, postAgent, true)}${doneTag} ${theme.fg("dim", "·")} ${theme.fg("muted", formatTimeHMS(selectedPost.time))} ${theme.fg("dim", "·")} ${theme.fg("accent", `#${postChannel}`)}`;

				const rel = formatRelativeTime(selectedPost.time);
				const relPart = rel ? `, ${rel}` : "";
				footerSubject = `Post ${selectedIdx + 1}/${posts.length} (seq #${selectedPost.seq ?? 0} by ${postAgent} at ${formatTimeHMS(selectedPost.time)}${relPart})`;

				const paragraphs = postText.split(/\r?\n/);
				for (const para of paragraphs) {
					if (para.length === 0) {
						contentLines.push("");
						continue;
					}
					const highlighted = highlightBody(para, theme, knownWorkers);
					const wrapped = wrapTextWithAnsi(highlighted, wrapWidth);
					for (const wl of wrapped) {
						contentLines.push(`  ${wl}`);
					}
				}
			}
		}

		const totalLines = contentLines.length;
		const maxScroll = Math.max(0, totalLines - bodyHeight);
		lastZoomMaxScroll = maxScroll;
		if (zoomScrollOffset > maxScroll) zoomScrollOffset = maxScroll;
		if (zoomScrollOffset < 0) zoomScrollOffset = 0;

		const visible = contentLines.slice(
			zoomScrollOffset,
			zoomScrollOffset + bodyHeight,
		);
		const startLine = totalLines === 0 ? 0 : zoomScrollOffset + 1;
		const endLine = Math.min(totalLines, zoomScrollOffset + visible.length);
		const rangeText = `lines ${startLine}-${endLine} of ${totalLines}`;

		while (visible.length < bodyHeight) visible.push("");

		const headerLine = clipWidth(
			`${headerBase} ${theme.fg("dim", "·")} ${theme.fg("dim", rangeText)}`,
			width,
		);
		const footerStatus = clipWidth(
			theme.fg("muted", `${footerSubject} · ${rangeText}`),
			width,
		);
		const zoomHint = [
			`${theme.bold("↑/↓")} ${theme.fg("dim", "scroll")}`,
			`${theme.bold("←/→")} ${theme.fg("dim", "prev/next")}`,
			`${theme.bold("z/esc")} ${theme.fg("dim", "back to board")}`,
		].join(theme.fg("dim", " · "));

		const out: string[] = [
			headerLine,
			rule,
			...visible.map((l) => clipWidth(l, width)),
			rule,
			footerStatus,
			clipWidth(`  ${zoomHint}`, width),
		];
		return out;
	}

	const component: Component & { dispose(): void } = {
		render(width: number): readonly string[] {
			const safeWidth = Math.max(40, width);
			const snapshot = getSnapshot();
			const posts = getFilteredPosts(snapshot);
			const selectedIdx = resolveSelectedPostIndex(posts);
			const selectedPost = selectedIdx >= 0 ? posts[selectedIdx] : undefined;

			const rawRows =
				(tui as { terminal?: { rows?: number } })?.terminal?.rows ??
				process.stdout?.rows ??
				32;
			const targetHeight = Math.max(16, rawRows);

			if (zoomed) {
				return buildZoomedView(
					snapshot,
					posts,
					selectedIdx,
					selectedPost,
					safeWidth,
					targetHeight,
				);
			}

			const rule = theme.fg("borderMuted", "─".repeat(safeWidth));

			const headerLines = buildHeaderSection(snapshot, safeWidth);
			const footerLines = buildFooterSection(posts, selectedIdx, safeWidth);

			// Budget vertical space dynamically so the board fills targetHeight cleanly
			const showOverview = targetHeight >= 22;
			const overviewMax = showOverview ? (snapshot.plan ? 6 : 1) : 0;
			const overviewLines = showOverview
				? buildOverviewSection(snapshot, safeWidth, overviewMax)
				: [];

			const rosterCardRows = targetHeight >= 32 ? 2 : 1;
			const rosterLines = buildRosterSection(snapshot, safeWidth, rosterCardRows);

			// Count fixed lines + thin horizontal rules
			const ruleCount =
				1 + // after header
				(overviewLines.length > 0 ? 1 : 0) +
				1 + // after roster
				(showDetail ? 1 : 0) + // after posts
				1; // before footer

			const fixedLines =
				headerLines.length +
				overviewLines.length +
				rosterLines.length +
				footerLines.length +
				ruleCount;

			const remaining = Math.max(showDetail ? 8 : 4, targetHeight - fixedLines);
			const detailLinesBudget = showDetail
				? Math.max(4, Math.floor(remaining * 0.35))
				: 0;
			const postsLinesBudget = showDetail
				? Math.max(4, remaining - detailLinesBudget)
				: Math.max(4, remaining);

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
			// Anchor footer cleanly at the bottom of targetHeight
			const footerBlockLen = 1 + footerLines.length;
			while (out.length + footerBlockLen < targetHeight) {
				out.push("");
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

			if (zoomed) {
				if (matchesKey(data, Key.escape) || matchesKey(data, "z")) {
					zoomed = false;
					zoomScrollOffset = 0;
					tui.requestRender();
					return;
				}
				if (matchesKey(data, "q")) {
					done();
					return;
				}
				if (matchesKey(data, Key.tab) || matchesKey(data, Key.shift("tab"))) {
					focusedPane = focusedPane === "posts" ? "roster" : "posts";
					zoomScrollOffset = 0;
					tui.requestRender();
					return;
				}
				if (matchesKey(data, Key.up) || matchesKey(data, "k")) {
					zoomScrollOffset = Math.max(0, zoomScrollOffset - 1);
					tui.requestRender();
					return;
				}
				if (matchesKey(data, Key.down) || matchesKey(data, "j")) {
					zoomScrollOffset = Math.min(lastZoomMaxScroll, zoomScrollOffset + 1);
					tui.requestRender();
					return;
				}
				if (matchesKey(data, Key.pageUp) || matchesKey(data, Key.ctrl("u"))) {
					zoomScrollOffset = Math.max(0, zoomScrollOffset - PAGE_SCROLL_STEP);
					tui.requestRender();
					return;
				}
				if (matchesKey(data, Key.pageDown) || matchesKey(data, Key.ctrl("d"))) {
					zoomScrollOffset = Math.min(
						lastZoomMaxScroll,
						zoomScrollOffset + PAGE_SCROLL_STEP,
					);
					tui.requestRender();
					return;
				}
				if (matchesKey(data, Key.home)) {
					zoomScrollOffset = 0;
					tui.requestRender();
					return;
				}
				if (matchesKey(data, Key.end)) {
					zoomScrollOffset = lastZoomMaxScroll;
					tui.requestRender();
					return;
				}
				if (matchesKey(data, Key.left) || matchesKey(data, "[")) {
					zoomScrollOffset = 0;
					moveSelection(-1);
					return;
				}
				if (matchesKey(data, Key.right) || matchesKey(data, "]")) {
					zoomScrollOffset = 0;
					moveSelection(1);
					return;
				}
				return;
			}

			if (matchesKey(data, Key.escape) || matchesKey(data, "q")) {
				done();
				return;
			}

			if (matchesKey(data, "z")) {
				zoomed = true;
				zoomScrollOffset = 0;
				tui.requestRender();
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
