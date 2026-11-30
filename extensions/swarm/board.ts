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
 * Extract `@name` mentions and `@#channel` channel mentions from message text.
 * Results are deduplicated in order of first appearance.
 */
export function parseMentions(text: string): ParsedMentions {
	const mentions: string[] = [];
	const mentionSeen = new Set<string>();
	const channelMentions: string[] = [];
	const channelSeen = new Set<string>();

	for (const match of text.matchAll(CHANNEL_MENTION_RE)) {
		const ch = match[1];
		if (ch && !channelSeen.has(ch)) {
			channelSeen.add(ch);
			channelMentions.push(ch);
		}
	}

	for (const match of text.matchAll(MENTION_RE)) {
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
		this.title = options.title ?? "";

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
					if (msg && typeof msg.seq === "number") {
						this.messages.push(cloneMessage(msg));
						if (msg.seq > this.head) {
							this.head = msg.seq;
						}
					}
					break;
				}
				case "channel_create": {
					const ch = record.channel;
					if (ch && typeof ch.name === "string") {
						const name = normalizeChannelName(ch.name);
						this.channels.set(name, {
							...cloneChannel(ch),
							name,
							archived: name === DEFAULT_CHANNEL ? false : Boolean(ch.archived),
						});
					}
					break;
				}
				case "channel_sub": {
					const ch = this.channels.get(normalizeChannelName(record.channel));
					if (ch && record.member && !ch.subscribers.includes(record.member)) {
						ch.subscribers.push(record.member);
					}
					break;
				}
				case "channel_unsub": {
					const ch = this.channels.get(normalizeChannelName(record.channel));
					if (ch && record.member) {
						ch.subscribers = ch.subscribers.filter((m) => m !== record.member);
					}
					break;
				}
				case "channel_archive": {
					const name = normalizeChannelName(record.channel);
					if (name !== DEFAULT_CHANNEL) {
						const ch = this.channels.get(name);
						if (ch) {
							ch.archived = true;
						}
					}
					break;
				}
				case "title": {
					if (typeof record.title === "string") {
						this.title = record.title;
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
	 * Safely read and parse `plan.json` from `storageDir`.
	 * Returns `null` if in-memory mode, missing, unreadable, or invalid JSON.
	 */
	readPlan(): SwarmPlan | null {
		if (!this.storageDir) return null;
		const planPath = path.join(this.storageDir, "plan.json");
		if (!fs.existsSync(planPath)) return null;
		try {
			const raw = fs.readFileSync(planPath, "utf8");
			const parsed: unknown = JSON.parse(raw);
			if (
				!parsed ||
				typeof parsed !== "object" ||
				typeof (parsed as SwarmPlan).goal !== "string" ||
				!Array.isArray((parsed as SwarmPlan).tasks) ||
				!Array.isArray((parsed as SwarmPlan).threads)
			) {
				return null;
			}
			return parsed as SwarmPlan;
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
		this.title = title;
		this.appendRecord({ type: "title", title });
		this.emit({ type: "title_changed", title });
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
