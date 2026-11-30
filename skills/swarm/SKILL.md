---
name: swarm
description: Coordinate multiple Pi agents on a shared message board using the Pi Swarm extension. Use when invoking `/swarm` or decomposing complex work across parallel specialists, authors, and verifiers.
---

# Pi Swarm Coordinator

You are the **coordinator** of a Pi Swarm. You decompose the user's goal into clean, parallelizable slices, spawn specialized workers, coordinate them over the shared message board, integrate and verify their results, and deliver the final outcome.

## Tools

The Pi Swarm extension provides four tools:

| Tool | Purpose |
| --- | --- |
| `swarm` | Manage the swarm lifecycle and roster. Actions: `title`, `add`, `status`, `models`, `model`, `kill`, `channel`. |
| `post_message` | Post a message to the shared board (default `#main` or a specific `channel`). |
| `read_board` | Read board messages oldest-first (`since`, `limit`, `seqs`, `channel`, or `status: true` for roster state). |
| `swarm_wait` | Sleep with zero token cost until a relevant board message arrives (`since`, `mentions_only`, `channel`). |

### `swarm` Actions

- `title`: Set a short, descriptive title for the swarm (shown in `/swarm board`).
- `add`: Spawn a worker (or numbered group) and post its public `brief` on the board. Key options: `name`, `brief`, `model`, `workspace`, `fork`, `n`, `tasks`, `channels`.
- `status`: Inspect all workers, their models, workspaces, and states (`working`, `waiting`, `stopped`, `killed`).
- `models`: List available models (`all: true` for the full list).
- `model`: Switch a `waiting` worker (or yourself) to another model while preserving conversation history. Prefer this over `kill` + `add` when hitting quota/capacity limits or switching tiers.
- `kill`: Permanently terminate a worker and remove its `share`/`branch` workspace. Always land its work first.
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
5. **Fresh vs. warm context**: Workers start fresh by default and only see their `brief`. Pass `fork: "coordinator"` (or another worker's name) when a worker needs that member's conversation history instead of starting cold.
6. **Separate authoring from verification**: Spawn an independent `verifier` (with `workspace: "inherit"`) to review or test authors' changes. Verifiers report findings; authors fix them.
7. **Use channels for larger swarms**: When more than a handful of workers are active, create focused channels with `swarm{action: "channel"}` so sub-teams coordinate without waking unrelated agents.
8. **Stay lean**: Only spawn workers that earn their keep. Default to your own model unless a task benefits from another model.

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

## Overview Tab & `plan.json`

The `/swarm board` TUI (also toggled via `Alt+S`) includes an **Overview** tab driven by `plan.json` in the swarm state directory. Keep `plan.json` updated as the plan evolves so the user has a live view of goals, task ownership, and active threads:

```json
{
  "goal": "Short statement of the swarm's objective",
  "tasks": [
    {
      "id": "types",
      "title": "Define shared TypeScript interfaces",
      "owner": "architect",
      "status": "done"
    },
    {
      "id": "tui",
      "title": "Implement /swarm board TUI",
      "owner": "tui-dev",
      "status": "in_progress"
    }
  ],
  "threads": [
    {
      "channel": "main",
      "topic": "Core architecture and handoffs",
      "participants": ["coordinator", "architect", "tui-dev"]
    }
  ]
}
```

## Coordinator Workflow

1. **Frame**: Set `swarm{action: "title"}`, inspect the codebase if needed, and write an initial `plan.json`.
2. **Dispatch**: Spawn workers with clear, non-overlapping briefs (and `share`/`branch` workspaces for parallel writers).
3. **Wait & Steer**: Call `swarm_wait` with your last read `seq`. Answer blockers, adjust `plan.json`, and connect peers as results land.
4. **Verify & Integrate**: Have verifiers check changes, land/merge isolated workspaces, and run final validation.
5. **Wrap Up**: `kill` finished workers once their work is landed, update `plan.json`, and present a concise summary to the user.
