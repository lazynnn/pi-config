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

interface TpsRecord {
    idx: number;
    tps: number;
    outputTokens: number;
    seconds: number;
}

interface RequestTps {
    tps: number;
    outputTokens: number;
    seconds: number;
}

export default function(pi: ExtensionAPI) {
    const EXTENSION_TYPE: string = "lazy.pi.tps.tracker";
    const MAX_WINDOW_SIZE: number = 30;
    const tpsHistory: TpsRecord[] = [];
    let counter: number = 1;
    let inAgentStep: boolean = false;
    let requestStart: number | null = null;
    let stepRequests: RequestTps[] = [];

    pi.on(
        "session_start",
        (_event: SessionStartEvent, _ctx: ExtensionContext) => {
            try {
                const entries = _ctx.sessionManager
                    .getEntries()
                    .slice(-MAX_WINDOW_SIZE);
                for (const entry of entries) {
                    // Look for our custom entry type
                    if (
                        entry.type === "custom" &&
                        entry.customType === EXTENSION_TYPE &&
                        entry.data
                    ) {
                        const data = entry.data as TpsRecord;
                        tpsHistory.push({
                            idx: data.idx,
                            tps: data.tps,
                            outputTokens: data.outputTokens,
                            seconds: data.seconds,
                        });
                        ++counter;
                    }
                }

                if (_ctx.hasUI && tpsHistory.length > 0) {
                    _ctx.ui.setStatus(
                        "tps",
                        `⚡${tpsHistory.at(-1)?.tps.toFixed(1)} tok/s`,
                    );
                }
            } catch {
                // ignore
            }
        },
    );

    // start of agent step
    pi.on("agent_start", () => {
        inAgentStep = true;
        requestStart = null;
        stepRequests = [];
    });

    // start of each turn / request in the step
    pi.on("turn_start", () => {
        if (!inAgentStep) {
            return;
        }
        requestStart = Date.now();
    });

    // refine start timestamp to when the provider HTTP request is actually sent
    pi.on("before_provider_request", () => {
        if (!inAgentStep || requestStart === null) {
            return;
        }
        requestStart = Date.now();
    });

    // end of each assistant message (before any tool execution)
    pi.on("message_end", (event: MessageEndEvent, ctx: ExtensionContext) => {
        if (!inAgentStep || requestStart === null) {
            return;
        }
        if (event.message.role !== "assistant") {
            return;
        }

        const elapsedSeconds = (Date.now() - requestStart) / 1000;
        requestStart = null;
        if (elapsedSeconds <= 0) {
            return;
        }

        const outputTokens =
            (event.message as { usage?: { output?: number } })?.usage?.output || 0;
        if (outputTokens <= 0) {
            return;
        }

        const tps = outputTokens / elapsedSeconds;
        stepRequests.push({
            tps,
            outputTokens,
            seconds: elapsedSeconds,
        });

        if (ctx.hasUI) {
            const avgSoFar =
                stepRequests.reduce((sum, r) => sum + r.tps, 0) / stepRequests.length;
            ctx.ui.setStatus("tps", `⚡${avgSoFar.toFixed(1)} tok/s`);
        }
    });

    // end of agent step: average all recorded request TPS values
    pi.on("agent_end", (_event: AgentEndEvent, _ctx: ExtensionContext) => {
        inAgentStep = false;
        requestStart = null;
        if (stepRequests.length === 0) {
            return;
        }

        const avgTps =
            stepRequests.reduce((sum, r) => sum + r.tps, 0) / stepRequests.length;
        const totalOutputTokens = stepRequests.reduce(
            (sum, r) => sum + r.outputTokens,
            0,
        );
        const totalSeconds = stepRequests.reduce((sum, r) => sum + r.seconds, 0);
        stepRequests = [];

        if (tpsHistory.length >= MAX_WINDOW_SIZE) {
            tpsHistory.shift();
        }
        tpsHistory.push({
            idx: counter++,
            tps: avgTps,
            outputTokens: totalOutputTokens,
            seconds: totalSeconds,
        });
        pi.appendEntry(EXTENSION_TYPE, tpsHistory.at(-1));

        if (_ctx.hasUI) {
            _ctx.ui.setStatus("tps", `⚡${avgTps.toFixed(1)} tok/s`);
        }
    });

    // Register /tps command using asciichart
    pi.registerCommand("tps", {
        description: "Show recent token/s trend line chart for this session",
        handler: async (_args, _ctx) => {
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

            const avgTps =
                tpsHistory.reduce((a, b) => a + b.tps, 0) / tpsHistory.length;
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
