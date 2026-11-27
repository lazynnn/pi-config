import * as fs from "node:fs";
import * as path from "node:path";
import type {
    BeforeAgentStartEvent,
    ExtensionAPI,
    ExtensionCommandContext,
    ExtensionContext,
    SessionStartEvent,
} from "@earendil-works/pi-coding-agent";

const EXTENSION_TYPE = "lazy.pi.comment.guidelines";
const GUIDELINES_PATH = path.resolve(import.meta.dirname, "GUIDELINES.md");
const GUIDELINES = fs.readFileSync(GUIDELINES_PATH, "utf8").trim();

/**
 * Injects GUIDELINES.md code comment guidelines into Pi's system prompt
 * and provides a `/comment-guidelines` command to toggle them on/off.
 */
export default function(pi: ExtensionAPI) {
    let enabled = true;

    pi.on("session_start", (_event: SessionStartEvent, ctx: ExtensionContext) => {
        try {
            const entries = ctx.sessionManager.getEntries();
            for (let i = entries.length - 1; i >= 0; i--) {
                const entry = entries[i];
                if (
                    entry.type === "custom" &&
                    entry.customType === EXTENSION_TYPE &&
                    entry.data &&
                    typeof (entry.data as { enabled?: unknown }).enabled === "boolean"
                ) {
                    enabled = (entry.data as { enabled: boolean }).enabled;
                    break;
                }
            }
        } catch {
            // ignore
        }
    });

    pi.on("before_agent_start", (event: BeforeAgentStartEvent) => {
        if (!enabled || !GUIDELINES) {
            return;
        }
        return {
            systemPrompt: `${event.systemPrompt}\n\n<code_comment_guidelines>\n${GUIDELINES}\n</code_comment_guidelines>`,
        };
    });

    pi.registerCommand("comment-guidelines", {
        description:
            "Toggle code comment guidelines in system prompt (usage: /comment-guidelines [on|off|status])",
        handler: async (args: string, ctx: ExtensionCommandContext) => {
            const arg = args.trim().toLowerCase();
            if (arg === "status") {
                const msg = `Code comment guidelines: ${enabled ? "enabled" : "disabled"}`;
                if (ctx.hasUI) ctx.ui.notify(msg, "info");
                else console.log(msg);
                return;
            }

            if (arg === "on" || arg === "enable") {
                enabled = true;
            } else if (arg === "off" || arg === "disable") {
                enabled = false;
            } else {
                enabled = !enabled;
            }

            pi.appendEntry(EXTENSION_TYPE, { enabled });

            const msg = `Code comment guidelines ${enabled ? "enabled" : "disabled"}.`;
            if (ctx.hasUI) ctx.ui.notify(msg, "info");
            else console.log(msg);
        },
    });
}
