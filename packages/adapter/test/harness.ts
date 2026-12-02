import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Clock } from "../../server/src/clock.ts";
import { serveHub } from "../../server/src/hub.ts";
import { Log } from "../../server/src/log.ts";
import { FakeEngine } from "../../server/test/engine.ts";
import { defaultStore, testConfig } from "../../server/test/config.ts";
import { runAdapter } from "../src/run.ts";

// A line of the adapter's output, as the JSON that Muxify reads.
export type Line = Record<string, any>;

// The real hub over a fake engine. `seed` writes the log before the hub starts, so a test begins with a long chat.
export function serve(engine = new FakeEngine(), where: { dir?: string; port?: number; seed?: (log: Log, store: string) => void; clock?: Clock } = {}) {
  const dir = where.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), "membr-adapter-"));
  if (where.seed) where.seed(new Log(defaultStore(dir)), defaultStore(dir));
  const hub = serveHub({ dir, port: where.port ?? 0, engine, clock: where.clock, config: () => testConfig(dir) });
  return {
    hub, dir, engine,
    target: () => ({ url: hub.server.url.href.replace("http:", "ws:") + "ws", token: hub.token }),
    remove() { fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

class Input implements AsyncIterable<string> {
  private readonly queue: string[] = [];
  private wake: (() => void) | null = null;
  private ended = false;
  push(line: string) { this.queue.push(line); this.wake?.(); }
  end() { this.ended = true; this.wake?.(); }
  async *[Symbol.asyncIterator]() {
    for (;;) {
      const line = this.queue.shift();
      if (line !== undefined) yield line;
      else if (this.ended) return;
      else await new Promise<void>((resolve) => { this.wake = resolve; });
    }
  }
}

// The real adapter on an in-memory stdin and stdout.
export function startAdapter(options: { target: () => { url: string; token: string | null }; delays?: number[] }) {
  const input = new Input();
  const output: Line[] = [];
  const watchers = new Set<() => void>();
  const stderr: string[] = [];
  const done = runAdapter({
    agent: "default", target: options.target, lines: input, delays: options.delays ?? [50],
    write: (line) => { output.push(JSON.parse(line)); for (const watcher of watchers) watcher(); },
    log: (line) => { stderr.push(line); },
  });
  return {
    output, stderr, done,
    request(id: number, body: object) { input.push(JSON.stringify({ id, ...body })); },
    raw(line: string) { input.push(line); },
    end() { input.end(); return done; },
    // The first line from `from` on that the predicate takes.
    wait(predicate: (line: Line) => boolean, from = 0, timeout = 3000): Promise<Line> {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { watchers.delete(check); reject(new Error(`Timed out. The adapter wrote ${JSON.stringify(output.slice(from))}`)); }, timeout);
        const check = () => {
          const line = output.slice(from).find(predicate);
          if (line) { clearTimeout(timer); watchers.delete(check); resolve(line); }
        };
        watchers.add(check);
        check();
      });
    },
    reply(id: number, from = 0) { return this.wait((line) => line.reply?.id === id, from); },
    // Everything that follow `id` sent, in order.
    items(id: number) { return output.filter((line) => line.of === id).map(({ of, ...item }) => item); },
  };
}

export async function settle(ms = 150) { await Bun.sleep(ms); }

export async function until(condition: () => boolean, timeout = 3000): Promise<void> {
  for (const start = Date.now(); !condition();) {
    if (Date.now() - start > timeout) throw new Error("Timed out");
    await Bun.sleep(10);
  }
}
