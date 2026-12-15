# membr

Chats with agents that never end. membr uses UniiChat's memory design.
Each agent can use Claude Code or Codex. One
server holds many agents. Each agent has its own memory, its own system prompt
and its own home, which gives it its own skills and MCP servers.

## Start membr

Install [Bun](https://bun.sh), then:

```sh
bun install
bun packages/server/src/main.ts      # or: membr, after you install the binary
```

`membr` opens the chat with the agent `default` in this terminal.
`membr research` opens the chat with the agent `research`. If no server runs,
membr starts one and waits until it listens. A service manager runs the
server: launchd on macOS, and a systemd user unit on Linux. So the server also
starts at login and after a crash, and schedules fire when no terminal is
open. On Linux, the user's systemd stops the server when you log out, unless
you run `loginctl enable-linger` once. Where there is no systemd user manager,
as in most containers, membr starts the server on its own in the background.
Then nothing starts it again after a crash or a reboot until the next `membr`.

The server listens on `127.0.0.1:8788`. Open `http://127.0.0.1:8788/membr/` in
your browser to see the agents, and `http://127.0.0.1:8788/membr/research/` to
chat with one. The header of the chat has a list to change to another agent.
The page follows your OS light or dark setting. The server builds the Preact
assets on the first page request. `bun run build:web` also builds them in
`packages/web/dist`. To change the address, set `port`, `host` or `tailscale`
in `config.json` (see [Configure the server](#configure-the-server)).

Local connections need no token. For access from another device, set `host` to
the server's Tailscale or network address. Open the sign-in link that
`membr server status` prints. It sets an HttpOnly cookie for all agents and
removes the token from the address bar.

With `"tailscale": true`, the server is also on your tailnet, at
`https://<machine>.ts.net/membr/<name>/`. membr runs
`tailscale serve --https=443 --set-path=/membr` to forward that path to
`127.0.0.1`. `membr server status` shows the address of each agent. Tailnet
requests through it need no sign-in. The `tailscale serve` setting stays after
membr stops, and the next run uses it again. Turn it off with
`tailscale serve --https=443 --set-path=/membr off`.

These are the commands:

- `membr [AGENT]` opens the chat with an agent, `default` when you give no
  name, and starts the server first if it does not run.
- `membr URL [--token TOKEN]` connects to another server and starts nothing.
  The URL is the server's `ws://` or `http://` address, or the sign-in link
  that `membr server status` prints on that machine. A URL with
  `/membr/NAME` opens that agent; any other URL opens `default`.
- `membr agent list` shows each agent, whether it works on a turn now, its
  home and the first line of its prompt.
- `membr agent new NAME` adds the agent to `config.json`, opens the file in
  `$VISUAL` or `$EDITOR` so that you write its prompt, and reloads the server.
- `membr server start` starts the server with no chat.
- `membr server reload` reads `config.json` again. It prints the result. If
  the file has an error, it prints the error and exits with status 1.
- `membr server status` shows the PID, the address, the tailnet address, the
  sign-in link, the address of each agent, the launchd agent or systemd unit and the path of
  the log.
- `membr server stop` stops the server and removes the launchd agent or systemd unit. Then
  nothing starts the server until the next `membr`, also not a login. It also
  stops a server that `make run` started.
- `membr export FILE` saves `config.json` and every agent's store to a
  `.tar.gz`, from a running server or not, and never over a file that exists.
  It leaves out the token, the lock, `serve.log`, the machine ids and
  `epochs.json`, so a copy never writes as the original does.
- `membr import FILE` restores that archive into the base directory. The
  directory must be new or empty and no server may hold it. The new computer
  makes its own token at the first start, so the sign-in link changes. If an
  agent's `home` is not a directory here, the import works and prints the
  error: fix `config.json` before the server starts.
- `membr server run` runs the server in the foreground. launchd, systemd and
  `make run` use this command. It takes no options.

In the terminal chat, Enter sends a message. Shift+Enter, Ctrl+J, or a `\` at
the end of the line adds a new line. Ctrl+G opens the text in `$VISUAL`, or
`$EDITOR`, or `vim`. When you save and quit, the text comes back to the
composer. Type `/` to see the commands and skills, and use Tab to complete one.
A skill can be anywhere in the message. A command works only at the start.
Up on the first line shows the message you sent before. Down on the last line
goes forward, and then gives back the text you typed. Ctrl or Option with Left
or Right moves one word. Cmd with Left or Right goes to the start or the end of
the line. Ctrl or Option with Backspace erases one word, and Cmd+Backspace
erases to the start of the line. The mouse wheel, Page Up and Page Down scroll the chat. While you
are scrolled up, new messages come in below and the lines on the screen stay. A
"Jump to bottom" line shows at the bottom of the chat, with "(new messages)"
when new messages are below the screen. Click it, or press Ctrl+X and then g,
to go back to the bottom. Drag over the chat to select text. When you release
the button, membr copies the text as it was written, with no line breaks where
the screen wrapped a line and no indent, and the status line shows how many
characters it copied. To use the selection of the terminal instead, hold Option
(iTerm2, Terminal) or Shift (Ghostty, kitty, WezTerm). Press o,
a or d to answer an approval. Esc stops the turn, and Ctrl+C quits. The memory
tree, the subagent logs, imports and images are only in the web view.

membr keeps its data in `~/.local/share/membr`, the base directory, or in the
directory that `MEMBR_DIR` names. The base directory holds `config.json`, the
token, the lock, `serve.log`, and one directory for each agent under
`agents/`. One server at a time can use a base directory. A second server on
the same directory exits with status 1 and names the process that holds the
lock. `membr` uses a server that runs already, also one that `make run`
started.

Before membr held many agents, it kept its data in `~/.membr`. The first
server that starts in the default base directory moves that data one time:
the chat becomes the agent `default`, and `config.json` changes to the new
form (see [Configure the server](#configure-the-server)). If the base
directory has a `config.json` already, for example one that a dotfiles tool
wrote, membr keeps it and does not use the old one. If an old server
still runs on `~/.membr`, the new server stops with a message. Run
`membr server stop` with the old build, then `membr`.

Each base directory has its own launchd agent or systemd unit:
`dev.membr.serve` for `~/.local/share/membr`, and `dev.membr.serve.` with 8
hexadecimal characters for another directory. On macOS the agent's plist is in
`~/Library/LaunchAgents`. On Linux the unit, `dev.membr.serve.service`, is in
`~/.config/systemd/user`, and membr enables it. It keeps your `PATH`,
`MEMBR_DIR` and `MEMBR_CLAUDE_CLI` from the shell that runs `membr`, because
launchd and systemd start with a short `PATH` and the server needs `claude`
(and `tailscale`) on it. When no server runs, `membr` writes the plist or the
unit again if it changed, for example after you move the repository or use a shell
with another `PATH`. membr never stops a server that runs to do this. To use a
new build, run `membr server stop`, then `membr`.

The server writes its output to `serve.log` in the base directory. If the
server does not start within 15 seconds, `membr` prints the end of that log.
launchd or systemd starts the server again after an exit that is not a clean exit, and
waits 10 seconds between starts. That includes a crash and a start that fails,
for example when Tailscale is not up yet after login.

`make run` installs the packages when they changed and runs
`membr server run` in the terminal. It cannot run beside a launchd or systemd server on
the same base directory, because the lock stops the second server. Run
`membr server stop` first, or set another `MEMBR_DIR`.

## Run commands when the chat changes

A terminal chat can run your shell commands, hooks, when the chat starts to
work, waits for you, ends a turn, and when the terminal opens or closes. Use
hooks to show the status of the chat in tmux, or to send a notification. Put
them in `~/.config/membr/hooks.json`, or in `membr/hooks.json` in
`XDG_CONFIG_HOME` when you set it. Each key is an event, and each value is a
command:

```json
{
  "open": "my-status-script",
  "working": "my-status-script",
  "blocked": "my-status-script",
  "done": "my-status-script",
  "failed": "my-status-script",
  "close": "my-status-script"
}
```

- `open` runs when the terminal chat starts, and `close` when it ends.
- `working` runs when a turn starts. `blocked` runs when the agent waits for
  your approval. `done` runs when a turn ends, and `failed` when a turn fails.
  A hook runs only when the status changes.

membr runs each command with `sh -c` in the environment of the terminal chat,
so `TMUX_PANE` and your other variables are there. It adds `MEMBR_EVENT`, the
event, and `MEMBR_AGENT`, the agent's name, so one script can serve all
events. The hooks run one at a time, in the order of the events. membr ignores
their output and their exit status, and stops a hook after 10 seconds. Each
terminal chat runs its own hooks, so two open terminals run each hook two
times. The web client runs no hooks. An error in `hooks.json` stops `membr`
before it opens the chat, and membr prints the error.

## Show the chat in Muxify

In tmux, a terminal chat marks its Pane for Muxify with no hook and no
config. It names the Agent `membr`, gives the agent's name as the
conversation, writes the status of the chat, and tells Muxify's Reopen to run
`membr AGENT`. It also names its Chat Adapter, `membr adapter`, by the full
paths of bun and of membr, so Muxify can start it from a shell with a short
`PATH`. It removes the marks when it closes. Muxify's Chat View then reads the
chat from the running server, so start the server with `membr server start`
first.

## Configure the server

The server reads `config.json` in the base directory. All keys are optional:

```json
{
  "port": 8788,
  "host": "127.0.0.1",
  "tailscale": true,
  "prompt": [
    "You are Unii, an AI agent that works for one user.",
    "Use British spelling."
  ],
  "agents": {
    "default": {
      "home": "~/Documents/vault"
    },
    "research": {
      "chat": { "engine": "codex", "model": "gpt-6.2-astra" },
      "compression": { "engine": "claude", "model": "haiku" },
      "prompt": [
        "You research papers for me.",
        "Write a one-page summary of each paper."
      ],
      "approvalTimeout": "30m"
    }
  }
}
```

- `port` is the port that the server listens on. The default is `8788`.
- `host` is the address that the server listens on. The default is
  `127.0.0.1`.
- `tailscale` puts the server on your tailnet when it is `true`. The default is
  `false`. It needs `host` to be `127.0.0.1`.
- `prompt` is the system prompt that every agent gets: who the agents are and
  how they work. Write a string, or a list of strings that membr joins with
  new lines. The default says that the agent is Unii, which does the user's
  tasks itself and follows the user's instructions. An empty string gives no
  such prompt. membr adds its own prompt after it, which teaches the agent to
  read its memory and keep its notebook. That part is in membr's code, because
  it changes with the tools that it explains.
- `agents` has one entry for each agent. The key is the agent's name: a letter,
  then letters, digits, `-` or `_`, 64 characters at most. `server`, `agent`
  and `help` are membr commands, so they cannot be names. The agent `default`
  exists also when it has no entry.

In the web or terminal chat, type `/approvals` to see the agent's chat approval mode.
Both Engines default to `auto`. The Engine reviews tool requests and can allow or deny them.
Use `/approvals manual` to route approval requests to membr, or `/approvals auto`
to restore automatic review. membr saves the choice for this agent. New epochs and
new subagents use it. A running turn keeps its mode until it finishes.
Compression always runs unattended with tools disabled.

The keys of an agent:

- `chat` selects the Engine and model for chat turns. Subagents, goal checks and schedule time parsing use the current chat model. The default is `{ "engine": "claude", "model": "sonnet" }`. Use `/model default` to return to the configured chat model.
- `compression` selects the Engine and model that write the tree. Its default is `{ "engine": "claude", "model": "haiku" }`, even when chat uses Codex.
- `prompt` is the agent's system prompt, for example its task. Write a string,
  or a list of strings that membr joins with new lines. membr adds it after the
  top-level `prompt` and its own prompt.
- `home` is the directory that the agent works in. Claude Code loads the
  harness from it: `CLAUDE.md`, the `.claude/` settings, skills, plugins and
  `.mcp.json`. A relative path starts at the base directory. If you do not set
  `home`, it is `agents/<name>/home/` in the base directory, so you can give a
  new agent its own skills and MCP servers there. If `home` is not a
  directory, the server does not start.
- `approvalTimeout` is how long a scheduled run waits for an approval. After
  that time, membr denies the tool call and writes a note in the chat. Write a
  number and a unit: `90s`, `10m` or `2h`. The default is `10m`, and the
  maximum is `24h`. An approval in a turn that you started waits until you
  answer it.

Set both `engine` and `model` in each pair you supply. An optional `effort` sets the chat default or the effort for each compression call. A saved chat selection takes precedence over the chat default. For Claude, use a model ID or an alias such as `sonnet`. For Codex, use a model ID or `default` for the Codex default.

Existing configurations can still use `engine` and `compressionEngine`. To migrate, replace them with `chat` and `compression` in the same edit. With the old keys, an omitted `compressionEngine` used the chat Engine. To keep that behavior for a Codex agent, set both pairs to `{ "engine": "codex", "model": "default" }`.

Environment variables can select the models in place of `config.json`, for
example to use other models on one computer:

- `MEMBR_CHAT` and `MEMBR_COMPRESSION` set `chat` and `compression` for all
  agents.
- `MEMBR_AGENT_<NAME>_CHAT` and `MEMBR_AGENT_<NAME>_COMPRESSION` set them for
  one agent. `<NAME>` is the agent's name in capitals, with `_` for each `-`:
  `MEMBR_AGENT_DEEP_RESEARCH_CHAT` is for the agent `deep-research`.

Write the value as `engine:model` or `engine:model:effort`, for example
`MEMBR_CHAT=codex:gpt-6.2-astra:high`. The agent's own variable has priority,
then the variable for all agents, then `config.json`. An empty variable has no
effect. If two agents get the same variable name, as `a-b` and `a_b` do,
membr does not start while one of their own variables is set.

The server reads these variables only when it starts. `membr` gives them to a
server that it starts, also through launchd or systemd. A server that runs already keeps
its models, and a reload does not change them. To use new values, run
`membr server stop`, then `membr`.

The agent's own files, its store, are in `agents/<name>/` in the base
directory, outside its home. No key moves them. Two agents can have the same
home.

To read `config.json` again while the server runs, run `membr server reload`,
or type `/reload` in any chat. `SIGHUP` to the server also reads it again. Then
all clients show an error in the file.

A new `port`, `host` or `tailscale` applies at once. The server moves to the
new address, and a turn that runs continues. Open clients lose the connection,
so open the chat again at the new address. If the server cannot listen on the
new address, it keeps the old config and `membr server reload` shows why. A new
agent entry starts the agent at once. A removed entry stops the agent and
closes its clients; its files stay in `agents/<name>/`. A new `approvalTimeout`
applies at once. A new `compression` pair applies to the next compression. A new `chat` pair, `home` or `prompt` of an agent applies in a new epoch of that
agent only. A new top-level `prompt` applies in a new epoch of every agent. If a turn runs, the new epoch starts when the turn ends. The server
writes a note in the agent's chat that tells the agent what changed. The first
turn in the new epoch reads the full view without the prompt cache, so it costs
more. If the file has an error, the server keeps the old config.
`membr server reload` and `/reload` show the error.

Large tool output stays in the epoch until the next summary batch. When a turn
ends with the epoch at 220k tokens or more, the next turn starts in a new
epoch. Past that size each request costs more and the model reads its context
less well. For a model with a window under 275,000 tokens, the limit is 80% of
the window, so the next turn still fits. If a turn makes the epoch too large for the model,
the turn fails with "Prompt is too long". membr then starts a new epoch and
writes a note in the chat. Send the message again. membr does not send it
again for you, because the turn's tool calls would run a second time.

## Schedule runs

A schedule starts a run at a set time, one time or again and again, when
nobody is at the screen. Type `/schedule` and the time and the task in plain
words:

```
/schedule every weekday 8:30 read the inbox notes and write a summary
```

membr finds the time words and saves the schedule at once. It then shows the
cron and the time zone of your client and the next three fire times. If membr
read the time incorrectly, delete the schedule with `/unschedule`. The task is
your own words without the time words. A fire sends it as your message, word
for word.

- The web client has a Schedules page next to Chat and Memory. It can add,
  pause, resume and delete schedules. You can also set two options on it
  before you add a schedule. "Run as" is a subagent (the default) or a turn in
  the main chat. "If missed" is "once" (the default) or "skip".
- `/schedules` lists the schedules. `/pause`, `/resume`, `/unschedule` and
  `/accept` take an id or a number from that list. `/accept` is only for a
  schedule that an earlier version of membr left as proposed.
- A subagent run sends its report to the chat. A turn waits until the current
  turn ends. Fires of one schedule that come while the chat is busy become one
  run.
- If the server did not run at a fire time, or the computer was asleep, "once" runs
  the newest missed fire one time, and a note says that it is late. "skip"
  writes a note and does not run it.
- The agent can add a schedule with its `schedule` tool. It is active at once,
  and its fires come as membr's messages, not as yours. A note in the chat
  tells you about it.
  The agent can cancel only its own schedules.
- Fires happen only while the server runs. launchd or systemd keeps it running
  (see [Start membr](#start-membr)).

### Watches

A watch is a schedule that waits for a command, not for a time. Ask the agent
to tell you when something happens, such as "tell me when CI on PR 412 is
green". The agent adds a watch with a shell command, and membr starts the command in
the agent's home at once:

- `on: "exit"` fires one time, when the command exits, with its last output
  and, after a failure, its last errors. Then the watch is done.
- `on: "lines"` fires for each batch of lines that the command prints to
  stdout, at most one time in `quiet` seconds (60 by default). membr pauses a
  watch that fires more than 10 times in an hour.
- A fire joins the agent's turn when one runs, or starts a turn.
- The command keeps running when a new epoch starts. When the server restarts,
  "once" starts the command again and "skip" pauses the watch. membr does not
  see what the command printed while the server was down.
- Pause and delete stop the command. The card shows "running now" while it
  runs.

Claude Code's own Monitor tool and background Bash commands are off in membr:
they belong to one epoch, and they start replies outside membr's turns.

## The notebook

Each agent has a notebook: a small markdown text of at most 8192 bytes that
holds what is true now, such as your preferences, standing decisions and where
things are. The agent keeps it current with its `notebook_edit` tool, and its
first message in each epoch starts with it. The chat history stays the record
of what happened.

- The web client has a Notebook page next to Chat, Memory and Schedules. It
  shows the text as markdown. Edit opens a text box with a byte counter, and
  Save is off over 8192 bytes. If the agent changes the notebook while you edit,
  the page shows its newer text next to your draft.
- Download on that page gives the text as a `.md` file, the same as
  `GET /membr/<name>/notebook.md`. The memory export of an agent
  (`GET /membr/<name>/export`) includes the notebook.
- Your edit reaches the agent with your next message, as a short diff. A
  subagent reads the notebook but cannot change it.

## Install the standalone binary

Install Bun and run `bun install`, then build the binary:

```sh
bun run build
```

The build writes one executable to `dist/membr`. Copy that file to a directory
on your `PATH`, then run `membr`. The binary contains the web view and
needs no other project files. It stores data in `~/.local/share/membr`, or in the directory
that `MEMBR_DIR` names.

Install and sign in to each CLI you select on the host. The server finds
`claude` and `codex` on its `PATH`. To use a specific executable, set
`MEMBR_CLAUDE_CLI` or `MEMBR_CODEX_CLI`. The Codex adapter uses the
app-server protocol from Codex CLI 0.170.0. When Codex sends a command, file or permission request to the user,
membr shows an approval card. The clients do not support interactive MCP forms, URL prompts
or Codex questionnaires.

## Run the tests

```sh
bun test
```

Run this from the repository root. It runs the tests of all packages,
including the check that the client core imports no DOM and no terminal code.

To run the browser checks, install Chromium once after `bun install`:

```sh
bunx playwright install chromium
```

Then run the browser checks with one command from the repository root:

```sh
bun run test:web
```

The checks start the real server with a fake Engine in a temporary data
directory. They check a live turn in two tabs, approval answers across tabs,
folder imports with estimates, pause and resume,
and light and dark layouts at desktop width and 390 px. They make no model calls.

The Engine contract tests run Claude Code on your plan, so `bun test` skips
them. To run them, set `MEMBR_REAL_SDK=1`:

```sh
MEMBR_REAL_SDK=1 bun test packages/server/engine.contract.test.ts
```

They write their measurements to `docs/p0-results.json`. The P0 report,
`docs/p0-report.md`, gives the result of each check.

The Codex helper contract test uses the installed CLI and a local test server. The live tests use your Codex login.

```sh
MEMBR_TEST_CODEX_CLI=1 bun test packages/server/codex-helper.contract.test.ts
MEMBR_REAL_CODEX=1 bun test packages/server/codex.real.test.ts
```

## Packages

- `packages/protocol` holds the typed traffic between clients and the server.
- `packages/core` is the client core. It turns protocol events into a view
  model, with no DOM and no terminal code.
- `packages/web` is the web renderer. It draws the client core's view model.
- `packages/server` is the `membr` entry point and the server. Its Engine,
  `src/engine.ts`, is the only code that imports the Agent SDK.

## WebSocket protocol

Connect to `/membr/<name>/ws` for an agent. `/ws` is the agent `default`.
`membr server status` prints a sign-in link with the bearer token.
Supply that token in `Authorization: Bearer TOKEN`, the `token` query parameter,
the `token` cookie, or the hello message. If you supply more than one token,
all must match. The token stays in the base directory with mode `0600`.

Send hello first:

```json
{"type":"hello","version":"3.1","kind":"term","device":null,"token":"TOKEN"}
```

The server sends one `history` event with the latest page of the chat's
entries and the log index `from` where it starts, then sends `ready`. Entries
under a summary line are not in it. Ask for older ones with
`{"type":"read","id":"page-1","read":"page","before":FROM}`, and the `read`
reply carries the next older entries and their `from`. A different major
version gets `refused` with a reason. Both `web` and `term` use the same protocol.
A token supplied by the connection allows `"token":null` in hello. A local
connection to a loopback address also permits `"token":null`. Browser requests
must use the same origin as the page.

Send a message with an act id that remains the same across retries:

```json
{"type":"act","id":"message-1","act":"say","text":"Hello"}
```

Every connected client gets the same `entry`. The sender gets an `answer` with
its act id and the entry index. The server writes the entry and answer together
before it sends either event. A repeat act returns the first answer, including
after a restart. It never writes a second message for that id.

To read `config.json` again, send a `reload` act:

```json
{"type":"act","id":"reload-1","act":"reload"}
```

If the file has an error, the answer has `"ok":false` and the reason.

Before `ready`, the server sends a `skills` event. It lists the skills of the
server's harness, each with `name`, `description` and `argumentHint`:

```json
{"type":"skills","skills":[{"name":"review","description":"Review a change","argumentHint":"<file>"}]}
```

The server sends the event again when the list changes. Each event replaces the
earlier list. To run a skill, send a `say` act whose text starts with `/name`.
A skill named elsewhere in the text runs too, through the Skill tool.
The server sends that text to the agent as it is, with no notes added.

Before `ready`, the server also sends an `agents` event with every agent of the
server, and sends it again to all clients when an agent starts or ends a turn:

```json
{"type":"agents","agents":[{"name":"default","busy":false,"about":""},{"name":"research","busy":true,"about":"You research papers for me."}]}
```

`about` is the first line of the agent's prompt. `GET /membr/agents.json` gives
the same list.

Before `ready`, the server also sends a `schedules` event, and it sends the
event again after each change and each fire. Each event replaces the earlier
list. A schedule has `id`, `text`, `when` (`{"kind":"once","at":ISO}` or
`{"kind":"cron","expr":"30 8 * * 1-5","zone":"Europe/London"}` or
`{"kind":"watch","command":"gh pr checks 412 --watch","on":"exit","quiet":60}`),
`run`, `missed`, `author`, `phase`, `since`, `next` (up to three ISO times),
`last` and `running` (a watch whose command runs now). To turn plain words into a `when`, send a `when` read with the
client's time zone:

```json
{"type":"read","id":"when-1","read":"when","text":"every weekday 8:30 read the notes","zone":"Europe/London"}
```

The answer is a `when` event with the same id, the `when`, the task `text`
without the time words, and `next`. A text that membr cannot read gets an
`error` event with that id. Four acts change schedules:

```json
{"type":"act","id":"s-1","act":"schedule","schedule":{"text":"read the notes","when":{"kind":"cron","expr":"30 8 * * 1-5","zone":"Europe/London"},"run":"subagent","missed":"once"}}
{"type":"act","id":"s-2","act":"accept","schedule":"k3x9q2"}
{"type":"act","id":"s-3","act":"pause","schedule":"k3x9q2","paused":true}
{"type":"act","id":"s-4","act":"unschedule","schedule":"k3x9q2"}
```

Each agent also has a notebook. The server sends a `notebook` event before
`ready` and after each revision:
`{"type":"notebook","notebook":{"revision":2,"text":"- Editor: helix","by":"user","date":ISO}}`.
`by` is `"agent"` or `"user"`, and revision 0 is the empty notebook. One act
saves your text, and `base` is the revision you edited. The server refuses a
`base` that is not the current revision, and text over 8192 bytes:

```json
{"type":"act","id":"n-1","act":"notebook","text":"- Editor: helix","base":1}
```

Reads use their own request ids:

```json
{"type":"read","id":"tree-1","read":"roots"}
{"type":"read","id":"message-1","read":"zoom","part":{"l":0,"i":0}}
```

A `read` event returns the request id, `parts` and `entries`. Level zero names
one message. Higher levels name a block of `2 ** l` messages at `i * 2 ** l`.
`packages/protocol/src/index.ts` defines all message types and their boundary
parsers. The reusable S1 test client is
`packages/server/test/client.ts`.
