import { expect, test } from "bun:test";
import { accept, act, answering, cacheShare, complete, createModel, effectivePick, hear, HELP } from "./src/index.ts";
import { parseClientMessage, parseEvent, type Act, type Pick, type State } from "@membr/protocol";

const pick: Pick = { model: "sonnet", effort: "high", fast: false };
const state: State = { busy: false, wait: "", goal: null, pick, subagents: [], usage: null };
function ready() { return hear(hear(createModel(), { type: "state", state }), { type: "ready", version: "1.0" }); }
function send(text: string) { return act(ready(), { type: "send", id: "command", text }); }

test("S2 goal commands set and send the exact goal, halt clears it, and both acts resend once", () => {
  const text = "Keep  these spaces.\n\n  Preserve this line.";
  const result = send(`/goal ${text}`);
  expect(result.acts).toEqual([
    { type: "act", act: "goal", id: "command", text },
    { type: "act", act: "say", id: "command:say", text },
  ]);
  for (const message of result.acts) expect(parseClientMessage(message)).toEqual(message);
  expect(act(result.model, { type: "send", id: "command", text: `/goal ${text}` }).acts).toEqual([]);
  const offline = hear(result.model, { type: "offline" });
  expect(act(offline, { type: "flush" }).acts).toEqual([]);
  expect(act(hear(offline, { type: "ready", version: "1.0" }), { type: "flush" }).acts).toEqual(result.acts);
  expect(send("/halt").acts).toEqual([{ type: "act", act: "goal", id: "command", text: null }]);
  const longest = act(ready(), { type: "send", id: "a".repeat(252), text: "/goal Work" });
  for (const message of longest.acts) expect(parseClientMessage(message)).toEqual(message);
  expect(act(ready(), { type: "send", id: "a".repeat(256), text: "/goal Work" }).model.error).not.toBeNull();
});

test("reload asks the server to read its config again, and resends once", () => {
  const result = send("/reload");
  expect(result.acts).toEqual([{ type: "act", act: "reload", id: "command" }]);
  for (const message of result.acts) expect(parseClientMessage(message)).toEqual(message);
  expect(act(result.model, { type: "send", id: "command", text: "/reload" }).acts).toEqual([]);
  const refused = hear(result.model, { type: "answer", id: "command", ok: false, reason: "The config was not reloaded: config.json must be an object" });
  expect(refused.error).toBe("The config was not reloaded: config.json must be an object");
  expect(send("/reload now").model.error).toBe("Use /reload without an argument.");
  expect(complete(ready(), "/rel").commands.map((command) => command.name)).toEqual(["/reload"]);
});

test("S2 stop commands address all work or one named subagent", () => {
  expect(send("/stop").acts).toEqual([{ type: "act", act: "stop", id: "command", subagent: null }]);
  expect(send("/stop Scout").acts).toEqual([{ type: "act", act: "stop", id: "command", subagent: "Scout" }]);
});

test("S2 model, effort, and speed commands use the latest pending pick", () => {
  let model = ready();
  const commands = ["/model opus", "/effort max", "/speed fast", "/speed normal"];
  const picks: Pick[] = [
    { model: "opus", effort: "high", fast: false }, { model: "opus", effort: "max", fast: false },
    { model: "opus", effort: "max", fast: true }, { model: "opus", effort: "max", fast: false },
  ];
  for (const [index, text] of commands.entries()) {
    const result = act(model, { type: "send", id: `pick-${index}`, text });
    expect(result.acts).toEqual([{ type: "act", act: "pick", id: `pick-${index}`, pick: picks[index] }]);
    model = result.model;
  }
  expect(effectivePick(model)).toEqual(picks[3]);
  const bar = act(model, { type: "pick", id: "bar", change: { model: "haiku" } });
  expect(effectivePick(bar.model)).toEqual({ model: "haiku", effort: "max", fast: false });
  model = hear(bar.model, { type: "answer", id: "bar", ok: false, reason: "Pick refused." });
  expect(model.error).toBe("Pick refused.");
  expect(effectivePick(model)).toEqual(picks[3]);
});

test("model commands use the model, effort and speed choices in the agent state", () => {
  const model = hear(ready(), parseEvent({ type: "state", state: {
    ...state, pick: { ...pick, model: "default" }, models: ["default", "codex-model"],
    modelEfforts: { default: ["high", "xhigh"], "codex-model": ["high"] }, fastModels: ["default"],
  } }));
  function command(text: string) { return act(model, { type: "send", id: "pick", text }); }
  expect(command("/model").model.info).toBe("Models: default, codex-model.");
  expect(command("/effort").model.info).toBe("Effort levels: high, xhigh.");
  expect(command("/effort max").acts).toEqual([]);
  expect(command("/model sonnet").acts).toEqual([]);
  const selected = command("/model codex-model");
  expect(selected.acts).toEqual([{ type: "act", act: "pick", id: "pick", pick: { ...pick, model: "codex-model" } }]);
  expect(act(selected.model, { type: "send", id: "levels", text: "/effort" }).model.info).toBe("Effort levels: high.");
  expect(act(selected.model, { type: "send", id: "speed", text: "/speed fast" }).model.error).toBe("Model codex-model does not offer fast mode");
});

test("a model switch reports changes to effort and speed when the models share no effort", () => {
  const model = hear(ready(), { type: "state", state: {
    ...state, pick: { ...pick, model: "large", fast: true }, models: ["large", "small"],
    modelEfforts: { large: ["high"], small: ["low"] }, fastModels: ["large"],
  } });
  const selected = act(model, { type: "send", id: "switch", text: "/model small" });
  expect(selected.acts).toEqual([{ type: "act", act: "pick", id: "switch", pick: { model: "small", effort: "low", fast: false } }]);
  expect(selected.model.info).toBe("Switching to small changes effort from high to low and speed from fast to normal.");
  for (const change of [{ model: "small", effort: "high" }, { model: "small", effort: "low", fast: true }] as const) {
    const result = act(model, { type: "pick", id: "explicit", change });
    expect(result.acts).toEqual([]);
    expect(result.model.error).not.toBeNull();
  }
});

test("S2 bare pick commands and help show local information without sending a message", () => {
  for (const command of ["/model", "/effort", "/speed", "/help"]) {
    const result = send(command);
    expect(result.acts).toEqual([]);
    expect(result.model.pending.size).toBe(0);
    expect(result.model.info).not.toBeNull();
  }
  const help = send("/help");
  expect(help.model.info).toBe(HELP);
  for (const command of ["/goal", "/halt", "/stop", "/model", "/effort", "/speed", "/fold", "/tree", "/reload", "/help"]) expect(help.model.info).toContain(command);
  expect(act(help.model, { type: "dismiss-info" }).model.info).toBeNull();
});

test("S2 fold and tree commands use memory reads without a chat act", () => {
  const folded = send("/fold");
  expect(folded.model.folded).toBe(true);
  expect(folded.acts).toEqual([]);
  expect(folded.reads[0]?.read).toBe("roots");
  expect(act(folded.model, { type: "send", id: "again", text: "/fold" }).model.folded).toBe(false);
  const tree = send("/tree");
  expect(tree.model.page).toBe("tree");
  expect(tree.acts).toEqual([]);
  expect(tree.reads[0]?.read).toBe("roots");
});

test("S2 invalid commands show a dismissible error and never reach the model", () => {
  for (const text of ["/unknown", "/goal", "/halt extra", "/stop two names", "/model bad", "/effort extreme", "/speed quick", "/fold extra", "/tree extra", "/reload extra", "/help extra"]) {
    const result = send(text);
    expect(result.acts).toEqual([]);
    expect(result.reads).toEqual([]);
    expect(result.model.error).not.toBeNull();
    expect(act(result.model, { type: "dismiss-error" }).model.error).toBeNull();
  }
  expect(send("A normal message").acts).toEqual([{ type: "act", act: "say", id: "command", text: "A normal message" }]);
});

test("S2 approval cards keep tool input, wait for shared closure, and resend each answer unchanged", () => {
  for (const choice of ["once", "always", "deny"] satisfies Extract<Act, { act: "answer" }>["choice"][]) {
    let model = hear(ready(), { type: "ask", id: "approval", tool: "Bash", input: { command: "pwd" } });
    expect(model.approvals.get("approval")?.input).toEqual({ command: "pwd" });
    const answer = act(model, { type: "answer", id: "answer", approval: "approval", choice });
    expect(answer.acts).toEqual([{ type: "act", act: "answer", id: "answer", approval: "approval", choice }]);
    expect(answering(answer.model, "approval")).toBe(true);
    expect(answer.model.approvals.size).toBe(1);
    expect(act(answer.model, { type: "answer", id: "duplicate", approval: "approval", choice }).acts).toEqual([]);
    model = hear(hear(answer.model, { type: "offline" }), { type: "connecting" });
    expect(model.approvals.size).toBe(0);
    model = hear(model, { type: "ask", id: "approval", tool: "Bash", input: { command: "pwd" } });
    model = hear(model, { type: "ready", version: "1.0" });
    expect(act(model, { type: "flush" }).acts).toEqual(answer.acts);
    model = hear(model, { type: "ask-closed", id: "approval", by: "cancel" });
    expect(model.approvals.size).toBe(0);
    model = hear(model, { type: "answer", id: "answer", ok: true, entry: null });
    expect(model.pending.size).toBe(0);
    expect(act(model, { type: "answer", id: "late", approval: "approval", choice }).acts).toEqual([]);
  }
});

test("S2 a peer answer and legacy approval event use the same card state", () => {
  const asked = hear(ready(), { type: "approval", id: "legacy", tool: "Read", input: { path: "file" } });
  expect(asked.approvals.get("legacy")?.tool).toBe("Read");
  expect(hear(asked, { type: "ask-closed", id: "legacy", by: "cancel" }).approvals.size).toBe(0);
});

test("S2 cache share uses the latest completed turn and includes cache writes", () => {
  const first = { input: 100, cacheRead: 700, cacheWrite: 200, output: 50 };
  let model = hear(ready(), { type: "state", state: { ...state, usage: first } });
  expect(cacheShare(model.state.usage)).toBe(0.7);
  model = hear(model, { type: "state", state: { ...model.state, busy: true } });
  expect(cacheShare(model.state.usage)).toBe(0.7);
  model = hear(model, { type: "state", state: { ...state, usage: { ...first, cacheRead: 0 } } });
  expect(cacheShare(model.state.usage)).toBe(0);
  expect(cacheShare(null)).toBeNull();
  expect(cacheShare({ input: 0, cacheRead: 0, cacheWrite: 0, output: 5 })).toBeNull();
});

test("a skill is offered for a / anywhere in the message, and a membr command only at its start", () => {
  const model = hear(ready(), { type: "skills", skills: [{ name: "pdf", description: "Read a PDF.", argumentHint: "<file>" }, { name: "goal", description: "Hidden by /goal.", argumentHint: "" }] });
  const names = (text: string, cursor?: number) => complete(model, text, cursor).commands.map((c) => c.name);
  expect(names("please /p")).toEqual(["/pdf"]);
  expect(names("please /g")).toEqual([]);
  expect(names("  /g")).toEqual(["/goal"]);
  expect(names("a/p")).toEqual([]);
  expect(names("see https://x/p")).toEqual([]);
  expect(names("please /pdf", 9)).toEqual([]);
  expect(complete(model, "please /p").start).toBe(7);
  const middle = complete(model, "please /p tail", 9);
  expect(middle.commands.map((c) => c.name)).toEqual(["/pdf"]);
  expect(accept("please /p tail", 9, middle, middle.commands[0])).toEqual({ text: "please /pdf tail", cursor: 12 });
  const end = complete(model, "please /p");
  expect(accept("please /p", 9, end, end.commands[0])).toEqual({ text: "please /pdf ", cursor: 12 });
  const first = complete(model, "/pd more", 3);
  expect(accept("/pd more", 3, first, first.commands[0])).toEqual({ text: "/pdf more", cursor: 5 });
});

test("a skill command goes to the agent as typed, and membr commands keep their names", () => {
  const skills = [
    { name: "pdf", description: "Read a PDF.", argumentHint: "<file>" },
    { name: "help", description: "A skill that membr's /help hides.", argumentHint: "" },
    { name: "pstack:poteto-mode", description: "Work in poteto's style.", argumentHint: "" },
  ];
  const model = hear(ready(), { type: "skills", skills });
  expect(act(model, { type: "send", id: "s", text: "  /pdf report.pdf  " }).acts).toEqual([{ type: "act", act: "say", id: "s", text: "/pdf report.pdf" }]);
  expect(act(model, { type: "send", id: "h", text: "/help" }).acts).toEqual([]);
  expect(act(model, { type: "send", id: "u", text: "/nope" }).model.error).toBe("Unknown command /nope. Use /help.");
  expect(complete(model, "/p").commands.map((c) => c.name)).toEqual(["/pause", "/pdf", "/pstack:poteto-mode", "/stop", "/speed", "/approvals", "/accept", "/help"]);
  expect(complete(model, "/poteto").commands.map((c) => c.name)).toEqual(["/pstack:poteto-mode"]);
  expect(complete(model, "/pdf x").commands).toEqual([]);
  expect(complete(model, "/").commands.filter((c) => c.name === "/help")).toHaveLength(1);
});

test("model default restores the configured model and effort changes keep the model override", () => {
  const model = hear(ready(), { type: "state", state: { ...state, defaultModel: "haiku" } });
  const command = (text: string) => act(model, { type: "send", id: "command", text }).acts[0];
  expect(command("/model default")).toMatchObject({ act: "pick", modelAction: "reset", pick: { model: "haiku" } });
  expect(command("/effort low")).toMatchObject({ act: "pick", modelAction: "keep", pick: { effort: "low" } });
  expect(command("/model haiku")).not.toHaveProperty("modelAction");
});

test("the approval command shows the agent's mode and sends only supported choices", () => {
  const model = hear(ready(), parseEvent({ type: "state", state: { ...state, approvalMode: "manual" } }));
  const command = (text: string) => act(model, { type: "send", text, id: "mode" });
  expect(command("/approvals").model.info).toContain("manual");
  const [change] = command("/approvals auto").acts;
  expect(parseClientMessage(change)).toEqual({ type: "act", act: "approvals", id: "mode", mode: "auto" });
  expect(() => parseClientMessage({ ...change, mode: "always" })).toThrow();
  expect(command("/approvals always").acts).toEqual([]);
  expect(send("/approvals").model.error).toContain("has not reported");
});
