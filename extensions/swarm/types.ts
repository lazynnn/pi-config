/**
 * Shared types for the Pi Swarm extension.
 */

export type WorkerState = "working" | "queued" | "waiting" | "stopped" | "killed";

export type WorkspaceMode = "inherit" | "share" | "branch";

export interface BoardMessage {
	/** Monotonically increasing 1-based sequence number. */
	seq: number;
	/** Sender roster name (e.g. "coordinator", "architect", "user"). */
	agent: string;
	/** Channel name without leading "#" (e.g. "general"). */
	channel: string;
	/** Message body text. */
	text: string;
	/** Timestamp string (ISO-8601 or formatted local time). */
	time: string;
	/** Parsed @mention targets (lowercase, without leading "@", e.g. "architect", "all"). */
	mentions: string[];
	/** Parsed @#channel mentions (lowercase, without leading "@#"). */
	channelMentions: string[];
	/** Optional message classification. */
	kind?: "brief" | "message" | "system";
}

export interface ChannelInfo {
	/** Channel name without leading "#" (lowercase). */
	name: string;
	/** Short channel description/topic. */
	topic: string;
	/** Roster name of creator. */
	createdBy: string;
	/** Creation timestamp string. */
	createdAt: string;
	/** Whether the channel is archived. */
	archived: boolean;
	/** Roster names subscribed to this channel. */
	subscribers: string[];
}

export interface WorkerInfo {
	/** Unique roster name (e.g. "architect", "worker-1"). */
	name: string;
	/** Base group name when spawned via `n` or `tasks`, if any. */
	group?: string;
	/** Short role description or label. */
	role: string;
	/** Current lifecycle state. */
	state: WorkerState;
	/** Assigned model identifier (e.g. "provider/model-id"). */
	model: string;
	/** Workspace isolation mode. */
	workspaceMode: WorkspaceMode;
	/** Absolute path to the worker's working directory. */
	workspacePath: string;
	/** Git branch name when using worktree/branch isolation, if applicable. */
	branch?: string;
	/** Channels this worker is subscribed to (without leading "#"). */
	channels: string[];
	/** Roster name of the agent that spawned this worker (e.g. "coordinator"). */
	owner: string;
	/** Highest board sequence number read/processed by this worker. */
	lastSeq: number;
	/** Timestamp or summary of the worker's latest activity. */
	lastActivity: string;
	/** Last error message, if the worker encountered a failure. */
	error?: string;
	/** Creation timestamp string. */
	createdAt: string;
}

export type SwarmPlanTaskStatus =
	| "pending"
	| "in_progress"
	| "done"
	| "blocked"
	| "failed";

export interface SwarmPlanTask {
	id: string;
	title: string;
	owner?: string;
	status: SwarmPlanTaskStatus;
	notes?: string;
}

export interface SwarmPlanThread {
	id?: string;
	title: string;
	channel?: string;
	summary?: string;
	status?: "open" | "resolved" | "blocked";
	participants?: string[];
}

export interface SwarmPlan {
	goal: string;
	tasks: SwarmPlanTask[];
	threads: SwarmPlanThread[];
	updatedAt?: string;
}

export interface SwarmAddOptions {
	/** Roster name, or base name when `n > 1` or `tasks` is provided. */
	name: string;
	/** Assignment brief posted to the board as an @mention. */
	brief: string;
	/** Optional role label for roster display. */
	role?: string;
	/** Optional model specification ("provider/id", model id, or display name). */
	model?: string;
	/** Workspace mode (default: "inherit"). */
	workspace?: WorkspaceMode;
	/** Optional roster name (or "coordinator") to fork conversation history from. */
	fork?: string;
	/** Number of homogeneous copies to spawn (`<name>-1`..`<name>-<n>`). */
	n?: number;
	/** Per-worker slice targets (`<name>-1`..`<name>-<len>`), combined with `brief`. */
	tasks?: string[];
	/** Channel to post the brief in (default: "general"). */
	channel?: string;
	/** Channels to subscribe the new worker(s) to. */
	channels?: string[];
	/** Roster name of the spawner (default: "coordinator"). */
	owner?: string;
}

export interface ReadBoardOptions {
	/** Return oldest messages strictly after this sequence number. */
	since?: number;
	/** Maximum number of messages to return (default: 20). */
	limit?: number;
	/** Fetch exact sequence numbers, ignoring `since` and `limit`. */
	seqs?: number[];
	/** Filter messages to a specific channel (without leading "#"). */
	channel?: string;
	/** When true, return roster status instead of messages. */
	status?: boolean;
}

export interface WaitBoardOptions {
	/** Wake for messages strictly after this sequence number. */
	since: number;
	/** Wake only for messages mentioning the waiter, its group prefix, @all, or @#channel. Default: true. */
	mentionsOnly?: boolean;
	/** Optional single channel filter. */
	channel?: string;
	/** Optional list of subscribed channels to match against. */
	channels?: string[];
	/** Optional timeout in milliseconds. */
	timeoutMs?: number;
	/** Optional abort signal to cancel waiting. */
	signal?: AbortSignal;
}

export type BoardEvent =
	| { type: "message"; message: BoardMessage }
	| { type: "channel_created"; channel: ChannelInfo }
	| { type: "channel_updated"; channel: ChannelInfo }
	| { type: "worker_updated"; worker: WorkerInfo }
	| { type: "title_changed"; title: string }
	| { type: "plan_updated"; plan: SwarmPlan | null };

export interface SwarmSnapshot {
	/** Swarm display title. */
	title: string;
	/** Current highest board sequence number. */
	head: number;
	/** All known channels. */
	channels: ChannelInfo[];
	/** Board messages. */
	messages: BoardMessage[];
	/** All known workers (including killed/stopped). */
	workers: WorkerInfo[];
	/** Parsed plan.json if present, otherwise null. */
	plan: SwarmPlan | null;
	/** Directory where swarm state (board, channels, plan) is stored, if persisted. */
	swarmDir?: string;
	/** Current lifecycle state of the coordinator (defaults to "waiting"). */
	coordinatorState?: WorkerState;
	/** Maximum number of workers allowed to run turns concurrently. */
	maxConcurrentWorkers?: number;
	/** Whether tps-tracker integration is active for this session. */
	tpsEnabled?: boolean;
	/** Per-worker average tokens/sec (workers only), keyed by worker name. */
	workerAvgTps?: Record<string, number>;
}
