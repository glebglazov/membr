# Membr serves its chats to Muxify through an Adapter process

Decided on 2026-12-02, at Gleb's request, to answer Muxify's ADR 0120 ("An Agent brings its own Chat Adapter as a process that speaks newline JSON on stdio").

Muxify starts membr's `adapter <agent>` command once for each conversation that a Pane follows, and talks to it in newline JSON on stdin and stdout. The Adapter is a client of the hub, over the same WebSocket protocol as the terminal client. It never starts the server and never reads the Store. When the hub does not run, a follow or a request fails with `unavailable`, and the message says to start the server.

The hello of the Adapter says its kind is `adapter`. The terminal client and the Adapter share one connection module, `packages/term/src/socket.ts`: the hello, the reconnect delays, and the rule that a refusal ends the retries.

## The terminal chat names its Pane

In tmux, the terminal client writes Muxify's Pane options itself: `@muxify_agent membr`, `@muxify_agent_conversation` with the agent's name, `@muxify_agent_adapter` with the full paths of bun and of membr's entry and the word `adapter` (Muxify's "An Agent names its Chat Adapter in its Pane, not in the Config"), the status, and the Resume Command `membr AGENT` with its own pid. It removes them when it closes. The conversation is the argument that `membr adapter` takes, so the Pane and the Adapter agree in one repository. A hook in the user's config did this before, and the name and the conversation could drift from the Adapter there. Hooks stay for what is the user's own, such as a status in pop or a notification.

## What the Adapter sends

- **An Entry's index is the log index.** The log has no gaps, so the index is dense. The hub's `entries` read gives the log and ignores summaries, so the Adapter sends no summary item and no Marker at an epoch change. A follow reads the log in one path for the first sync, for a live entry and for a reconnect: a live event only tells the Adapter that the count grew.
- **`turn` is the index of the last user Entry at or before the Entry, plus one, or 0 before any user Entry.** A count of turns would need a read from the start of the log for each range. This value needs only the nearest user Entry before the range.
- **A tool Entry is a `tool_call`, and its echo is the `tool_result`.** They pair by the call id. The tool name loses the `mcp__server__` prefix, as in the terminal client.
- **A spawn call links one Thread for each subagent that it started.** The Thread id is the subagent's name. The hub fixes the names, so `Store Reader!` becomes `store-reader`. The Adapter takes them from the result of the call. A spawn call at the end of the log waits up to 2 s for its result, and then uses the names in its input.
- **A spawn result starts with `Async agent launched. `.** Muxify counts a Thread as finished when the result of its call starts with any other text. Membr's own text, `Started a, b.`, would end each Thread the moment the result arrives.
- **The stop note is an `aborted` Marker before a user Entry with `meta: "interrupt"`.** Any other note, and each subagent report, is a `notice`. A report has a `status` of `completed`, `failed` or `stopped`, and the subagent's name as `task_id`.
- **A Thread follows one subagent log.** Its status is `working` while the subagent is in the hub's state, and `done` after. While the subagent works, the conversation follow sends `thread_activity`: the number of finished tool calls, and the tool of the last call that has no result.
- **Every approval is a `tool` approval with no Thread.** Membr has no question or plan approvals, and an approval of a subagent looks like one of the main chat. The options are `once`, `always` and `deny`. `always` asks the user to confirm. `approval_closed.by` is `chat` when this Adapter sent the answer, `terminal` for any other answer, `timeout` for the time limit and `interrupt` for a cancel. The Adapter also uses `interrupt` for an approval that closed while it was disconnected, because nobody can tell how.
- **`say` goes through the same `act` as the terminal input box.** `/goal …` sets the goal and sends the message, and the reply holds the index of the user Entry. A command that has only a local effect, such as `/help`, sends nothing and fails with `invalid`.

## Considered Options

- **Read the Store files from the Adapter.** Rejected: only membr reads and writes a Store, and the files do not hold the open approvals, the running subagents or the live entries.
- **Build the feed from the live events and keep a copy of the log.** Rejected: a second path for each of the first sync, the live event and the reconnect, and a copy that can drift from the log. The read path gives the same result each time.
- **Count turns from the start of the log.** Rejected: see `turn` above.
- **Send a summary item for a summarized part of the log.** Rejected by Muxify's ADR 0120: the Entry index is dense.
- **Start the hub from the Adapter, as `membr` does for the terminal.** Rejected: Muxify starts an Adapter for any Pane that follows, including a chat that nobody opened. The user starts the server with `membr server start`.

## Consequences

- `adapter` is a reserved agent name, because `membr adapter AGENT` is a command. A config.json with an agent of that name no longer loads.
- The hello has a third kind, `adapter`. A hub from before this change refuses the hello, so the Adapter and the hub come from one release.
- `STOP_NOTE`, the text of the note that a stop writes, is now in the protocol package, because the Adapter reads it.
- The Adapter does not show an image.
- Every terminal chat in tmux writes the Muxify options, also when Muxify does not run. tmux keeps them on the Pane and nothing else reads them.
- The 2 s hold for a spawn result and the 30 s limit on a reply from the hub are the Adapter's own choices. The hub does not know them.
