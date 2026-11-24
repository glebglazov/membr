import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { codex } from "./src/codex.ts";
import type { EngineEvent, EpochOptions } from "./src/engine.ts";

const real = test.skipIf(process.env.MEMBR_REAL_CODEX !== "1");

real("Codex reads the opening view, uses a membr tool, and keeps the epoch after Stop", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "membr-codex-contract-"));
  const options: EpochOptions = {
    cwd, pick: { model: "default", effort: "low", fast: false },
    append: "This is a protocol test. Follow the requested reply format. Use only the named membr tools.",
    memory: {
      zoom: () => ({ text: "The original word is juniper.", error: false, images: [] }),
      date: () => "2026-10-13",
    },
    ask: async () => false,
  };
  const epoch = codex.open("Stored context: the earlier message at 7+1 mentions a tree.", options);
  const reader = epoch.events[Symbol.asyncIterator]();
  let session: string | undefined;
  async function until(kind: EngineEvent["kind"]) {
    const events: EngineEvent[] = [];
    while (true) {
      const { value, done } = await reader.next();
      if (done) throw new Error("The epoch closed.");
      const event: EngineEvent = value;
      events.push(event);
      if (event.kind === "session") session = event.id;
      if (event.kind === kind || event.kind === "end") return events;
    }
  }
  try {
    const first = epoch.send("Call zoom with id 7 and n 1. Reply with the original word only.", "now", "user");
    const events = await until("end");
    expect(events).toContainEqual(expect.objectContaining({ kind: "tool", name: expect.stringContaining("zoom") }));
    expect(events.at(-1)).toMatchObject({ kind: "end", error: null, through: first, reply: expect.stringMatching(/juniper/i) });

    epoch.send("Write a long story about a tree.", "now", "user");
    await until("delta");
    await epoch.interrupt();
    const last = epoch.send("Reply with exactly CEDAR.", "now", "user");
    let end: EngineEvent | undefined;
    do { end = (await until("end")).at(-1); } while (end?.kind === "end" && end.through < last);
    expect(end).toMatchObject({ kind: "end", error: null, through: last, reply: expect.stringContaining("CEDAR") });
  } finally {
    epoch.close();
    try { if (session) await codex.deleteSession(session, cwd); }
    finally { fs.rmSync(cwd, { recursive: true, force: true }); }
  }
}, 180_000);

real("the hub shows a Codex tool approval and delivers the user's denial", async () => {
  const { serveHub } = await import("./src/hub.ts");
  const { TestClient } = await import("./test/client.ts");
  const { Epochs } = await import("./src/epochs.ts");
  const { storeDir } = await import("./src/config.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "membr-codex-hub-"));
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ agents: { default: { chat: { engine: "codex", model: "default" } } } }));
  const hub = serveHub({ dir, port: 0 });
  let client: Awaited<ReturnType<typeof TestClient.connect>> | undefined;
  const store = storeDir(dir, "default");
  try {
    client = await TestClient.connect(hub.server.url.href.replace("http:", "ws:") + "ws", { token: hub.token });
    await client.wait("ready");
    const catalog = await client.wait("state", 0, e => (e.state.models?.length ?? 0) > 1, 60_000);
    expect(catalog.state.pick?.model).toBe("default");
    client.act({ type: "act", act: "say", id: "approve-test", text: "Test the membr tell tool by calling it with name paper and message CHECK. If it is denied, reply DENIED. Do not use other tools." });
    const ask = await client.wait("ask", 0, e => e.tool.includes("tell"), 60_000);
    client.act({ type: "act", act: "answer", id: "deny-test", approval: ask.id, choice: "deny" });
    const echo = await client.wait("entry", 0, e => e.entry.kind === "echo" && e.entry.text.includes("allow"), 60_000);
    expect(JSON.parse(echo.entry.text).error).toBe(true);
    await client.wait("entry", 0, e => e.entry.kind === "unii" && /denied/i.test(e.entry.text), 60_000);
  } finally {
    client?.close();
    await hub.close();
    try {
      for (const record of Object.values(new Epochs(store).list)) {
        if (record.engine === "codex") await codex.deleteSession(record.session, record.cwd);
      }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
}, 180_000);
