import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { z } from "zod";

const object = z.record(z.string(), z.unknown());
const envelope = z.object({
  id: z.union([z.number(), z.string()]).optional(),
  method: z.string().optional(),
  params: object.nullish(),
  result: object.optional(),
  error: z.object({ message: z.string() }).optional(),
});

type Reply = Record<string, unknown>;
type Handlers = {
  notification?(method: string, params: Reply): void;
  request?(method: string, params: Reply): Promise<unknown>;
  closed?(error: Error): void;
};

export class CodexRpc {
  private child;
  private pending = new Map<number, { resolve(value: Reply): void; reject(error: Error): void }>();
  private nextId = 1;
  private ready?: Promise<void>;
  private stopped?: Error;

  constructor(cwd: string, private handlers: Handlers = {}, catalog?: string) {
    this.child = spawn(process.env.MEMBR_CODEX_CLI ?? "codex", ["app-server", "--listen", "stdio://",
      ...(catalog ? ["-c", `model_catalog_json=${JSON.stringify(catalog)}`] : []),
    ], {
      cwd, env: { ...process.env, OPENAI_API_KEY: undefined, CODEX_API_KEY: undefined, TMUX_PANE: undefined },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let diagnostic = "";
    this.child.stderr.setEncoding("utf8").on("data", (data: string) => { diagnostic = (diagnostic + data).slice(-1500); });
    this.child.on("error", error => this.stop(error));
    this.child.stdin.on("error", error => this.stop(error));
    this.child.on("close", (code, signal) => this.stop(new Error(`Codex app-server exited (${signal ?? code}). ${diagnostic.trim()}`)));
    const lines = createInterface({ input: this.child.stdout });
    lines.on("line", line => {
      try { this.receive(envelope.parse(JSON.parse(line))); }
      catch (error) { this.stop(error instanceof Error ? error : new Error(String(error))); }
    });
  }

  async call(method: string, params: unknown): Promise<Reply> {
    this.ready ??= this.send("initialize", {
      clientInfo: { name: "membr", version: "1" },
      capabilities: { experimentalApi: true, requiredHumanApproval: true },
    }).then(() => this.write({ method: "initialized" }));
    await this.ready;
    return this.send(method, params);
  }

  close(): void { this.stop(new Error("Codex app-server closed.")); }

  private stop(error: Error) {
    if (this.stopped) return;
    this.stopped = error;
    this.child.stdin.destroy();
    this.child.kill();
    for (const { reject } of this.pending.values()) reject(error);
    this.pending.clear();
    this.handlers.closed?.(error);
  }

  private write(message: unknown) {
    if (this.stopped) throw this.stopped;
    this.child.stdin.write(JSON.stringify(message) + "\n");
  }

  private send(method: string, params: unknown): Promise<Reply> {
    if (this.stopped) return Promise.reject(this.stopped);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try { this.write({ id, method, params }); }
      catch (error) { this.pending.delete(id); reject(error); }
    });
  }

  private receive({ id, method, params, error, result }: z.infer<typeof envelope>) {
    if (method !== undefined) {
      if (id === undefined) this.handlers.notification?.(method, params ?? {});
      else void this.respond(id, method, params ?? {});
      return;
    }
    if (typeof id !== "number") return;
    const pending = this.pending.get(id);
    this.pending.delete(id);
    if (!pending) return;
    if (error || !result) pending.reject(new Error(error?.message ?? "Codex sent no result."));
    else pending.resolve(result);
  }

  private async respond(id: string | number, method: string, params: Reply) {
    let response: unknown;
    try {
      if (!this.handlers.request) throw new Error(`Unsupported Codex request: ${method}`);
      response = { id, result: await this.handlers.request(method, params) };
    } catch (error) {
      response = { id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } };
    }
    if (!this.stopped) this.write(response);
  }
}
