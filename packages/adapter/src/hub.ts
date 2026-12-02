import { act, createModel, hear, type Model } from "@membr/core";
import type { Act, Answer, Entry, Event, Read, State } from "@membr/protocol";
import { openLink, type Link, type Target } from "../../term/src/socket.ts";
import { newId } from "../../term/src/session.ts";
import { closedBy, type ClosedBy } from "./feed.ts";
import { RequestError } from "./wire.ts";

type Reply = Extract<Event, { type: "answer" | "read" | "when" | "error" }>;
type Pending = { message: Act | Read; resolve(reply: Reply): void; reject(error: RequestError): void; timer: ReturnType<typeof setTimeout> };
export type Ask = { id: string; tool: string; input: Record<string, unknown> };
// The log of one subagent, whole, kept up to date by the hub's live entries while it runs or a thread follows it.
export type Log = { entries: Entry[]; loaded: boolean; holders: number; loading: Promise<void>; failure: RequestError | null };

// The longest a request waits for its reply, which covers a hub that went away and came back.
export const REPLY_LIMIT = 30_000;
const CLOSED_KEPT = 200;

function end(parts: Array<{ l: number; i: number }>): number {
  return parts.reduce((last, part) => Math.max(last, (part.i + 1) * 2 ** part.l), 0);
}

// The adapter's one WebSocket to the hub and what the hub last said: how many entries the log holds, the state, the open
// approvals and the subagent logs. A follow reads these and is told when any changes; it never sees the events.
export class Hub {
  status: "connecting" | "ready" | "down" | "refused" = "connecting";
  count = 0;
  state: State | null = null;
  readonly asks = new Map<string, Ask>();
  // How each approval that closed was settled, for the answer that arrives too late and for a follow that was away.
  readonly closed = new Map<string, ClosedBy>();
  readonly logs = new Map<string, Log>();
  private why = "";
  private url = "";
  private model: Model = createModel();
  private readonly answers = new Set<string>();
  private readonly seen = new Set<string>();
  private readonly pending = new Map<string, Pending>();
  private readonly waiting = new Set<{ resolve(): void; reject(error: RequestError): void; timer: ReturnType<typeof setTimeout> }>();
  private readonly listeners = new Set<() => void>();
  private readonly link: Link;

  constructor(options: { target: () => Target; delays?: number[] }) {
    this.link = openLink({
      kind: "adapter",
      delays: options.delays,
      accessRefused: "The hub refused the adapter: its token is missing or wrong.",
      target: () => { const target = options.target(); this.url = target.url; return target; },
    }, {
      connecting: () => { this.status = "connecting"; this.model = hear(this.model, { type: "connecting" }); this.seen.clear(); },
      event: (event) => this.hear(event),
      offline: (reason) => this.lost("down", reason ?? `the hub at ${this.url} is not reachable`),
      refused: (reason) => this.lost("refused", reason),
    });
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  // Waits for the hub while it connects, and fails at once while it is down.
  ready(): Promise<void> {
    if (this.status === "ready") return Promise.resolve();
    if (this.status !== "connecting") return Promise.reject(new RequestError("unavailable", this.why));
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: setTimeout(() => { this.waiting.delete(waiter); reject(new RequestError("unavailable", `the hub at ${this.url} did not answer`)); }, REPLY_LIMIT) };
      this.waiting.add(waiter);
    });
  }

  // The log entries from `from` up to but not including `before`, at most MAX_ENTRIES_READ of them.
  async entries(from: number, before: number): Promise<Entry[]> {
    if (before <= from) return [];
    const reply = await this.request({ type: "read", id: newId(), read: "entries", from, before });
    return this.read(reply).entries;
  }

  // Holds the log of a subagent for a thread follow: it is read once, then kept current until `release`.
  async hold(name: string): Promise<Log> {
    const log = this.track(name);
    log.holders++;
    await log.loading;
    if (log.failure) { this.release(name); throw log.failure; }
    return log;
  }

  release(name: string): void {
    const log = this.logs.get(name);
    if (!log) return;
    log.holders--;
    this.prune();
  }

  // Answers an open approval for the chat: "won", or why another answer or a close came first.
  async answer(approval: string, choice: Extract<Act, { act: "answer" }>["choice"]): Promise<"won" | "answered" | "stale" | "unknown"> {
    if (!this.asks.has(approval)) return this.refusal(approval);
    const id = newId();
    this.answers.add(id);
    const reply = await this.request({ type: "act", id, act: "answer", approval, choice });
    if (reply.type === "answer" && reply.ok) return "won";
    return this.refusal(approval);
  }

  // Gives text to the agent the way its own input box would. Resolves with the index of the user entry it became, or null.
  async say(text: string): Promise<number | null> {
    await this.ready();
    const id = newId();
    const before = this.model;
    const result = act(before, { type: "send", id, text });
    // The screen commands (/fold, /tree) only change what a client draws, and the adapter draws nothing.
    this.model = { ...result.model, folded: before.folded, page: before.page, reads: new Map([...result.model.reads].filter(([, read]) => read.read === "when")) };
    const messages = [...result.acts, ...result.reads.filter((read) => read.read === "when")];
    if (!messages.length) throw new RequestError("invalid", result.model.error ?? result.model.info ?? `${text.trim().split(/\s/, 1)[0]} has no effect here`);
    const replies = await Promise.all(messages.map((message) => this.request(message)));
    let index: number | null = null;
    for (const reply of replies) {
      if (reply.type === "error") throw new RequestError("failed", reply.reason);
      if (reply.type === "answer" && !reply.ok) throw new RequestError("failed", reply.reason);
      if (reply.type === "answer" && result.acts.find((message) => message.id === reply.id)?.act === "say") index = reply.entry;
      if (reply.type === "when") await this.save();
    }
    return index;
  }

  close(): void {
    this.link.close();
    for (const waiter of this.waiting) { clearTimeout(waiter.timer); waiter.reject(new RequestError("unavailable", "the adapter is closing")); }
    this.waiting.clear();
    for (const [id, pending] of this.pending) { clearTimeout(pending.timer); this.pending.delete(id); pending.reject(new RequestError("unavailable", "the adapter is closing")); }
  }

  // One /schedule request: once the hub has read the time, the schedule is saved with no further step.
  private async save(): Promise<void> {
    const result = act(this.model, { type: "schedule-save", id: newId() });
    this.model = result.model;
    const replies = await Promise.all(result.acts.map((message) => this.request(message)));
    for (const reply of replies) if (reply.type === "answer" && !reply.ok) throw new RequestError("failed", reply.reason);
  }

  private read(reply: Reply): Extract<Event, { type: "read" }> {
    if (reply.type === "error") throw new RequestError("failed", reply.reason);
    if (reply.type !== "read") throw new RequestError("failed", "the hub answered with the wrong event");
    if (reply.error) throw new RequestError("failed", reply.error);
    return reply;
  }

  private refusal(approval: string): "answered" | "stale" | "unknown" {
    const by = this.closed.get(approval);
    return by === undefined ? "unknown" : by === "chat" || by === "terminal" ? "answered" : "stale";
  }

  // A message goes out at once when the hub is ready, and again after each reconnect until its reply comes: the hub
  // answers a repeated act id with the first answer, so a resend cannot do the act twice.
  private request(message: Act | Read): Promise<Reply> {
    if (this.status === "down" || this.status === "refused") return Promise.reject(new RequestError("unavailable", this.why));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(message.id); reject(new RequestError("unavailable", `the hub at ${this.url} did not answer`)); }, REPLY_LIMIT);
      this.pending.set(message.id, { message, resolve, reject, timer });
      if (this.status === "ready") this.link.send(message);
    });
  }

  private settle(id: string, reply: Reply): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(id);
    pending.resolve(reply);
  }

  private lost(status: "down" | "refused", reason: string): void {
    if (this.status === "refused") return;
    this.status = status;
    this.why = reason;
    this.model = hear(this.model, status === "refused" ? { type: "refused", reason } : { type: "offline" });
    for (const waiter of this.waiting) { clearTimeout(waiter.timer); waiter.reject(new RequestError("unavailable", reason)); }
    this.waiting.clear();
    if (status === "refused") for (const [id, pending] of this.pending) { clearTimeout(pending.timer); this.pending.delete(id); pending.reject(new RequestError("unavailable", reason)); }
    this.notify();
  }

  private notify(): void { for (const listener of this.listeners) listener(); }

  private hear(event: Event): void {
    switch (event.type) {
      case "ask":
      case "approval":
        this.asks.set(event.id, event);
        this.seen.add(event.id);
        break;
      case "ask-closed":
        if (this.asks.delete(event.id)) this.rememberClosed(event.id, closedBy(event.by, this.answers));
        break;
      case "view": this.count = end(event.parts); break;
      case "entry": this.count = Math.max(this.count, event.entry.i + 1); break;
      case "state": this.state = event.state; this.model = hear(this.model, event); this.prune(); for (const name of event.state.subagents) this.track(name); break;
      case "subagent-entry": this.append(event.name, event.entry); break;
      case "answer": case "read": case "when": case "error":
        this.model = hear(this.model, event);
        if (event.id !== null) this.settle(event.id, event);
        break;
      case "skills": case "schedules": this.model = hear(this.model, event); break;
      case "refused": this.lost("refused", event.reason); return;
      case "ready":
        this.status = "ready";
        this.model = hear(this.model, event);
        // An approval that the hub did not send again closed while the adapter was away: nobody can say how.
        for (const id of [...this.asks.keys()]) if (!this.seen.has(id)) { this.asks.delete(id); this.rememberClosed(id, "interrupt"); }
        for (const [name, log] of this.logs) if (log.loaded || log.failure) this.reload(name, log);
        for (const { message } of this.pending.values()) this.link.send(message);
        for (const waiter of this.waiting) { clearTimeout(waiter.timer); waiter.resolve(); }
        this.waiting.clear();
        break;
      default: return;
    }
    this.notify();
  }

  private rememberClosed(id: string, by: ClosedBy): void {
    this.closed.set(id, by);
    for (const old of [...this.closed.keys()].slice(0, Math.max(0, this.closed.size - CLOSED_KEPT))) this.closed.delete(old);
  }

  private track(name: string): Log {
    let log = this.logs.get(name);
    if (!log) {
      log = { entries: [], loaded: false, holders: 0, loading: Promise.resolve(), failure: null };
      this.logs.set(name, log);
      this.reload(name, log);
    }
    return log;
  }

  private reload(name: string, log: Log): void {
    log.loaded = false;
    log.loading = (async () => {
      try {
        const reply = this.read(await this.request({ type: "read", id: newId(), read: "subagent", name }));
        log.entries = reply.entries;
        log.loaded = true;
        log.failure = null;
      } catch (error) { log.failure = error instanceof RequestError ? error : new RequestError("failed", String(error)); }
      this.notify();
    })();
  }

  // The hub sends an entry that was logged before it answered a read ahead of the answer, so the read already holds it.
  // An entry that skips ahead of the log means a gap, and the log is read again.
  private append(name: string, entry: Entry): void {
    const log = this.logs.get(name);
    if (!log?.loaded) return;
    if (entry.i < log.entries.length) log.entries[entry.i] = entry;
    else if (entry.i === log.entries.length) log.entries.push(entry);
    else this.reload(name, log);
  }

  // A log is kept while its subagent runs or a thread follows it.
  private prune(): void {
    const running = new Set(this.state?.subagents ?? []);
    for (const [name, log] of this.logs) if (log.holders <= 0 && !running.has(name)) this.logs.delete(name);
  }
}
