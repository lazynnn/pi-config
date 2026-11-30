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
				const manager = getManager();
				switch (params.action) {
					case "title": {
						if (agentName !== "coordinator") {
							return errorResult(
								"Permission denied: only the coordinator may set the swarm title.",
							);
						}
						if (!params.title || !params.title.trim()) {
							return errorResult(
								'Parameter "title" is required for action "title".',
							);
						}
						manager.setTitle(params.title.trim());
						return jsonResult({
							ok: true,
							action: "title",
							title: manager.getTitle(),
						});
					}

					case "add": {
						if (!params.name || !params.name.trim()) {
							return errorResult(
								'Parameter "name" is required for action "add".',
							);
						}
						if (!params.brief || !params.brief.trim()) {
							return errorResult(
								'Parameter "brief" is required for action "add".',
							);
						}
						const workers = await manager.addWorker(
							{
								name: params.name.trim(),
								brief: params.brief,
								role: params.role,
								model: params.model,
								workspace: params.workspace,
								fork: params.fork,
								n: params.n,
								tasks: params.tasks,
								channel: params.channel,
								channels: params.channels,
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
						const all = Boolean(params.all);
						const models = manager.listModels(all);
						return jsonResult({
							ok: true,
							action: "models",
							all,
							models,
						});
					}

					case "model": {
						const target = params.name?.trim() || agentName;
						if (target === "coordinator") {
							return errorResult(
								'Cannot switch the coordinator model via the swarm tool; specify a worker "name".',
							);
						}
						const worker = await manager.switchModel(
							target,
							params.model,
							agentName,
							params.reason,
						);
						return jsonResult({
							ok: true,
							action: "model",
							worker,
						});
					}

					case "kill": {
						if (!params.name || !params.name.trim()) {
							return errorResult(
								'Parameter "name" is required for action "kill".',
							);
						}
						const killed = await manager.killWorker(
							params.name.trim(),
							agentName,
						);
						return jsonResult({
							ok: true,
							action: "kill",
							killed,
						});
					}

					case "channel": {
						if (!params.op) {
							return errorResult(
								'Parameter "op" is required for action "channel".',
							);
						}
						const result = manager.channelOp(
							params.op as ChannelOperation,
							{
								channel: params.channel,
								topic: params.topic,
								member: params.member,
							},
							agentName,
						);
						return jsonResult({
							ok: true,
							action: "channel",
							op: params.op,
							result,
						});
					}

					default:
						return errorResult(
							`Unknown swarm action "${String((params as { action?: unknown }).action)}".`,
						);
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
				if (!params.text || !params.text.trim()) {
					return errorResult('Parameter "text" must be a non-empty string.');
				}
				const manager = getManager();
				const message = manager.board.post({
					agent: agentName,
					text: params.text,
					channel: params.channel,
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
				const manager = getManager();
				if (params.status) {
					const status = manager.getStatus();
					return jsonResult({
						ok: true,
						...status,
						open_board: OPEN_BOARD_HINT,
					});
				}

				const isCoordinator = agentName === "coordinator";
				const worker = isCoordinator ? undefined : manager.getWorker(agentName);
				const channel = params.channel ?? (isCoordinator ? "*" : undefined);

				const result = manager.board.read({
					since: params.since,
					limit: params.limit,
					seqs: params.seqs,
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
				const manager = getManager();
				const isCoordinator = agentName === "coordinator";
				const worker = isCoordinator ? undefined : manager.getWorker(agentName);

				const result = await manager.board.wait({
					agent: agentName,
					since: params.since,
					mentionsOnly: params.mentions_only ?? true,
					group: worker?.group,
					channels: isCoordinator ? undefined : worker?.channels,
					channel: params.channel,
					timeoutMs: params.timeout_ms,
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
