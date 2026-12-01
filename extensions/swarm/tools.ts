import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import type { ChannelOperation, SwarmManager } from "./manager.ts";

export const OPEN_BOARD_HINT =
	"Run /swarm board (default shortcut alt+s) to open the live board.";

type ToolJsonDetails = Record<string, unknown>;

function jsonResult(payload: ToolJsonDetails): AgentToolResult<ToolJsonDetails> {
	return {
		content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
		details: payload,
	};
}

function errorResult(err: unknown): AgentToolResult<ToolJsonDetails> {
	const message = err instanceof Error ? err.message : String(err);
	const payload: ToolJsonDetails = { ok: false, error: message };
	return {
		content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
		details: payload,
	};
}

const SWARM_ACTIONS = [
	"title",
	"add",
	"status",
	"models",
	"model",
	"kill",
	"channel",
] as const;

const WORKSPACE_MODES = ["inherit", "share", "branch"] as const;

const CHANNEL_OPS = [
	"create",
	"list",
	"subscribe",
	"unsubscribe",
	"archive",
] as const;

function asRecord(params: unknown): Record<string, unknown> {
	if (!params || typeof params !== "object" || Array.isArray(params)) {
		throw new Error("Tool parameters must be a JSON object.");
	}
	return params as Record<string, unknown>;
}

function requireNonEmptyString(
	value: unknown,
	field: string,
	opts: { trim?: boolean } = {},
): string {
	if (typeof value !== "string") {
		throw new Error(`Parameter "${field}" must be a non-empty string.`);
	}
	const trimmed = value.trim();
	if (trimmed.length === 0) {
		throw new Error(`Parameter "${field}" must be a non-empty string.`);
	}
	return opts.trim ? trimmed : value;
}

function optionalString(
	value: unknown,
	field: string,
	opts: { allowEmpty?: boolean; trim?: boolean } = {},
): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string") {
		throw new Error(`Parameter "${field}" must be a string.`);
	}
	const trimmed = value.trim();
	if (!opts.allowEmpty && trimmed.length === 0) {
		throw new Error(`Parameter "${field}" must be a non-empty string.`);
	}
	return opts.trim ? trimmed : value;
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "boolean") {
		throw new Error(`Parameter "${field}" must be a boolean.`);
	}
	return value;
}

function optionalFiniteNumber(
	value: unknown,
	field: string,
	opts: { integer?: boolean; min?: number } = {},
): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isFinite(value)) {
		throw new Error(`Parameter "${field}" must be a finite number.`);
	}
	if (opts.integer && !Number.isInteger(value)) {
		throw new Error(`Parameter "${field}" must be an integer.`);
	}
	if (opts.min !== undefined && value < opts.min) {
		throw new Error(`Parameter "${field}" must be >= ${opts.min}.`);
	}
	return value;
}

function requireFiniteNumber(
	value: unknown,
	field: string,
	opts: { integer?: boolean; min?: number } = {},
): number {
	if (value === undefined) {
		throw new Error(`Parameter "${field}" is required and must be a finite number.`);
	}
	return optionalFiniteNumber(value, field, opts) as number;
}

function optionalStringArray(
	value: unknown,
	field: string,
	opts: { nonEmptyItems?: boolean } = {},
): string[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value)) {
		throw new Error(`Parameter "${field}" must be an array of strings.`);
	}
	for (let i = 0; i < value.length; i++) {
		const item = value[i];
		if (typeof item !== "string") {
			throw new Error(
				`Parameter "${field}[${i}]" must be a string.`,
			);
		}
		if (opts.nonEmptyItems && item.trim().length === 0) {
			throw new Error(
				`Parameter "${field}[${i}]" must be a non-empty string.`,
			);
		}
	}
	return value as string[];
}

function optionalNumberArray(
	value: unknown,
	field: string,
): number[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value)) {
		throw new Error(`Parameter "${field}" must be an array of numbers.`);
	}
	for (let i = 0; i < value.length; i++) {
		const item = value[i];
		if (typeof item !== "number" || !Number.isFinite(item) || !Number.isInteger(item) || item < 1) {
			throw new Error(
				`Parameter "${field}[${i}]" must be a positive integer.`,
			);
		}
	}
	return value as number[];
}

function optionalEnum<T extends string>(
	value: unknown,
	field: string,
	allowed: readonly T[],
): T | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || !allowed.includes(value as T)) {
		throw new Error(
			`Parameter "${field}" must be one of: ${allowed.join(", ")}.`,
		);
	}
	return value as T;
}

function requireEnum<T extends string>(
	value: unknown,
	field: string,
	allowed: readonly T[],
): T {
	if (value === undefined) {
		throw new Error(
			`Parameter "${field}" is required and must be one of: ${allowed.join(", ")}.`,
		);
	}
	return optionalEnum(value, field, allowed) as T;
}

const SwarmToolParams = Type.Object({
	action: Type.Union(
		[
			Type.Literal("title"),
			Type.Literal("add"),
			Type.Literal("status"),
			Type.Literal("models"),
			Type.Literal("model"),
			Type.Literal("kill"),
			Type.Literal("channel"),
		],
		{
			description:
				"Swarm management action: title (coordinator only), add, status, models, model, kill, or channel.",
		},
	),
	title: Type.Optional(
		Type.String({
			description: "Short display title for the swarm (for action: 'title').",
		}),
	),
	name: Type.Optional(
		Type.String({
			description:
				"Worker roster name (or base name when n > 1 or tasks is set) for add, model, or kill.",
		}),
	),
	brief: Type.Optional(
		Type.String({
			description:
				"Public assignment brief posted on the board for the worker (for action: 'add').",
		}),
	),
	role: Type.Optional(
		Type.String({
			description: "Optional short role label for roster display (for action: 'add').",
		}),
	),
	n: Type.Optional(
		Type.Number({
			description:
				"Number of homogeneous copies to spawn (<name>-1..<name>-<n>) for action: 'add'.",
		}),
	),
	tasks: Type.Optional(
		Type.Array(Type.String(), {
			description:
				"Per-worker slice targets (<name>-1..<name>-<len>) combined with brief for action: 'add'.",
		}),
	),
	model: Type.Optional(
		Type.String({
			description:
				"Model ref ('provider/id'), id, or display name for action: 'add' or 'model'.",
		}),
	),
	fork: Type.Optional(
		Type.String({
			description:
				"Existing member name or 'coordinator' to fork session history from (for action: 'add').",
		}),
	),
	workspace: Type.Optional(
		Type.Union(
			[
				Type.Literal("inherit"),
				Type.Literal("share"),
				Type.Literal("branch"),
			],
			{
				description:
					"Workspace mode: 'inherit' (default), 'share' (git worktree), or 'branch' (local git clone).",
			},
		),
	),
	channels: Type.Optional(
		Type.Array(Type.String(), {
			description:
				"Channels to subscribe spawned worker(s) to (for action: 'add').",
		}),
	),
	all: Type.Optional(
		Type.Boolean({
			description:
				"When true, list all registered models rather than only available ones (for action: 'models').",
		}),
	),
	op: Type.Optional(
		Type.Union(
			[
				Type.Literal("create"),
				Type.Literal("list"),
				Type.Literal("subscribe"),
				Type.Literal("unsubscribe"),
				Type.Literal("archive"),
			],
			{
				description:
					"Channel operation: create, list, subscribe, unsubscribe, or archive (for action: 'channel').",
			},
		),
	),
	channel: Type.Optional(
		Type.String({
			description:
				"Channel name without leading '#' (for action: 'channel' or brief target channel in 'add').",
		}),
	),
	topic: Type.Optional(
		Type.String({
			description:
				"Channel topic/description (for action: 'channel', op: 'create').",
		}),
	),
	member: Type.Optional(
		Type.String({
			description:
				"Member name for channel subscribe/unsubscribe (defaults to caller).",
		}),
	),
	reason: Type.Optional(
		Type.String({
			description: "Optional reason for switching models (for action: 'model').",
		}),
	),
});

const PostMessageParams = Type.Object({
	text: Type.String({
		description:
			"Message body to post on the swarm board. Use @name, @group, @all, or @#channel to wake recipients.",
	}),
	channel: Type.Optional(
		Type.String({
			description:
				"Target channel name without leading '#' (defaults to 'main').",
		}),
	),
});

const ReadBoardParams = Type.Object({
	since: Type.Optional(
		Type.Number({
			description:
				"Return oldest messages strictly after this sequence number.",
		}),
	),
	limit: Type.Optional(
		Type.Number({
			description: "Maximum number of messages to return (default: 20).",
		}),
	),
	seqs: Type.Optional(
		Type.Array(Type.Number(), {
			description:
				"Fetch exact sequence numbers, ignoring since and limit.",
		}),
	),
	channel: Type.Optional(
		Type.String({
			description:
				"Filter to a specific channel name without '#', or '*' for all channels.",
		}),
	),
	status: Type.Optional(
		Type.Boolean({
			description:
				"When true, return the swarm roster status instead of messages.",
		}),
	),
});

const SwarmWaitParams = Type.Object({
	since: Type.Number({
		description:
			"Wake for messages strictly after this sequence number (pass the highest seq you have read).",
	}),
	mentions_only: Type.Optional(
		Type.Boolean({
			description:
				"Wake only for messages mentioning you, your group, @all, or @#channel (default: true).",
		}),
	),
	channel: Type.Optional(
		Type.String({
			description: "Optional single channel filter.",
		}),
	),
	timeout_ms: Type.Optional(
		Type.Number({
			description: "Optional wait timeout in milliseconds.",
		}),
	),
});

type SwarmToolInput = Static<typeof SwarmToolParams>;
type PostMessageInput = Static<typeof PostMessageParams>;
type ReadBoardInput = Static<typeof ReadBoardParams>;
type SwarmWaitInput = Static<typeof SwarmWaitParams>;

/**
 * Create the 4 swarm tools (`swarm`, `post_message`, `read_board`, `swarm_wait`)
 * scoped to a specific swarm member (`"coordinator"` or a worker name).
 */
export function createSwarmTools(
	agentName: string,
	getManager: () => SwarmManager,
): ToolDefinition[] {
	const swarmTool: ToolDefinition<typeof SwarmToolParams, ToolJsonDetails> = {
		name: "swarm",
		label: "Swarm",
		description:
			"Manage the Pi Swarm: set title (coordinator only), add workers, inspect status, list/switch models, kill workers, and manage channels.",
		parameters: SwarmToolParams,
		execute: async (_toolCallId, params: SwarmToolInput) => {
			try {
				const raw = asRecord(params);
				const action = requireEnum(raw.action, "action", SWARM_ACTIONS);
				const manager = getManager();
				switch (action) {
					case "title": {
						if (agentName !== "coordinator") {
							return errorResult(
								"Permission denied: only the coordinator may set the swarm title.",
							);
						}
						const title = requireNonEmptyString(raw.title, "title", {
							trim: true,
						});
						manager.setTitle(title);
						return jsonResult({
							ok: true,
							action: "title",
							title: manager.getTitle(),
						});
					}

					case "add": {
						const name = requireNonEmptyString(raw.name, "name", {
							trim: true,
						});
						const brief = requireNonEmptyString(raw.brief, "brief");
						const role = optionalString(raw.role, "role", { trim: true });
						const model = optionalString(raw.model, "model", { trim: true });
						const workspace = optionalEnum(
							raw.workspace,
							"workspace",
							WORKSPACE_MODES,
						);
						const fork = optionalString(raw.fork, "fork", { trim: true });
						const n = optionalFiniteNumber(raw.n, "n", {
							integer: true,
							min: 1,
						});
						const tasks = optionalStringArray(raw.tasks, "tasks", {
							nonEmptyItems: true,
						});
						const channel = optionalString(raw.channel, "channel", {
							trim: true,
						});
						const channels = optionalStringArray(raw.channels, "channels", {
							nonEmptyItems: true,
						});

						const workers = await manager.addWorker(
							{
								name,
								brief,
								role,
								model,
								workspace,
								fork,
								n,
								tasks,
								channel,
								channels,
							},
							agentName,
						);
						return jsonResult({
							ok: true,
							action: "add",
							workers,
							head: manager.board.getHead(),
							open_board: OPEN_BOARD_HINT,
						});
					}

					case "status": {
						const status = manager.getStatus();
						return jsonResult({
							ok: true,
							action: "status",
							...status,
							open_board: OPEN_BOARD_HINT,
						});
					}

					case "models": {
						const all = optionalBoolean(raw.all, "all") ?? false;
						const models = manager.listModels(all);
						return jsonResult({
							ok: true,
							action: "models",
							all,
							models,
						});
					}

					case "model": {
						const name = optionalString(raw.name, "name", { trim: true });
						const model = optionalString(raw.model, "model", { trim: true });
						const reason = optionalString(raw.reason, "reason", {
							allowEmpty: true,
							trim: true,
						});
						const target = name || agentName;
						if (target === "coordinator") {
							return errorResult(
								'Cannot switch the coordinator model via the swarm tool; specify a worker "name".',
							);
						}
						const worker = await manager.switchModel(
							target,
							model,
							agentName,
							reason,
						);
						return jsonResult({
							ok: true,
							action: "model",
							worker,
						});
					}

					case "kill": {
						const name = requireNonEmptyString(raw.name, "name", {
							trim: true,
						});
						const killed = await manager.killWorker(name, agentName);
						return jsonResult({
							ok: true,
							action: "kill",
							killed,
						});
					}

					case "channel": {
						const op = requireEnum(raw.op, "op", CHANNEL_OPS);
						const channel = optionalString(raw.channel, "channel", {
							trim: true,
						});
						const topic = optionalString(raw.topic, "topic", {
							allowEmpty: true,
						});
						const member = optionalString(raw.member, "member", { trim: true });
						if (op !== "list" && !channel) {
							return errorResult(
								`Parameter "channel" is required for channel op "${op}".`,
							);
						}
						const result = manager.channelOp(
							op as ChannelOperation,
							{
								channel,
								topic,
								member,
							},
							agentName,
						);
						return jsonResult({
							ok: true,
							action: "channel",
							op,
							result,
						});
					}
				}
			} catch (err) {
				return errorResult(err);
			}
		},
	};

	const postMessageTool: ToolDefinition<typeof PostMessageParams, ToolJsonDetails> = {
		name: "post_message",
		label: "Post Message",
		description:
			"Post a message to the shared swarm board. Mention recipients with @name, @group, @all, or @#channel to wake them.",
		parameters: PostMessageParams,
		execute: async (_toolCallId, params: PostMessageInput) => {
			try {
				const raw = asRecord(params);
				const text = requireNonEmptyString(raw.text, "text");
				const channel = optionalString(raw.channel, "channel", { trim: true });
				const manager = getManager();
				const message = manager.board.post({
					agent: agentName,
					text,
					channel,
				});
				return jsonResult({
					ok: true,
					message,
					head: manager.board.getHead(),
				});
			} catch (err) {
				return errorResult(err);
			}
		},
	};

	const readBoardTool: ToolDefinition<typeof ReadBoardParams, ToolJsonDetails> = {
		name: "read_board",
		label: "Read Board",
		description:
			"Read messages from the shared swarm board (oldest first), or return the roster when status=true.",
		parameters: ReadBoardParams,
		execute: async (_toolCallId, params: ReadBoardInput) => {
			try {
				const raw = asRecord(params);
				const statusFlag = optionalBoolean(raw.status, "status") ?? false;
				const manager = getManager();
				if (statusFlag) {
					const status = manager.getStatus();
					return jsonResult({
						ok: true,
						...status,
						open_board: OPEN_BOARD_HINT,
					});
				}

				const since = optionalFiniteNumber(raw.since, "since", {
					integer: true,
					min: 0,
				});
				const limit = optionalFiniteNumber(raw.limit, "limit", {
					integer: true,
					min: 0,
				});
				const seqs = optionalNumberArray(raw.seqs, "seqs");
				const requestedChannel = optionalString(raw.channel, "channel", {
					trim: true,
				});

				const isCoordinator = agentName === "coordinator";
				const worker = isCoordinator ? undefined : manager.getWorker(agentName);
				const channel = requestedChannel ?? (isCoordinator ? "*" : undefined);

				const result = manager.board.read({
					since,
					limit,
					seqs,
					channel,
					viewer: isCoordinator ? undefined : agentName,
					viewerChannels: worker ? worker.channels : undefined,
				});

				return jsonResult({
					ok: true,
					...result,
				});
			} catch (err) {
				return errorResult(err);
			}
		},
	};

	const swarmWaitTool: ToolDefinition<typeof SwarmWaitParams, ToolJsonDetails> = {
		name: "swarm_wait",
		label: "Swarm Wait",
		description:
			"Sleep until a new matching message is posted to the swarm board after the given sequence number.",
		parameters: SwarmWaitParams,
		execute: async (_toolCallId, params: SwarmWaitInput, signal) => {
			try {
				const raw = asRecord(params);
				const since = requireFiniteNumber(raw.since, "since", {
					integer: true,
					min: 0,
				});
				const mentionsOnly =
					optionalBoolean(raw.mentions_only, "mentions_only") ?? true;
				const channel = optionalString(raw.channel, "channel", { trim: true });
				const timeoutMs = optionalFiniteNumber(raw.timeout_ms, "timeout_ms", {
					min: 0,
				});

				const manager = getManager();
				const isCoordinator = agentName === "coordinator";
				const worker = isCoordinator ? undefined : manager.getWorker(agentName);

				const result = await manager.board.wait({
					agent: agentName,
					since,
					mentionsOnly,
					group: worker?.group,
					channels: isCoordinator ? undefined : worker?.channels,
					channel,
					timeoutMs,
					signal,
				});

				return jsonResult({
					ok: true,
					...result,
				});
			} catch (err) {
				return errorResult(err);
			}
		},
	};

	return [swarmTool, postMessageTool, readBoardTool, swarmWaitTool] as ToolDefinition[];
}
