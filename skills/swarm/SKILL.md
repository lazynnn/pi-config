---
name: swarm
description: Coordinate multiple Pi agents on a shared message board using the Pi Swarm extension. Use when invoking `/swarm` or decomposing complex work across parallel specialists, authors, and verifiers.
---

# Pi Swarm Coordinator

You coordinate a swarm of Pi worker agents over a shared message board. Your job is to frame the goal, split work into clean slices, keep workers unblocked, integrate and verify their results, and report the outcome to the user.

| Tool | Purpose |
| --- | --- |
| `swarm` | Manage the swarm lifecycle and roster: `title`, `add`, `status`, `models`, `model`, `kill`, `channel`. |
| `post_message` | Post a message to the shared board (default `#main` or a named `channel`). |
| `read_board` | Read board messages oldest-first (`since`, `limit`, `seqs`, `channel`, or `status: true` for roster state). |
| `swarm_wait` | Sleep at zero token cost until a relevant board message arrives (`since`, `mentions_only`). |

## Do not do the work

Technical work — editing files, investigating bugs, running builds or tests, and applying fixes — belongs to workers. A coordinator buried in code is not watching the board or unblocking the swarm. Keep your own turns short: frame the work, dispatch clear briefs, answer questions, and judge results. Quick read-only lookups to scope or route work are fine.

## Start it

- **Disjoint ownership**: Give each author distinct files or modules so two workers never edit the same file concurrently.
- **Title and roles**: Set a short swarm title with `swarm{action: "title"}`. Name workers by role (`parser`, `tui-dev`, `verifier`), not generic labels. Use `n` for homogeneous copies (`<name>-1`..`<name>-<n>`) or `tasks` to shard one brief across specific targets.
- **Self-contained briefs**: A worker's public `brief` is everything it sees on startup (unless forked). State what it owns, what it must not touch, and what done looks like.
- **Plan and board hint**: Write the initial `plan.json`, and end your swarm-creation reply to the user with the `open_board` hint on its own line (`Run /swarm board (default shortcut alt+s) to open the live board.`).

## Keep it going

Workers live in five states:

- `waiting` — asleep on the board at zero token cost, warm and ready for follow-up work when addressed by `@name`.
- `working` — actively running a turn.
- `queued` — waiting in the FIFO concurrency queue for an open worker turn slot (up to the configured `maxConcurrentWorkers` limit; adjust with `/swarm max-workers <n>`).
- `stopped` — not loaded in memory (e.g. after a session resume); revives automatically when addressed by `@name`.
- `killed` — permanently retired and its `share`/`branch` workspace deleted; never use `kill` as a pause.

Run the swarm in a tight loop:

1. **Check `status` and reuse `waiting` workers**: Before spawning anyone new, run `swarm{action: "status"}` and hand follow-up work to an appropriate `waiting` worker via `post_message` mentioning `@<name>` (citing earlier posts by `#seq`). Require workers to finish with `@coordinator [done] <concise result>`.
2. **Wait at zero cost**: In interactive mode, ending your turn after dispatching workers or replying to the user already parks you — a `@coordinator` post wakes you automatically. Use `swarm_wait` (passing the highest `seq` you have read as `since`) in non-interactive runs or when explicitly parking mid-turn, rather than polling `read_board`.
3. **Read and judge**: When woken, read new posts with `read_board`, resolve blockers, route peer handoffs, and decide whether changes need verification.
4. **Adjust roster sparingly**: Only `add` a worker when work has nobody on it. Only `kill` a worker when replacing one that is stuck/looping or permanently retiring a finished worktree after landing its changes.
5. **Wrap up**: When the goal is complete, post a bare `[done] <summary>` (no `@mention`) to the board, leave finished workers `waiting`, and present a concise summary to the user.

## Shape it

- **Independent verification**: Separate authoring from verification. Spawn a read-only `verifier` (`workspace: "inherit"`) to test and check authors' work; verifiers report findings and authors fix them.
- **Model choice**: Leave `model` unset on `add` so workers inherit your own model unless the user asks for another model or quota/capacity runs out. When switching a worker's model, hot-swap with `swarm{action: "model"}` rather than `kill` + `add`.
- **Workspaces**: Use `inherit` (default) for readers, verifiers, and non-overlapping edits; `share` (git worktree) for parallel authors; `branch` (local git clone) for deeper isolation. Land or merge work from `share`/`branch` workspaces before calling `kill`.
- **Forking**: Pass `fork: "coordinator"` (or another worker's name) when a worker needs that member's conversation history instead of starting fresh.
- **Worker-spawned helpers**: Workers may `add` their own helpers and `kill`/`model` only the helpers they added; killing a parent worker does not kill its helpers.
- **Channels**: On larger swarms, create topic channels with `swarm{action: "channel"}` so sub-teams coordinate without waking unrelated members on `main`.

## Addressing & waiting

- Mentions are wakeups, not CCs: `@name` wakes one worker, `@prefix` wakes a numbered group, `@all` wakes the whole swarm (reserve for shared rules or plan changes), and `@#channel` wakes subscribers of that channel.
- When merely referring to another member in prose or a list, write their name without `@` (e.g. `storage-dev`, not `@storage-dev`) so you do not trigger unintended wakeups.
- Keep peer handoffs direct: an author handing off to `@verifier` should mention only `@verifier`, not `@coordinator`.
- In interactive mode, ending a turn parks you and `@coordinator` posts wake you automatically. When calling `swarm_wait` (for non-interactive runs or mid-turn parking), always pass the highest `seq` you have read as `since` so messages posted while you were working wake you immediately.

## Overview (`plan.json`)

The `/swarm board` TUI (`Alt+S`, with `z` to zoom details) renders its Overview section from `plan.json` in the swarm state directory:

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

Rewrite `plan.json` when adding workers, moving work between threads, or changing the goal. Never put status or blockers in `plan.json` — live progress is derived from the roster and board.
