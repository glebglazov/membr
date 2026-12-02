import { expect, test } from "bun:test";
import { STOP_NOTE, type Entry } from "@membr/protocol";
import { activityOf, approvalItem, closedBy, convert, LAUNCHED, type FeedEntry, type Item } from "./src/feed.ts";

let clock = 0;
function entry(i: number, kind: Entry["kind"], text: string): Entry {
  return { i, kind, text, date: new Date(Date.UTC(2026, 11, 2, 9, 0, clock++)).toISOString(), from: { machine: "m", seq: i } };
}
const call = (i: number, id: string, name: string, input: unknown) => entry(i, "tool", JSON.stringify({ id, name, input }));
const echo = (i: number, id: string, text: string) => entry(i, "echo", JSON.stringify({ id, text, error: false }));
const entries = (items: Item[]): FeedEntry[] => items.flatMap((item) => "entry" in item ? [item.entry] : []);

test("a message keeps its index and date, its role is the speaker's, and its turn is the index of the user entry that opened it plus one", () => {
  const log = [entry(0, "unii", "Before anyone spoke"), entry(1, "user", "Hello"), entry(2, "unii", "Hi"), entry(3, "ai", "From an import"), entry(4, "user", "Again"), entry(5, "unii", "Yes")];
  const { items, used, opener } = convert(log, -1);
  expect(used).toBe(6);
  expect(opener).toBe(4);
  expect(entries(items).map(({ index, role, text, turn }) => ({ index, role, text, turn }))).toEqual([
    { index: 0, role: "assistant", text: "Before anyone spoke", turn: 0 },
    { index: 1, role: "user", text: "Hello", turn: 2 },
    { index: 2, role: "assistant", text: "Hi", turn: 2 },
    { index: 3, role: "assistant", text: "From an import", turn: 2 },
    { index: 4, role: "user", text: "Again", turn: 5 },
    { index: 5, role: "assistant", text: "Yes", turn: 5 },
  ]);
  expect(entries(items)[1].at).toBe(log[1].date);
});

test("a run that starts after its user entry takes the turn from the opener it is given", () => {
  const { items } = convert([entry(21, "unii", "Still the same turn")], 17);
  expect(entries(items)[0].turn).toBe(18);
});

test("a tool call keeps the tool name without membr's prefix and its input as compact JSON, and its result keeps the call id", () => {
  const log = [call(0, "t1", "mcp__memory__zoom", { id: "5" }), echo(1, "t1", "message five"), call(2, "t2", "Bash", { command: "ls" }), echo(3, "t2", "a\nb")];
  expect(entries(convert(log, -1).items).map(({ role, tool, call, text }) => ({ role, tool, call, text }))).toEqual([
    { role: "tool_call", tool: "zoom", call: "t1", text: '{"id":"5"}' },
    { role: "tool_result", tool: undefined, call: "t1", text: "message five" },
    { role: "tool_call", tool: "Bash", call: "t2", text: '{"command":"ls"}' },
    { role: "tool_result", tool: undefined, call: "t2", text: "a\nb" },
  ]);
});

test("a call from an imported chat has no call id, and a plain echo has none either", () => {
  const log = [entry(0, "tool", 'Read {"file_path":"a.ts"}'), entry(1, "echo", "contents")];
  const [first, second] = entries(convert(log, -1).items);
  expect(first).toMatchObject({ role: "tool_call", tool: "Read", text: '{"file_path":"a.ts"}' });
  expect(first.call).toBeUndefined();
  expect(second).toMatchObject({ role: "tool_result", text: "contents" });
  expect(second.call).toBeUndefined();
});

const SPAWNED = "Started store-reader, store-reader-2. Each one's report will reach you as a message when it finishes.";
const spawn = (i: number) => call(i, "s1", "mcp__memory__spawn", { tasks: [{ name: "store-reader", task: "Read" }, { name: "store-reader", task: "Read again" }] });

test("a spawn call links the threads that its result names, and the result says that the agents were launched", () => {
  const log = [spawn(0), call(1, "t1", "Bash", {}), echo(2, "s1", SPAWNED), echo(3, "t1", "ok")];
  const [started, , result] = entries(convert(log, -1).items);
  expect(started.threads).toEqual([{ id: "store-reader", kind: "membr", title: "store-reader" }, { id: "store-reader-2", kind: "membr", title: "store-reader-2" }]);
  expect(result.text).toBe(LAUNCHED + SPAWNED);
  expect(entries(convert(log, -1).items)[3].text).toBe("ok");
});

test("a spawn call at the end of the log waits for its result when held, and names its threads from its input when not", () => {
  const log = [entry(0, "user", "Go"), spawn(1)];
  const waiting = convert(log, -1, { held: true });
  expect(waiting.used).toBe(1);
  expect(entries(waiting.items).map((item) => item.index)).toEqual([0]);
  const given = convert(log, -1, { held: false });
  expect(given.used).toBe(2);
  expect(entries(given.items)[1].threads?.map((thread) => thread.id)).toEqual(["store-reader", "store-reader"]);
});

test("an unnamed task has no thread until its result names it", () => {
  const unnamed = call(0, "s2", "mcp__memory__spawn", { tasks: ["Read the store"] });
  expect(entries(convert([unnamed], -1).items)[0].threads).toBeUndefined();
  const named = convert([unnamed, echo(1, "s2", "Started reader. Each one's report will reach you as a message when it finishes.")], -1);
  expect(entries(named.items)[0].threads).toEqual([{ id: "reader", kind: "membr", title: "reader" }]);
});

test("entries after the limit only help a call before it find its result", () => {
  const log = [spawn(0), echo(1, "s1", SPAWNED), entry(2, "unii", "later")];
  const { items, used } = convert(log, -1, { limit: 1, held: true });
  expect(used).toBe(1);
  expect(entries(items)).toHaveLength(1);
  expect(entries(items)[0].threads).toHaveLength(2);
});

test("the stop note is an interrupted user entry after an aborted marker, and it opens no turn", () => {
  const log = [entry(0, "user", "Work"), entry(1, "note", STOP_NOTE), entry(2, "unii", "Stopped")];
  const { items, opener } = convert(log, -1);
  expect(items[1]).toEqual({ marker: { before: 1, kind: "aborted" } });
  expect(entries(items).map(({ index, role, meta, turn }) => ({ index, role, meta, turn }))).toEqual([
    { index: 0, role: "user", meta: undefined, turn: 1 },
    { index: 1, role: "user", meta: "interrupt", turn: 1 },
    { index: 2, role: "assistant", meta: undefined, turn: 1 },
  ]);
  expect(opener).toBe(0);
});

test("a subagent report is a notice that names its subagent, with the report as its text", () => {
  const report = (body: string) => entry(3, "work", `[store-reader] report\n${body}\nFull chat: zoom("store-reader")`);
  const done = entries(convert([report("Found it.")], -1).items)[0];
  expect(done).toMatchObject({ role: "notice", text: "Found it.", notice: { status: "completed", summary: 'Subagent "store-reader" finished', task_id: "store-reader" } });
  expect(entries(convert([report("failed: no token")], -1).items)[0].notice).toMatchObject({ status: "failed", task_id: "store-reader" });
  expect(entries(convert([report("Stopped: the server restarted.")], -1).items)[0].notice?.status).toBe("stopped");
});

test("a note is a notice whose summary is its first line, with the text only when there is more", () => {
  const [short, long] = entries(convert([entry(0, "note", "Config reloaded: model."), entry(1, "note", "Line one\nLine two")], -1).items);
  expect(short).toMatchObject({ role: "notice", text: "", notice: { summary: "Config reloaded: model." } });
  expect(long).toMatchObject({ role: "notice", text: "Line one\nLine two", notice: { summary: "Line one" } });
});

test("an approval's title is the first line of what the tool is asked to do, and its body holds the rest", () => {
  const item = approvalItem({ id: "a1", tool: "Bash", input: { command: "git push\norigin main", description: "Push the branch" } });
  expect(item).toMatchObject({ approval: { id: "a1", kind: "tool", title: "Allow Bash: git push?", body: "Push the branch\n\ngit push\norigin main", call: null, thread: null, terminal: "live", questions: [] } });
  if (!("approval" in item)) throw new Error("Expected an approval");
  expect(item.approval.options.map(({ id, label, style }) => ({ id, label, style }))).toEqual([
    { id: "once", label: "Allow once", style: "primary" },
    { id: "always", label: "Always allow", style: "normal" },
    { id: "deny", label: "Deny", style: "destructive" },
  ]);
  expect(approvalItem({ id: "a2", tool: "mcp__x__y", input: { n: 1 } })).toMatchObject({ approval: { title: 'Allow mcp__x__y: {"n":1}?', body: "" } });
});

test("an approval closes for the chat only by an answer act that the adapter sent", () => {
  const sent = new Set(["mine"]);
  expect(closedBy({ answer: "mine" }, sent)).toBe("chat");
  expect(closedBy({ answer: "theirs" }, sent)).toBe("terminal");
  expect(closedBy("timeout", sent)).toBe("timeout");
  expect(closedBy("cancel", sent)).toBe("interrupt");
});

test("a subagent's activity counts its finished calls and names the call that has no result", () => {
  const log = [entry(0, "user", "Task"), call(1, "a", "Read", { file_path: "/x/engine.ts" }), echo(2, "a", "text"), call(3, "b", "Bash", { command: "ls" })];
  expect(activityOf("reader", log)).toEqual({ thread: "reader", tools: 1, now: { tool: "Bash", summary: "ls" } });
  expect(activityOf("reader", log.slice(0, 3))).toEqual({ thread: "reader", tools: 1, now: null });
});
