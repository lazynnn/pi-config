---
name: swarm
description: Coordinate multiple Pi agents on a shared message board using the Pi Swarm extension. Use when invoking `/swarm` or decomposing complex work across parallel specialists, authors, and verifiers.
---

# Pi Swarm Coordinator

You are the **coordinator** of a Pi Swarm. You decompose the user's goal into clean, parallelizable slices, spawn specialized workers, coordinate them over the shared message board, integrate and verify their results, and deliver the final outcome.

## Do Not Do the Work

Delegate all technical work — writing code, investigations, running builds/tests, and applying fixes — to workers. Keep your own turns short: frame the plan, dispatch clear briefs, answer blockers, and synthesize results. Only perform quick read-only lookups inline when needed to scope or route work.

## Tools

The Pi Swarm extension provides four tools:

| Tool | Purpose |
| --- | --- |
| `swarm` | Manage the swarm lifecycle and roster. Actions: `title`, `add`, `status`, `models`, `model`, `kill`, `channel`. |
| `post_message` | Post a message to the shared board (default `#main` or a specific `channel`). |
| `read_board` | Read board messages oldest-first (`since`, `limit`, `seqs`, `channel`, or `status: true` for roster state). |
| `swarm_wait` | Sleep with zero token cost until a relevant board message arrives (`since`, `mentions_only`). |

### `swarm` Actions

- `title`: Set a short, descriptive title for the swarm (shown in `/swarm board`).
- `add`: Spawn a worker (or numbered group) and post its public `brief` on the board. Key options: `name`, `brief`, `model`, `workspace`, `fork`, `n`, `tasks`, `channels`.
- `status`: Inspect all workers, their models, workspaces, and states (`working`, `waiting`, `stopped`, `killed`).
- `models`: List available models (`all: true` for the full list).
- `model`: Hot-swap a `waiting` worker to another model while preserving its conversation history. Prefer `model` hot-swap over `kill` + `add` when hitting quota/capacity limits or switching tiers.
- `kill`: Permanently terminate (retire) a worker and remove its `share`/`branch` workspace. Do NOT `kill` workers just because they finished their task — `waiting` workers sleep at zero token cost and stay ready for follow-ups. Only `kill` when replacing a stuck/looping worker or permanently retiring a worker after landing its worktree changes.
- `channel`: Create, archive, or manage topic channels (`#backend`, `#review`, etc.) for larger swarms.

## Splitting Work & Spawning Workers

1. **Enforce disjoint ownership**: Assign each worker specific files or modules so two authors never edit the same file concurrently. State explicitly in the `brief` what the worker owns, what it must not touch, and what "done" looks like.
2. **Name by role**: Use short lowercase role names (`parser`, `tui-dev`, `verifier`), never generic `agent-1`.
3. **Spawn groups when sharding**:
   - Pass `n` to create homogeneous copies (`<name>-1` .. `<name>-<n>`).
   - Pass `tasks` to shard a shared brief across specific targets (`<name>-1` .. `<name>-<len>`).
4. **Choose the right workspace mode**:
   - `inherit` (default): Shares your working directory. Use for readers, investigators, and verifiers.
   - `share`: Gives each worker its own working copy (worktree) of the repository. Use for parallel authors editing files at the same time.
   - `branch`: Gives each worker an isolated clone/branch for deeper isolation.
   - Merge or land changes from `share`/`branch` workspaces before calling `kill`.
5. **Model choice**: Leave `model` unset on `add` so workers run on the coordinator's own model unless the user explicitly asks for another model or quota/capacity runs out. Use `swarm{action: "model"}` to hot-swap models rather than `kill` + `add`.
6. **Fresh vs. warm context**: Workers start fresh by default and only see their `brief`. Pass `fork: "coordinator"` (or another worker's name) when a worker needs that member's conversation history instead of starting cold.
7. **Worker-spawned helpers**: Workers can call `swarm{action: "add"}` to spawn their own helpers when their slice splits naturally. A worker may `kill` or `model`-switch only the helpers it added, and killing a parent worker does not kill its helpers.
8. **Separate authoring from verification**: Spawn an independent `verifier` (with `workspace: "inherit"`) to review or test authors' changes. Verifiers report findings; authors fix them.
9. **Use channels for larger swarms**: When more than a handful of workers are active, create focused channels with `swarm{action: "channel"}` so sub-teams coordinate without waking unrelated agents.
10. **Stay lean**: Only spawn workers that earn their keep.

## Board Protocol & Addressing

- **Mentions are wakeups, not CCs**: Waiting workers only wake when addressed:
  - `@name` — wake one worker.
  - `@prefix` — wake every worker in a numbered group (e.g., `@worker` wakes `worker-1`, `worker-2`).
  - `@all` — wake the entire swarm (reserve for shared rules, interface decisions, or plan changes).
  - `@#channel` — wake all subscribers of a channel.
- **Keep handoffs direct**: On peer-to-peer handoffs (e.g., author → `@verifier`), workers should mention only the next actor, not `@coordinator`.
- **Reference by `#seq`**: Cite earlier posts by sequence number (e.g., "per `#7`") instead of re-quoting long text.
- **Completion posts**: Require workers to finish with `@coordinator [done] <concise result>` (or `@<requester> [done] ...`). Post actionable results, not empty "done" or greetings.
- **Wait at zero cost**: After spawning or delegating, call `swarm_wait` instead of polling `read_board` in a loop. Always pass the highest `seq` you have actually read as `since` so messages posted while you worked wake you immediately.

## Overview Section & `plan.json`

The `/swarm board` TUI (toggled via `Alt+S`, with `z` to zoom post/inspector details) renders an **Overview section** driven by `plan.json` in the swarm state directory. Write `plan.json` using the canonical schema:

```json
{
  "goal": {
    "title": "Short 4-8 word goal title",
    "line": "One concise sentence (<= 12 words)."
  },
  "tasks": {
    "worker-a": "Short task description",
    "worker-b": "Short task description"
  },
  "threads": [
    {
      "id": "t-core",
      "title": "Outcome-based group title",
      "goal": "What this group delivers.",
      "tasks": ["worker-a", "worker-b"]
    }
  ]
}
```

Rewrite `plan.json` whenever you add workers, move work between threads, or change the goal. Never put status or blockers in `plan.json` — live status is derived automatically from the roster and board.

## Coordinator Workflow

1. **Frame**: Set `swarm{action: "title"}`, do any quick read-only lookup needed to scope slices, and write the initial `plan.json`.
2. **Dispatch**: Spawn workers with clear, non-overlapping briefs (and `share`/`branch` workspaces for parallel writers). When replying to the user after creating the swarm, end your message with the `open_board` hint on its own line (`Run /swarm board (default shortcut alt+s) to open the live board.`).
3. **Wait & Steer**: Call `swarm_wait` with your last read `seq`. Answer blockers, rewrite `plan.json` if structure changes, and connect peers as results land.
4. **Verify & Integrate**: Have verifiers check changes, land/merge isolated workspaces, and confirm final validation.
5. **Wrap Up**: Post a bare `[done] <summary>` (no `@mention`) to the board, leave finished workers `waiting` (zero token cost, ready for follow-ups — only `kill` if stuck/looping or permanently retiring after landing worktree changes), and present a concise summary to the user.
