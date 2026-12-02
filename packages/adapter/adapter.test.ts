import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { STOP_NOTE } from "@membr/protocol";
import { TestClient } from "../server/test/client.ts";
import { FakeClock } from "../server/test/clock.ts";
import { END, FakeEngine } from "../server/test/engine.ts";
import { HOLD } from "./src/follow.ts";
import { DRAIN } from "./src/run.ts";
import { lock } from "../server/src/lock.ts";
import { serve, settle, startAdapter, until } from "./test/harness.ts";

const closers: Array<() => unknown> = [];
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close(); });

function start(engine = new FakeEngine(), where: Parameters<typeof serve>[1] = {}) {
  const hub = serve(engine, where);
  closers.push(() => hub.remove(), () => hub.hub.close());
  const adapter = startAdapter({ target: hub.target });
  closers.push(() => adapter.end());
  return { hub, adapter, engine };
}

async function client(hub: ReturnType<typeof serve>) {
  const connected = await TestClient.connect(hub.target().url, { token: hub.hub.token });
  closers.push(() => connected.close());
  await connected.wait("ready");
  return connected;
}

// A chat of ten entries: three turns, one tool call and a spawn that has its result.
const chat = (log: { append(kind: any, text: string): unknown }) => {
  log.append("user", "Hello");
  log.append("unii", "Hi");
  log.append("user", "List the files");
  log.append("tool", JSON.stringify({ id: "t1", name: "Bash", input: { command: "ls" } }));
  log.append("echo", JSON.stringify({ id: "t1", text: "a.ts", error: false }));
  log.append("unii", "One file");
  log.append("user", "Thanks");
  log.append("unii", "You are welcome");
};

test("the first line is hello, before the adapter has asked the hub anything", async () => {
  const { adapter } = start();
  expect(adapter.output[0]).toEqual({ hello: { protocol: 1, agent: "membr", verbs: ["say", "answer", "threads"] } });
});

test("a follow sends a head with the count, then the last entries and no more", async () => {
  const { adapter } = start(new FakeEngine(), { seed: chat });
  adapter.request(1, { follow: { after: null, count: 3 } });
  await adapter.wait((line) => line.of === 1 && line.entry?.index === 7);
  expect(adapter.items(1)).toEqual([
    { head: { id: "default", count: 8, status: null, approvals: [] } },
    { entry: expect.objectContaining({ index: 5, role: "assistant", text: "One file", turn: 3 }) },
    { entry: expect.objectContaining({ index: 6, role: "user", text: "Thanks", turn: 7 }) },
    { entry: expect.objectContaining({ index: 7, role: "assistant", text: "You are welcome", turn: 7 }) },
  ]);
});

test("a follow with count past the start sends every entry from the first, tool calls and results included", async () => {
  const { adapter } = start(new FakeEngine(), { seed: chat });
  adapter.request(1, { follow: { after: null, count: 200 } });
  await adapter.wait((line) => line.of === 1 && line.entry?.index === 7);
  const entries = adapter.items(1).flatMap((item) => item.entry ? [item.entry] : []);
  expect(entries.map((entry) => entry.index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  expect(entries[3]).toMatchObject({ role: "tool_call", tool: "Bash", call: "t1", text: '{"command":"ls"}', turn: 3 });
  expect(entries[4]).toMatchObject({ role: "tool_result", call: "t1", text: "a.ts", turn: 3 });
});

test("a follow with after sends only the entries after it, and ignores an after that is behind by more than count", async () => {
  const { adapter } = start(new FakeEngine(), { seed: chat });
  adapter.request(1, { follow: { after: 5, count: 200 } });
  adapter.request(2, { follow: { after: 0, count: 2 } });
  await adapter.wait((line) => line.of === 2 && line.entry?.index === 7);
  await adapter.wait((line) => line.of === 1 && line.entry?.index === 7);
  expect(adapter.items(1).flatMap((item) => item.entry ? [item.entry.index] : [])).toEqual([6, 7]);
  expect(adapter.items(2).flatMap((item) => item.entry ? [item.entry.index] : [])).toEqual([6, 7]);
  expect(adapter.items(1)[0]).toEqual({ head: { id: "default", count: 8, status: null, approvals: [] } });
});

test("an entries request reads a range that lies under a summary, and stops at the last entry", async () => {
  const { hub, adapter } = start(new FakeEngine(), {
    seed(log, store) {
      for (let i = 0; i < 200; i++) log.append(i % 2 ? "unii" : "user", `message ${i}`);
      const lines = [{ l: 5, i: 0, text: "summary" }, ...Array.from({ length: 64 }, (_, k) => ({ l: 0, i: 32 + k, text: `message ${32 + k}` })), { l: 2, i: 24, text: "summary" }];
      fs.writeFileSync(path.join(store, "view.json"), JSON.stringify({ lines, pick: null, goal: null }));
    },
  });
  const viewer = await client(hub);
  expect((await viewer.wait("view")).parts.some((part) => part.l > 0)).toBe(true);
  adapter.request(1, { entries: { from: 20, to: 40 } });
  const first = (await adapter.reply(1)).reply.entries;
  expect(first.map((entry: any) => entry.index)).toEqual(Array.from({ length: 21 }, (_, k) => 20 + k));
  expect(first[0]).toMatchObject({ role: "user", text: "message 20", turn: 21 });
  expect(first[1]).toMatchObject({ role: "assistant", text: "message 21", turn: 21 });
  adapter.request(2, { entries: { from: 190, to: 400 } });
  expect((await adapter.reply(2)).reply.error.code).toBe("invalid");
  adapter.request(3, { entries: { from: 190, to: 250 } });
  expect((await adapter.reply(3)).reply.entries.map((entry: any) => entry.index)).toEqual(Array.from({ length: 10 }, (_, k) => 190 + k));
  adapter.request(4, { entries: { from: 300, to: 310 } });
  expect((await adapter.reply(4)).reply).toEqual({ id: 4, entries: [] });
  adapter.request(5, { follow: { after: 197, count: 200 } });
  await adapter.wait((line) => line.of === 5 && line.entry?.index === 199);
  expect(adapter.items(5)[0]).toEqual({ head: { id: "default", count: 200, status: null, approvals: [] } });
});

test("a new message arrives as an entry on the open follow, and the head follows the status", async () => {
  const { hub, adapter, engine } = start(new FakeEngine((epoch) => queueMicrotask(() => epoch.emit({ kind: "text", text: "Hi there" }, { ...END, reply: "Hi there" }))), { seed: chat });
  adapter.request(1, { follow: { after: null, count: 1 } });
  await adapter.wait((line) => line.of === 1 && line.entry?.index === 7);
  const chatter = await client(hub);
  const id = crypto.randomUUID();
  chatter.act({ type: "act", act: "say", id, text: "One more" });
  await adapter.wait((line) => line.of === 1 && line.entry?.index === 9);
  const entries = adapter.items(1).flatMap((item) => item.entry ? [item.entry] : []);
  expect(entries.slice(1)).toEqual([
    expect.objectContaining({ index: 8, role: "user", text: "One more", turn: 9 }),
    expect.objectContaining({ index: 9, role: "assistant", text: "Hi there", turn: 9 }),
  ]);
  await adapter.wait((line) => line.of === 1 && line.head?.status === "done");
  expect(engine.epochs[0].messages.map((message) => message.text)).toContain("One more");
});

test("a stop becomes an aborted marker before an interrupted user entry", async () => {
  const { hub, adapter } = start(new FakeEngine(), { seed: chat });
  adapter.request(1, { follow: { after: 6, count: 200 } });
  await adapter.wait((line) => line.of === 1 && line.entry?.index === 7);
  const chatter = await client(hub);
  chatter.act({ type: "act", act: "stop", id: "stop-1", subagent: null });
  await adapter.wait((line) => line.of === 1 && line.entry?.index === 8);
  expect(adapter.items(1).slice(-2)).toEqual([
    { marker: { before: 8, kind: "aborted" } },
    { entry: expect.objectContaining({ index: 8, role: "user", meta: "interrupt", text: STOP_NOTE, turn: 7 }) },
  ]);
});

test("say gives the text to the agent and answers with the index of the user entry it became", async () => {
  const { adapter, engine } = start(new FakeEngine(), { seed: chat });
  adapter.request(1, { follow: { after: null, count: 1 } });
  adapter.request(2, { say: { text: "what is on today?" } });
  expect((await adapter.reply(2)).reply).toEqual({ id: 2, index: 8 });
  await adapter.wait((line) => line.of === 1 && line.entry?.index === 8);
  expect(adapter.items(1)).toContainEqual({ entry: expect.objectContaining({ index: 8, role: "user", text: "what is on today?" }) });
  expect(engine.epochs[0].messages.map((message) => message.text)).toEqual(["what is on today?"]);
});

test("say reads a command as membr's own input box does: /goal sets the goal and sends the message", async () => {
  const { adapter, engine } = start(new FakeEngine(), { seed: chat });
  adapter.request(1, { say: { text: "/goal tidy the notes" } });
  const reply = (await adapter.reply(1)).reply;
  expect(reply).toEqual({ id: 1, index: 8 });
  expect(engine.epochs[0].messages.map((message) => message.text)).toEqual(["tidy the notes"]);
  adapter.request(2, { say: { text: "/help" } });
  expect((await adapter.reply(2)).reply.error).toMatchObject({ code: "invalid" });
  adapter.request(3, { say: { text: "/nonsense" } });
  expect((await adapter.reply(3)).reply.error).toEqual({ code: "invalid", message: "Unknown command /nonsense. Use /help." });
});

test("an unknown request gets unsupported, a malformed one invalid, and the adapter goes on", async () => {
  const { adapter } = start();
  adapter.request(1, { dance: {} });
  expect((await adapter.reply(1)).reply.error.code).toBe("unsupported");
  adapter.request(2, { entries: { from: "a", to: 3 } });
  expect((await adapter.reply(2)).reply.error.code).toBe("invalid");
  adapter.raw("this is not json");
  adapter.request(3, { unfollow: { follow: 99 } });
  expect((await adapter.reply(3)).reply).toEqual({ id: 3 });
  expect(adapter.stderr[0]).toContain("ignored a line");
});

test("an unfollow ends the follow with a reply to it, then to the unfollow, and the follow sends no more", async () => {
  const { hub, adapter } = start(new FakeEngine(), { seed: chat });
  adapter.request(1, { follow: { after: null, count: 2 } });
  await adapter.wait((line) => line.of === 1 && line.entry?.index === 7);
  adapter.request(2, { unfollow: { follow: 1 } });
  await adapter.reply(2);
  expect(adapter.output.filter((line) => line.reply).map((line) => line.reply.id)).toEqual([1, 2]);
  const count = adapter.items(1).length;
  const chatter = await client(hub);
  chatter.act({ type: "act", act: "say", id: "later", text: "Later" });
  await chatter.wait("answer");
  await settle();
  expect(adapter.items(1)).toHaveLength(count);
});

test("closing the input ends the adapter", async () => {
  const { adapter } = start();
  adapter.request(1, { follow: { after: null, count: 1 } });
  await adapter.wait((line) => line.of === 1 && Boolean(line.head));
  await adapter.end();
  expect(adapter.output.at(-1)?.of).toBe(1);
});

async function followed(adapter: ReturnType<typeof startAdapter>, count = 1) {
  adapter.request(1, { follow: { after: null, count } });
  await adapter.wait((line) => line.of === 1 && Boolean(line.head));
}

function asking(engine: FakeEngine) {
  const ask = engine.epochs[0].options.ask;
  if (!ask) throw new Error("The approval callback is missing");
  return ask;
}

test("an approval is sent with its options and listed in the head, and the chat's answer closes it with by chat", async () => {
  const { adapter, engine } = start();
  await followed(adapter);
  const decision = asking(engine)("Bash", { command: "git push", description: "Publish the work" }, new AbortController().signal);
  const { approval } = await adapter.wait((line) => line.of === 1 && Boolean(line.approval));
  expect(approval).toEqual({
    id: expect.any(String), kind: "tool", title: "Allow Bash: git push?", body: "Publish the work", call: null, thread: null, terminal: "live", questions: [],
    options: [
      { id: "once", label: "Allow once", style: "primary", takes_text: false, confirm: false, to_terminal: false },
      { id: "always", label: "Always allow", style: "normal", takes_text: false, confirm: true, to_terminal: false, effects: ["Allow Bash with exactly this input from now on, with no question"] },
      { id: "deny", label: "Deny", style: "destructive", takes_text: false, confirm: false, to_terminal: false },
    ],
  });
  await adapter.wait((line) => line.of === 1 && line.head?.status === "blocked");
  expect(adapter.items(1).findLast((item) => item.head)?.head).toEqual({ id: "default", count: 0, status: "blocked", approvals: [approval.id] });
  adapter.request(2, { answer: { approval: approval.id, option: "once", answers: null, other: null, text: null } });
  expect((await adapter.reply(2)).reply).toEqual({ id: 2 });
  expect(await decision).toBe(true);
  expect((await adapter.wait((line) => line.of === 1 && Boolean(line.approval_closed))).approval_closed).toEqual({ id: approval.id, by: "chat" });
  adapter.request(3, { answer: { approval: approval.id, option: "deny", answers: null, other: null, text: null } });
  expect((await adapter.reply(3)).reply).toEqual({ id: 3, refusal: "answered" });
  adapter.request(4, { answer: { approval: "nothing", option: "deny", answers: null, other: null, text: null } });
  expect((await adapter.reply(4)).reply).toEqual({ id: 4, refusal: "unknown" });
  adapter.request(5, { answer: { approval: approval.id, option: "maybe", answers: null, other: null, text: null } });
  expect((await adapter.reply(5)).reply.error.code).toBe("invalid");
});

test("an approval that another client answers closes with by terminal, and the chat's answer after it is refused as answered", async () => {
  const { hub, adapter, engine } = start();
  await followed(adapter);
  const decision = asking(engine)("Read", { file_path: "/etc/hosts" }, new AbortController().signal);
  const { approval } = await adapter.wait((line) => line.of === 1 && Boolean(line.approval));
  const other = await client(hub);
  other.act({ type: "act", act: "answer", id: "from-terminal", approval: approval.id, choice: "deny" });
  expect(await decision).toBe(false);
  expect((await adapter.wait((line) => line.of === 1 && Boolean(line.approval_closed))).approval_closed).toEqual({ id: approval.id, by: "terminal" });
  await adapter.wait((line) => line.of === 1 && line.head?.status !== "blocked" && line.head?.approvals.length === 0, adapter.output.findIndex((line) => line.approval_closed));
  adapter.request(2, { answer: { approval: approval.id, option: "once", answers: null, other: null, text: null } });
  expect((await adapter.reply(2)).reply).toEqual({ id: 2, refusal: "answered" });
});

test("an approval that nobody answers within the limit closes with by timeout, and the late answer is refused as stale", async () => {
  const clock = new FakeClock(Date.parse("2026-11-09T08:00:30.000Z"));
  const { hub, adapter, engine } = start(new FakeEngine(), { clock });
  await followed(adapter);
  // A scheduled turn is unattended: its asks have the time limit.
  const scheduler = await client(hub);
  scheduler.act({ type: "act", act: "schedule", id: "hourly", schedule: { text: "Read the notes.", when: { kind: "cron", expr: "0 * * * *", zone: "UTC" }, run: "turn", missed: "once" } });
  await scheduler.wait("schedules", 0, (event) => event.schedules.length > 0);
  clock.until(Date.parse("2026-11-09T09:00:00.000Z"));
  await scheduler.wait("entry", 0, (event) => event.entry.scheduled !== undefined);
  const decision = asking(engine)("Bash", { command: "rm -r build" }, new AbortController().signal);
  const { approval } = await adapter.wait((line) => line.of === 1 && Boolean(line.approval));
  clock.advance(600_000);
  expect(await decision).toBe(false);
  expect((await adapter.wait((line) => line.of === 1 && Boolean(line.approval_closed))).approval_closed).toEqual({ id: approval.id, by: "timeout" });
  adapter.request(2, { answer: { approval: approval.id, option: "once", answers: null, other: null, text: null } });
  expect((await adapter.reply(2)).reply).toEqual({ id: 2, refusal: "stale" });
});

test("an approval that the agent gives up on closes with by interrupt", async () => {
  const { adapter, engine } = start();
  await followed(adapter);
  const controller = new AbortController();
  const decision = asking(engine)("Bash", { command: "sleep 100" }, controller.signal);
  const { approval } = await adapter.wait((line) => line.of === 1 && Boolean(line.approval));
  controller.abort();
  expect(await decision).toBe(false);
  expect((await adapter.wait((line) => line.of === 1 && Boolean(line.approval_closed))).approval_closed).toEqual({ id: approval.id, by: "interrupt" });
});

test("a follow that starts while an approval is open sends it after the head, and a long command goes whole in the body", async () => {
  const { adapter, engine } = start();
  const command = "git commit -m '" + "x".repeat(120) + "'";
  void asking(engine)("Bash", { command }, new AbortController().signal);
  await Bun.sleep(50);
  await followed(adapter);
  const { approval } = await adapter.wait((line) => line.of === 1 && Boolean(line.approval));
  expect(approval.title).toBe(`Allow Bash: ${command.slice(0, 80)}…?`);
  expect(approval.body).toBe(command);
  expect(adapter.items(1).map((item) => Object.keys(item)[0])).toEqual(["head", "approval"]);
});

// The main chat spawns one subagent: the spawn call is logged, the hub starts the subagent, and the result comes after.
async function spawning(hub: ReturnType<typeof serve>, engine: FakeEngine, adapter: ReturnType<typeof startAdapter>, name = "Store Reader!") {
  const chatter = await client(hub);
  chatter.act({ type: "act", act: "say", id: "go", text: "Read the store" });
  await chatter.wait("answer");
  const main = engine.epochs[0];
  const tasks = [{ name, task: "Read the store" }];
  main.emit({ kind: "tool", id: "sp1", name: "mcp__memory__spawn", input: { tasks } });
  const result = main.options.subagents!.spawn(tasks);
  return { chatter, main, child: engine.epochs[1], finish: () => main.emit({ kind: "echo", id: "sp1", text: result, error: false }), result };
}

test("a spawn call lists the threads that its result names, and its result says the thread is launched", async () => {
  const { hub, adapter, engine } = start();
  await followed(adapter, 200);
  const { finish } = await spawning(hub, engine, adapter);
  await Bun.sleep(100);
  expect(adapter.items(1).some((item) => item.entry?.role === "tool_call")).toBe(false);
  finish();
  await adapter.wait((line) => line.of === 1 && line.entry?.role === "tool_result");
  const [call, result] = adapter.items(1).flatMap((item) => item.entry?.call === "sp1" ? [item.entry] : []);
  expect(call).toMatchObject({ role: "tool_call", tool: "spawn", threads: [{ id: "store-reader", kind: "membr", title: "store-reader" }] });
  expect(result).toMatchObject({ role: "tool_result", text: "Async agent launched. Started store-reader. Each one's report will reach you as a message when it finishes." });
});

test("a spawn call whose result does not come goes out after the hold, with the names in its input", async () => {
  const { hub, adapter, engine } = start();
  await followed(adapter, 200);
  await spawning(hub, engine, adapter, "reader");
  const call = await adapter.wait((line) => line.of === 1 && line.entry?.role === "tool_call", 0, HOLD + 1500);
  expect(call.entry.threads).toEqual([{ id: "reader", kind: "membr", title: "reader" }]);
});

test("a running subagent reports its activity, and a thread follow sends its own chat, then its end", async () => {
  const { hub, adapter, engine } = start();
  await followed(adapter, 200);
  const { child, finish } = await spawning(hub, engine, adapter, "reader");
  finish();
  child.emit({ kind: "tool", id: "r1", name: "Read", input: { file_path: "/a/b/engine.ts" } });
  expect((await adapter.wait((line) => line.of === 1 && line.thread_activity?.now?.tool === "Read")).thread_activity).toEqual({ thread: "reader", tools: 0, now: { tool: "Read", summary: "/a/b/engine.ts" } });
  child.emit({ kind: "echo", id: "r1", text: "export const x", error: false });
  expect((await adapter.wait((line) => line.of === 1 && line.thread_activity?.tools === 1)).thread_activity).toEqual({ thread: "reader", tools: 1, now: null });

  adapter.request(2, { follow: { thread: "reader", after: null, count: 200 } });
  await adapter.wait((line) => line.of === 2 && line.entry?.index === 3);
  expect(adapter.items(2)).toEqual([
    { head: { id: "reader", count: 4, status: "working", approvals: [] } },
    { entry: expect.objectContaining({ index: 0, role: "notice", notice: { summary: "subagent" }, turn: 0 }) },
    { entry: expect.objectContaining({ index: 1, role: "user", text: "Read the store", turn: 2 }) },
    { entry: expect.objectContaining({ index: 2, role: "tool_call", tool: "Read", call: "r1", turn: 2 }) },
    { entry: expect.objectContaining({ index: 3, role: "tool_result", text: "export const x", call: "r1", turn: 2 }) },
  ]);
  child.emit({ kind: "text", text: "It exports x." }, { ...END, reply: "It exports x." });
  await adapter.wait((line) => line.of === 2 && line.entry?.role === "assistant");
  await adapter.wait((line) => line.of === 2 && line.head?.status === "done");
  const report = await adapter.wait((line) => line.of === 1 && line.entry?.role === "notice");
  expect(report.entry.notice).toEqual({ status: "completed", summary: 'Subagent "reader" finished', task_id: "reader" });
  expect(report.entry.text).toBe("It exports x.");
});

test("an entries request reads a thread, and a follow of an unknown thread fails", async () => {
  const { hub, adapter, engine } = start();
  await followed(adapter, 200);
  const { child, finish } = await spawning(hub, engine, adapter, "reader");
  finish();
  child.emit({ kind: "text", text: "First" }, { kind: "text", text: "Second" });
  adapter.request(2, { entries: { thread: "reader", from: 2, to: 9 } });
  expect((await adapter.reply(2)).reply.entries.map((entry: any) => [entry.index, entry.text])).toEqual([[2, "First"], [3, "Second"]]);
  adapter.request(3, { follow: { thread: "nobody", after: null, count: 10 } });
  expect((await adapter.reply(3)).reply.error.code).toBe("failed");
  adapter.request(4, { entries: { thread: "nobody", from: 0, to: 5 } });
  expect((await adapter.reply(4)).reply.error.code).toBe("failed");
  expect(adapter.items(3)).toEqual([]);
});

test("a hub that is down fails each request with unavailable, and says why", async () => {
  const adapter = startAdapter({ target: () => { throw new Error("the membr server does not run. Start it with membr server start."); } });
  closers.push(() => adapter.end());
  adapter.request(1, { follow: { after: null, count: 10 } });
  adapter.request(2, { entries: { from: 0, to: 3 } });
  adapter.request(3, { say: { text: "hello" } });
  for (const id of [1, 2, 3]) expect((await adapter.reply(id)).reply.error).toEqual({ code: "unavailable", message: "the membr server does not run. Start it with membr server start." });
  expect(adapter.items(1)).toEqual([]);
  expect(adapter.stderr).toContain("membr adapter: the hub is down");
});

test("after the hub restarts, a follow goes on with the next entry and sends none twice", async () => {
  const first = serve(new FakeEngine(), { seed: chat });
  closers.push(() => first.remove());
  const adapter = startAdapter({ target: first.target });
  closers.push(() => adapter.end());
  await followed(adapter, 200);
  await adapter.wait((line) => line.of === 1 && line.entry?.index === 7);
  await first.hub.close();
  await until(() => adapter.stderr.includes("membr adapter: the hub is down"));
  const second = serve(new FakeEngine(), { dir: first.dir, port: Number(new URL(first.target().url).port) });
  closers.push(() => second.hub.close());
  const chatter = await client(second);
  chatter.act({ type: "act", act: "say", id: "back", text: "Back again" });
  await adapter.wait((line) => line.of === 1 && line.entry?.index === 8);
  expect(adapter.items(1).flatMap((item) => item.entry ? [item.entry.index] : [])).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  adapter.request(2, { say: { text: "Over to you" } });
  expect((await adapter.reply(2)).reply).toEqual({ id: 2, index: 9 });
});

test("a request that comes just before the input ends still gets its reply", async () => {
  const { adapter } = start(new FakeEngine(), { seed: chat });
  adapter.request(1, { entries: { from: 0, to: 2 } });
  adapter.request(2, { say: { text: "last word" } });
  const ended = adapter.end();
  expect(await Promise.race([ended.then(() => "ended"), Bun.sleep(DRAIN + 1000).then(() => "late")])).toBe("ended");
  expect(adapter.output.filter((line) => line.reply).map((line) => [line.reply.id, line.reply.error?.code ?? "ok"]).sort()).toEqual([[1, "ok"], [2, "ok"]]);
});

test("membr adapter AGENT is a process: hello first, replies on stdout, exit 0 when stdin closes", async () => {
  const hub = serve(new FakeEngine(), { seed: chat });
  closers.push(() => hub.remove(), () => hub.hub.close());
  const taken = await lock(hub.dir, () => ({ pid: process.pid, url: hub.hub.server.url.href }));
  if (!("lock" in taken)) throw new Error("The data directory is taken");
  closers.push(() => taken.lock.release());
  const main = path.join(import.meta.dir, "../server/src/main.ts");
  const run = (agent: string) => Bun.spawn([process.execPath, main, "adapter", agent], { env: { ...process.env, MEMBR_DIR: hub.dir }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const child = run("default");
  child.stdin.write('{"id":1,"entries":{"from":6,"to":7}}\n{"id":2,"dance":{}}\n');
  child.stdin.end();
  const stdout = (await new Response(child.stdout).text()).trim().split("\n").map((line) => JSON.parse(line));
  expect(await child.exited).toBe(0);
  expect(stdout[0]).toEqual({ hello: { protocol: 1, agent: "membr", verbs: ["say", "answer", "threads"] } });
  expect(stdout.slice(1).map((line) => line.reply.id).sort()).toEqual([1, 2]);
  expect(stdout.find((line) => line.reply?.id === 1).reply.entries.map((entry: any) => entry.text)).toEqual(["Thanks", "You are welcome"]);
  const other = run("nobody");
  expect(await other.exited).toBe(1);
  expect(await new Response(other.stderr).text()).toContain("no agent nobody");
});
