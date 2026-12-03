// the Engine is the only module that imports the Agent SDK, so a fake Engine
// can stand in for Claude Code everywhere else
import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.join(import.meta.dir, "../..");
const SDK = "@anthropic-ai/claude-agent-sdk";

test("only the Engine imports the Agent SDK", () => {
  const transpiler = new Bun.Transpiler({ loader: "tsx" });
  const importers: string[] = [];
  for (const file of new Bun.Glob("packages/*/**/*.{ts,tsx}").scanSync(ROOT)) {
    if (file.includes("node_modules")) {
      continue;
    }
    // a shebang line is not TypeScript, and scanImports rejects it
    const imports = transpiler.scanImports(fs.readFileSync(path.join(ROOT, file), "utf8").replace(/^#!.*/, ""));
    if (imports.some(({ path: spec }) => spec === SDK || spec.startsWith(SDK + "/"))) {
      importers.push(file);
    }
  }
  expect(importers).toEqual(["packages/server/src/engine.ts"]);
});

test("every injected SDK message is synthetic and prefixed while typed user text stays plain", async () => {
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "test/engine-wire.ts")], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
  const wire = JSON.parse(stdout);
  expect(wire.calls[0].permissionMode).toBe("auto");
  expect(wire.permission).toEqual({ behavior: "allow", updatedInput: { command: "echo hello" } });
  expect(wire.signalPassed).toBe(true);
  const messages = wire.calls.flatMap((call: { messages: unknown[] }) => call.messages);
  expect(messages.map((message: { isSynthetic: boolean; message: { content: string } }) => ({ synthetic: message.isSynthetic, text: message.message.content }))).toEqual([
    { synthetic: true, text: "[membr]\nchat view" },
    { synthetic: true, text: "[membr]\n[Agent] report" },
    { synthetic: true, text: "[membr]\ngoal check" },
    { synthetic: false, text: "The user typed this" },
    { synthetic: true, text: "[membr]\ncompaction input" },
  ]);
});

test("manual chat review uses the default Claude permission mode", async () => {
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "test/engine-wire.ts"), "manual"]);
  const wire = JSON.parse(await new Response(child.stdout).text());
  expect(await child.exited).toBe(0);
  expect(wire.calls[0].permissionMode).toBe("default");
  expect(wire.calls[1].permissionMode).toBeUndefined();
});

test("goal checks use one isolated turn with the selected model and propagate query failure", async () => {
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "test/engine-goal-wire.ts")], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
  const wire = JSON.parse(stdout);
  expect(wire.met).toBe(true);
  expect(wire.failure).toBe("goal check failed: unavailable");
  expect(wire.calls.map((call: { model: string }) => call.model)).toEqual(["sonnet", "haiku"]);
  for (const call of wire.calls) {
    expect(call).toMatchObject({ tools: [], settingSources: [], persistSession: false, maxTurns: 1, abortController: true });
    expect(call.systemPrompt).toContain("Answer yes if the chat shows the goal fully satisfied now");
    expect(call.messages).toHaveLength(1);
    expect(call.messages[0].isSynthetic).toBe(true);
    expect(call.messages[0].message.content.startsWith("[membr]\n<chat>")).toBe(true);
  }
  expect(wire.calls[0].messages[0].message.content).toContain("The goal:\n\nFinish the job");
});

test("the Engine registers zoom and date and sends their text, errors and images through MCP", async () => {
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "test/engine-memory-wire.ts")], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
  const wire = JSON.parse(stdout);
  expect(wire.registered).toEqual([
    { name: "zoom", description: "Open the line id+n of the view into the two lines of n/2 under it; n = 1 gives the message whole. With a subagent's name as id, give that subagent's whole chat. A long text comes in pages from character at, saying where to go on." },
    { name: "date", description: "The date and time of message id." },
  ]);
  expect(wire.allowed ?? []).toEqual([]);
  expect(wire.permissions).toEqual(Array(2).fill({ behavior: "allow", updatedInput: { id: 3 } }));
  expect(wire.answers).toEqual([
    { content: [{ type: "text", text: "3,1,0" }, { type: "image", data: "aW1hZ2U=", mimeType: "image/png" }], isError: false },
    { content: [{ type: "text", text: "No line 99+1. Roots: 0+4." }], isError: true },
    { content: [{ type: "text", text: "date 3" }] },
  ]);
});

test("main MCP registers spawn and tell while child input stays synthetic", async () => {
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "test/engine-subagents-wire.ts")], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
  const wire = JSON.parse(stdout);
  expect(wire.calls[0].tools.slice(2)).toEqual([
    { name: "spawn", description: "Start one subagent per task, in parallel, and return their names at once. Name each one for its work in a few words, such as store-reader. Each one's report reaches you as a message \"[name] report\" when it finishes, and then the subagent is gone: for more work, spawn a new one. A subagent sees the view and the user's instructions, but knows what you want only from its task." },
    { name: "tell", description: "Send a message to a subagent at work, by name. It reads it between its tool calls, and its report answers it." },
  ]);
  expect(wire.calls[0].allowed ?? []).toEqual([]);
  expect(wire.requests).toEqual(["mcp__memory__spawn", "mcp__memory__tell"]);
  expect(wire.permissions).toEqual([
    { behavior: "deny", message: "The user did not allow this tool call." },
    { behavior: "allow", updatedInput: {} },
  ]);
  expect(wire.calls[1].tools.map((tool: { name: string }) => tool.name)).toEqual(["zoom", "date"]);
  expect(wire.delegated).toEqual([{ tasks: [{ name: "reader", task: "Task" }], effort: "high" }, { name: "reader", message: "More" }]);
  expect(wire.answers).toEqual([{ content: [{ type: "text", text: "Started reader." }] }, { content: [{ type: "text", text: "Sent." }] }]);
  expect(wire.calls[1].messages.map((message: { isSynthetic: boolean; priority: string; message: { content: string } }) => [message.isSynthetic, message.priority, message.message.content])).toEqual([
    [true, "next", "[membr]\nview and saved subagent chat"], [true, "next", "[membr]\nAgent task"], [true, "next", "[membr]\nAgent correction"],
  ]);
  // A subagent's view turn is a turn of its own: if the model starts work on the view, the log holds that work.
  expect(wire.childEnds).toEqual([0, 1, 2]);
});

test("the Engine sends text and image-only inputs as SDK image blocks", async () => {
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "test/engine-images-wire.ts")], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
  const messages = JSON.parse(stdout);
  expect(messages[1].message.content).toEqual([
    { type: "text", text: "Look" },
    { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "cGljdHVyZQ==" } },
  ]);
  expect(messages[2].message.content).toEqual([
    { type: "image", source: { type: "base64", media_type: "image/png", data: "aW1hZ2U=" } },
  ]);
  expect(messages.slice(1).every((message: { isSynthetic: boolean }) => !message.isSynthetic)).toBe(true);
});
