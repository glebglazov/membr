import { reportBrief, spawned, toolCall, toolEcho } from "@membr/core";
import { STOP_NOTE, type AskClosedBy, type Entry, type State } from "@membr/protocol";

// What Muxify's Chat Adapter protocol calls this agent, in `hello` and as the kind of each thread.
export const AGENT = "membr";

// Muxify counts a thread as running while the result of the call that started it says this, or has not come. Membr's
// spawn result says "Started a, b." and would read as finished the moment it arrives.
export const LAUNCHED = "Async agent launched. ";
const SPAWN_RESULT = /^Started (.+?)\. /;

type Role = "user" | "assistant" | "tool_call" | "tool_result" | "notice";
type ThreadRef = { id: string; kind: string; title: string };
type Notice = { status?: "completed" | "failed" | "stopped"; summary: string; task_id?: string };
export type FeedEntry = {
  index: number; at: string; role: Role; text: string; turn: number;
  tool?: string; call?: string; threads?: ThreadRef[]; meta?: "interrupt"; notice?: Notice;
};
type Marker = { before: number; kind: "aborted" };
export type FeedStatus = NonNullable<State["status"]>;
type Head = { id: string; count: number; status: FeedStatus | null; approvals: string[] };
type Option = { id: string; label: string; style: "primary" | "normal" | "destructive"; takes_text: boolean; confirm: boolean; to_terminal: boolean; effects?: string[] };
type Approval = {
  id: string; kind: "tool"; title: string; body: string; call: null; thread: null; terminal: "live"; options: Option[]; questions: [];
};
export type ClosedBy = "chat" | "terminal" | "timeout" | "interrupt";
export type Activity = { thread: string; tools: number; now: { tool: string; summary: string } | null };
export type Item =
  | { head: Head }
  | { entry: FeedEntry }
  | { marker: Marker }
  | { approval: Approval }
  | { approval_closed: { id: string; by: ClosedBy } }
  | { thread_activity: Activity };

export type Conversion = { items: Item[]; used: number; opener: number };

function firstLine(text: string): string { return text.split("\n", 1)[0]; }

function noticeOf(entry: Entry): { text: string; notice: Notice } {
  const report = entry.kind === "work" ? reportBrief(entry) : null;
  if (report?.kind === "report") {
    const status = report.text.startsWith("failed:") ? "failed" : report.text.startsWith("Stopped:") ? "stopped" : "completed";
    const verb = { completed: "finished", failed: "failed", stopped: "stopped" }[status];
    return { text: report.text, notice: { status, summary: `Subagent "${report.subagent}" ${verb}`, task_id: report.subagent } };
  }
  const line = firstLine(entry.text);
  return { text: line === entry.text ? "" : entry.text, notice: { summary: line } };
}

// The threads that a spawn call started, from its result when `entries` holds it, else from the names in its input.
// An unnamed task has no name until the result gives one, so the input alone leaves it out.
function threadsOf(entries: readonly Entry[], at: number, held: boolean): ThreadRef[] | "wait" {
  const { id, call } = toolCall(entries[at]);
  const echo = id === null ? undefined : entries.slice(at + 1).find((entry) => entry.kind === "echo" && toolEcho(entry).id === id);
  if (!echo && held) return "wait";
  if (echo) call.result = { i: echo.i, text: toolEcho(echo).text, error: false };
  return spawned(call).filter((task) => task.name).map((task) => ({ id: task.name, kind: AGENT, title: task.name }));
}

// Turns the first `limit` entries of a run of the log into feed items, in order. `opener` is the index of the last user
// entry before the run, or -1: an entry's turn is the index of its opener plus one, so it needs no count from the
// start of the log. With `held`, a spawn call whose result is not in the run yet ends the conversion before it, since a
// sent entry cannot change. The entries after `limit` only help a call there find its result.
export function convert(entries: readonly Entry[], opener: number, options: { limit?: number; held?: boolean } = {}): Conversion {
  const items: Item[] = [];
  const limit = options.limit ?? entries.length;
  let used = 0;
  for (; used < limit; used++) {
    const entry = entries[used];
    if (entry.kind === "user") opener = entry.i;
    const base = { index: entry.i, at: entry.date, turn: opener + 1 };
    switch (entry.kind) {
      case "user": items.push({ entry: { ...base, role: "user", text: entry.text } }); break;
      case "unii": case "ai": items.push({ entry: { ...base, role: "assistant", text: entry.text } }); break;
      case "tool": {
        const { id, call } = toolCall(entry);
        const threads = call.tool === "spawn" ? threadsOf(entries, used, options.held ?? false) : [];
        if (threads === "wait") return { items, used, opener };
        items.push({ entry: { ...base, role: "tool_call", tool: call.tool, text: JSON.stringify(call.input ?? {}), ...id === null ? {} : { call: id }, ...threads.length ? { threads } : {} } });
        break;
      }
      case "echo": {
        const { id, text } = toolEcho(entry);
        items.push({ entry: { ...base, role: "tool_result", text: SPAWN_RESULT.test(text) ? LAUNCHED + text : text, ...id === null ? {} : { call: id } } });
        break;
      }
      case "note": case "work":
        if (entry.text === STOP_NOTE) items.push({ marker: { before: entry.i, kind: "aborted" } }, { entry: { ...base, role: "user", text: entry.text, meta: "interrupt" } });
        else items.push({ entry: { ...base, role: "notice", ...noticeOf(entry) } });
        break;
    }
  }
  return { items, used, opener };
}

export function statusOf(state: State | null): FeedStatus | null { return state?.status ?? null; }

const SUMMARY_KEYS = ["command", "file_path", "path", "url", "pattern", "query", "prompt"];

// The title holds the first line of what the tool is asked to do, and the body what the title leaves out.
export function approvalItem(ask: { id: string; tool: string; input: Record<string, unknown> }): Item {
  const key = SUMMARY_KEYS.find((name) => typeof ask.input[name] === "string");
  const whole = key === undefined ? JSON.stringify(ask.input) : ask.input[key] as string;
  const line = firstLine(whole);
  const title = line.length > 80 ? line.slice(0, 80) + "…" : line;
  const description = typeof ask.input.description === "string" ? ask.input.description : "";
  const body = [description, title === whole ? "" : whole].filter(Boolean).join("\n\n");
  const option = (id: string, label: string, style: Option["style"], extra: Partial<Option> = {}): Option =>
    ({ id, label, style, takes_text: false, confirm: false, to_terminal: false, ...extra });
  return { approval: {
    id: ask.id, kind: "tool", title: `Allow ${ask.tool}: ${title}?`, body, call: null, thread: null, terminal: "live",
    options: [
      option("once", "Allow once", "primary"),
      option("always", "Always allow", "normal", { confirm: true, effects: [`Allow ${ask.tool} with exactly this input from now on, with no question`] }),
      option("deny", "Deny", "destructive"),
    ],
    questions: [],
  } };
}

// An answer act that this adapter sent closed the approval for the chat; any other answer came from another client.
export function closedBy(by: AskClosedBy, sent: ReadonlySet<string>): ClosedBy {
  if (by === "timeout") return "timeout";
  if (by === "cancel") return "interrupt";
  return sent.has(by.answer) ? "chat" : "terminal";
}

// What a running subagent does now: its finished tool calls, and the last call with no result.
export function activityOf(thread: string, entries: readonly Entry[]): Activity {
  const results = entries.filter((entry) => entry.kind === "echo").map((entry) => toolEcho(entry).id);
  const open = entries.filter((entry) => entry.kind === "tool").map(toolCall).filter(({ id }) => id !== null && !results.includes(id));
  const last = open.at(-1)?.call;
  return { thread, tools: results.length, now: last ? { tool: last.tool, summary: last.what } : null };
}
