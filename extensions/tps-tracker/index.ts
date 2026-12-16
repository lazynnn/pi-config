import {
    DynamicBorder,
    type AgentEndEvent,
    type ExtensionAPI,
    type ExtensionContext,
    type MessageEndEvent,
    type SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { Text, Container } from "@earendil-works/pi-tui";
import * as asciichart from "asciichart";
import {
    DEFAULT_MAX_WINDOW_SIZE,
    TPS_TRACKER_PING_EVENT,
    TPS_TRACKER_READY_EVENT,
    TpsTracker,
    type TpsRecord,
} from "./tracker.ts";

export {
    DEFAULT_MAX_WINDOW_SIZE,
    TPS_TRACKER_PING_EVENT,
    TPS_TRACKER_READY_EVENT,
    TpsTracker,
    type RequestTps,
    type TpsRecord,
} from "./tracker.ts";

export default function(pi: ExtensionAPI) {
    const EXTENSION_TYPE: string = "lazy.pi.tps.tracker";
    const MAX_WINDOW_SIZE: number = DEFAULT_MAX_WINDOW_SIZE;
    const tracker = new TpsTracker(MAX_WINDOW_SIZE);

    const announceReady = () => {
        pi.events?.emit(TPS_TRACKER_READY_EVENT, { version: 1 });
    };

    // Announce presence to peer extensions (e.g., swarm) regardless of load order.
    pi.events?.on(TPS_TRACKER_PING_EVENT, () => {
        announceReady();
    });
    announceReady();

    pi.on(
        "session_start",
        (_event: SessionStartEvent, _ctx: ExtensionContext) => {
            announceReady();
            try {
                const entries = _ctx.sessionManager
                    .getEntries()
                    .slice(-MAX_WINDOW_SIZE);
                const restored: TpsRecord[] = [];
                for (const entry of entries) {
                    // Look for our custom entry type
                    if (
                        entry.type === "custom" &&
                        entry.customType === EXTENSION_TYPE &&
                        entry.data
                    ) {
                        const data = entry.data as TpsRecord;
                        restored.push({
                            idx: data.idx,
                            tps: data.tps,
                            outputTokens: data.outputTokens,
                            seconds: data.seconds,
                        });
                    }
                }
                tracker.restoreHistory(restored);

                const last = tracker.getLastRecord();
                if (_ctx.hasUI && last) {
                    _ctx.ui.setStatus(
                        "tps",
                        `⚡${last.tps.toFixed(1)} tok/s`,
                    );
                }
            } catch {
                // ignore
            }
        },
    );

    // start of agent step
    pi.on("agent_start", () => {
        tracker.onAgentStart();
    });

    // start of each turn / request in the step
    pi.on("turn_start", () => {
        tracker.onTurnStart();
    });

    // refine start timestamp to when the provider HTTP request is actually sent
    pi.on("before_provider_request", () => {
        tracker.onBeforeProviderRequest();
    });

    // end of each assistant message (before any tool execution)
    pi.on("message_end", (event: MessageEndEvent, ctx: ExtensionContext) => {
        const res = tracker.onMessageEnd(event.message);
        if (!res) {
            return;
        }

        if (ctx.hasUI) {
            ctx.ui.setStatus("tps", `⚡${res.stepAvgTps.toFixed(1)} tok/s`);
        }
    });

    // end of agent step: average all recorded request TPS values
    pi.on("agent_end", (_event: AgentEndEvent, _ctx: ExtensionContext) => {
        const record = tracker.onAgentEnd();
        if (!record) {
            return;
        }

        pi.appendEntry(EXTENSION_TYPE, record);

        if (_ctx.hasUI) {
            _ctx.ui.setStatus("tps", `⚡${record.tps.toFixed(1)} tok/s`);
        }
    });

    // Register /tps command using asciichart
    pi.registerCommand("tps", {
        description: "Show recent token/s trend line chart for this session",
        handler: async (_args, _ctx) => {
            const tpsHistory = tracker.getHistory();
            if (!_ctx.hasUI) {
                console.log(
                    `Last turn: ${tpsHistory.length > 0 ? `${tpsHistory.at(-1)?.tps.toFixed(1)} tok/s` : "No turns yet"}`,
                );
                return;
            }

            if (tpsHistory.length === 0) {
                _ctx.ui.notify(
                    "No generation speed data recorded yet in this session.",
                    "info",
                );
                return;
            }

            const tpsValues = tpsHistory.map((r) => r.tps);
            // Render true ASCII line chart with asciichart
            const chartString = asciichart.plot(tpsValues, {
                height: 6,
                padding: "      ",
                format: (x: number) => x.toFixed(1).padStart(6, " "),
            });

            const avgTps = tracker.getSessionAvgTps() ?? 0;
            const lastRecord = tpsHistory.at(-1)!;

            const reportLines = [
                `📊 Session TPS Trend (Tokens / Second)`,
                `Last Turn (#${lastRecord.idx}): ${lastRecord.tps.toFixed(1)} tok/s (${lastRecord.outputTokens} tokens in ${lastRecord.seconds.toFixed(1)}s)`,
                `Session Avg:     ${avgTps.toFixed(1)} tok/s`,
                ``,
                ...chartString.split("\n"),
                ``,
                `Press Enter, Esc, or q to close.`,
            ];

            await _ctx.ui.custom((_tui, _theme, _kb, done) => {
                let container = new Container();
                container.addChild(
                    new DynamicBorder((str) => _theme.fg("border", str)),
                );
                container.addChild(new Text(reportLines.join("\n"), 1, 1));
                container.addChild(
                    new DynamicBorder((str) => _theme.fg("border", str)),
                );
                return {
                    render: (_width) => container.render(_width),
                    handleInput: (data: string) => {
                        if (
                            data === "\r" ||
                            data === "\n" ||
                            data === "\x1b" ||
                            data === "q"
                        ) {
                            done(undefined);
                        }
                    },
                    invalidate: () => { },
                };
            });
        },
    });
}
