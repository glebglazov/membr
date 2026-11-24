import { expect, test } from "bun:test";
import { openCodex } from "./src/codex-epoch.ts";
import { codexTools } from "./src/codex-tools.ts";
import type { EngineEvent, EpochOptions } from "./src/engine.ts";

const options: EpochOptions = { defaultPick: true, cwd: import.meta.dir, append: "", pick: { model: "default", effort: "high", fast: true } };

function fixture(config: EpochOptions) {
  const saved = process.env.MEMBR_CODEX_CLI;
  process.env.MEMBR_CODEX_CLI = import.meta.dir + "/test/codex-epoch-cli.ts";
  const epoch = openCodex("previous messages", config);
  if (saved === undefined) delete process.env.MEMBR_CODEX_CLI;
  else process.env.MEMBR_CODEX_CLI = saved;
  const stream = epoch.events[Symbol.asyncIterator]();
  async function read<K extends EngineEvent["kind"]>(kind: K) {
    while (true) {
      const step = await stream.next();
      if (step.done) throw new Error("Epoch ended early.");
      if (step.value.kind === kind) return step.value as Extract<EngineEvent, { kind: K }>;
    }
  }
  return { epoch, read };
}

test("Stop returns only the undelivered report, and the next turn can answer", async () => {
  const { epoch, read } = fixture(options);
  try {
    epoch.send("Use /sample once. Ignore /sample/file and https://example.org/sample.", "now", "user", [{ mimeType: "image/png", data: "YWJj" }]);
    expect(await read("models")).toMatchObject({ models: ["default", "test"], pick: { effort: "low", fast: false } });
    expect(JSON.parse((await read("delta")).text)).toMatchObject({
      reviewer: "auto_review",
      additionalContext: { view: { kind: "untrusted", value: "previous messages" } },
      input: [{ type: "text", text: "Use /sample once. Ignore /sample/file and https://example.org/sample." }, { type: "skill", path: "/sample" }, { type: "image", url: "data:image/png;base64,YWJj" }],
    });
    const delivered = epoch.send("first report", "next", "membr");
    const steer = JSON.parse((await read("delta")).text);
    expect(steer.additionalContext.membr).toMatchObject({ kind: "untrusted", value: "first report" });
    expect(JSON.stringify(steer.input)).not.toContain("first report");
    const missed = epoch.send("second report", "next", "membr");
    await read("delta");
    expect(await epoch.interrupt()).toEqual([missed]);
    expect((await read("end")).through).toBe(delivered);
    const next = epoch.send("second report", "now", "membr");
    expect(JSON.parse((await read("delta")).text)).toMatchObject({ input: [], additionalContext: { membr: { kind: "untrusted", value: "second report" } } });
    expect(await read("tool")).toMatchObject({ name: "functions.exec", input: "text(42)" });
    expect(await read("echo")).toMatchObject({ id: "code", text: "42" });
    expect(await read("end")).toMatchObject({ reply: "done", through: next, error: null });
  } finally { epoch.close(); }
});

test("manual chat review sends Codex approvals to the user", async () => {
  const { epoch, read } = fixture({ ...options, approvalMode: "manual" });
  try {
    epoch.send("first", "now", "user");
    expect(JSON.parse((await read("delta")).text).reviewer).toBe("user");
  } finally { epoch.close(); }
});

test("the default alias keeps the CLI model when the catalog omits it", async () => {
  const previous = process.env.MEMBR_FIXTURE_MODEL;
  process.env.MEMBR_FIXTURE_MODEL = "private-model";
  try {
    const { epoch, read } = fixture(options);
    try {
      epoch.send("first", "now", "user");
      expect(await epoch.defaultModel).toBe("private-model");
      expect((await read("models")).pick).toBeUndefined();
      const turn = JSON.parse((await read("delta")).text);
      expect(turn.model).toBeUndefined();
      expect(turn.effort).toBe("high");
    } finally { epoch.close(); }
  } finally {
    if (previous === undefined) delete process.env.MEMBR_FIXTURE_MODEL;
    else process.env.MEMBR_FIXTURE_MODEL = previous;
  }
});

test("discovery keeps an unlisted configured model so the turn reports the stale pick", async () => {
  const { epoch, read } = fixture({ ...options, pick: { ...options.pick, model: "missing" } });
  try {
    epoch.send("first", "now", "user");
    expect((await read("models")).pick).toBeUndefined();
    expect((await read("end")).error).toContain("does not offer model missing");
  } finally { epoch.close(); }
});

test("an explicit pick survives discovery and the user can correct a stale pick", async () => {
  const { epoch, read } = fixture({ ...options, defaultPick: false });
  try {
    epoch.send("first", "now", "user");
    expect((await read("models")).pick).toBeUndefined();
    expect((await read("end")).error).toContain("does not offer high effort");
    expect(epoch.pick(options.pick)).rejects.toThrow("does not offer high effort");
    await epoch.pick({ model: "test", effort: "low", fast: false });
    epoch.send("second", "now", "user");
    expect(JSON.parse((await read("delta")).text)).toMatchObject({ model: "test", effort: "low", additionalContext: { view: { value: "previous messages" } } });
  } finally { epoch.close(); }
});

test("Codex uses the owning agent's memory and asks before a guarded tool changes its store", async () => {
  const signal = new AbortController().signal;
  function agent(value: string) {
    return codexTools({
      ...options, memory: { date: () => value, zoom: () => ({ text: value, error: false, images: [{ data: "YWJj", mimeType: "image/png" }] }) },
      schedules: { list: () => "", create: () => { throw new Error("Should be denied."); }, cancel: () => "" },
      ask: async () => false,
    });
  }
  const [left, right] = [agent("left"), agent("right")];
  for (const [tools, text] of [[left, "left"], [right, "right"]] as const) {
    const result = await tools.request("item/tool/call", { tool: "zoom", arguments: { id: 1 } }, signal);
    expect(result).toEqual({ success: true, contentItems: [{ type: "inputText", text }, { type: "inputImage", imageUrl: "data:image/png;base64,YWJj" }] });
  }
  expect(await left.request("item/tool/call", { tool: "schedule", arguments: { action: "create" } }, signal)).toMatchObject({ success: false, contentItems: [{ text: "The user did not allow this tool call." }] });
});
