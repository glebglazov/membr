import { MAX_ENTRIES_READ, type Entry } from "@membr/protocol";
import { activityOf, approvalItem, convert, statusOf, type FeedEntry, type FeedStatus, type Item } from "./feed.ts";
import type { Hub } from "./hub.ts";
import { RequestError } from "./wire.ts";

// Entries after a range that a spawn call in it may need, to find the result that names its threads.
const LOOKAHEAD = 20;
// The longest a spawn call at the end of the log waits for its result before its threads are read from its input.
export const HOLD = 2000;

// The index of the last user entry before `index`, or -1: the opener of the turn that `index` is in.
export async function openerBefore(hub: Hub, index: number): Promise<number> {
  for (let end = index; end > 0;) {
    const from = Math.max(0, end - MAX_ENTRIES_READ);
    const user = (await hub.entries(from, end)).findLast((entry) => entry.kind === "user");
    if (user) return user.i;
    end = from;
  }
  return -1;
}

// The entries `from` to `to`, both included, of the conversation, as the feed sends them.
export async function conversationEntries(hub: Hub, from: number, to: number): Promise<FeedEntry[]> {
  const before = Math.min(to + 1, hub.count);
  if (before <= from) return [];
  const opener = await openerBefore(hub, from);
  const entries = [...await hub.entries(from, before), ...await hub.entries(before, Math.min(hub.count, before + LOOKAHEAD))];
  return convert(entries, opener, { limit: before - from }).items.flatMap((item) => "entry" in item ? [item.entry] : []);
}

export function threadEntries(log: readonly Entry[], from: number, to: number): FeedEntry[] {
  const opener = log.slice(0, from).findLast((entry) => entry.kind === "user")?.i ?? -1;
  return convert(log.slice(from), opener, { limit: Math.max(0, Math.min(to + 1, log.length) - from) }).items.flatMap((item) => "entry" in item ? [item.entry] : []);
}

// One follow of the feed. It holds the index of the next entry to send, and sends from the hub's log until it has
// caught up, so that the first sync, a live entry and a reconnect take the same path: a kick, and a read of what is new.
export abstract class Follow {
  protected next = 0;
  private opener = -1;
  private announced = 0;
  private headKey: string | null = null;
  private started = false;
  private running = false;
  private dirty = false;
  private closed = false;
  private holdSince: number | null = null;
  private holdTimer: ReturnType<typeof setTimeout> | null = null;
  private unsubscribe: (() => void) | null = null;

  constructor(protected readonly hub: Hub, private readonly id: string, private readonly emit: (item: Item) => void, private readonly fail: (error: RequestError) => void) {}

  protected abstract total(): number;
  protected abstract fetch(from: number, before: number): Promise<Entry[]>;
  protected abstract opening(first: number): Promise<number>;
  protected abstract status(): FeedStatus | null;
  protected approvals(): string[] { return []; }
  // What the follow reports each time the hub changes, after the entries: the head, and for a conversation its approvals and the activity of subagents.
  protected report(): void { this.head(); }

  // Sends the head and the last `count` entries, or the entries after `after`, then follows the log.
  async open(after: number | null, count: number): Promise<void> {
    await this.hub.ready();
    const total = this.total();
    const first = after !== null && after < total ? Math.max(after + 1, total - count) : Math.max(0, total - count);
    this.opener = await this.opening(first);
    if (this.closed) return;
    this.next = first;
    this.announced = total;
    this.started = true;
    this.unsubscribe = this.hub.subscribe(() => this.kick());
    this.kick();
  }

  kick(): void {
    this.dirty = true;
    if (!this.running) void this.run();
  }

  close(): void {
    this.closed = true;
    this.unsubscribe?.();
    this.release();
    this.stop();
  }

  protected stop(): void {}

  protected send(item: Item): void { if (!this.closed) this.emit(item); }

  protected head(): void {
    const approvals = this.approvals();
    const status = this.status();
    const key = JSON.stringify([status, approvals]);
    if (key === this.headKey) return;
    this.headKey = key;
    this.announced = Math.max(this.announced, this.next);
    this.send({ head: { id: this.id, count: this.announced, status, approvals } });
  }

  private async run(): Promise<void> {
    this.running = true;
    try {
      while (this.dirty && !this.closed) {
        this.dirty = false;
        if (this.hub.status === "ready" && this.started) await this.step();
      }
    } catch (error) {
      // The hub going away is not the end of a follow: the next ready kicks it again.
      if (!(error instanceof RequestError && error.code === "unavailable") && !this.closed) { this.closed = true; this.fail(error instanceof RequestError ? error : new RequestError("failed", String(error))); }
    } finally { this.running = false; }
  }

  private async step(): Promise<void> {
    const first = this.headKey === null;
    if (first) this.head();
    for (let target = this.total(); this.next < target && !this.closed; target = this.total()) {
      const entries = await this.fetch(this.next, Math.min(target, this.next + MAX_ENTRIES_READ));
      if (!entries.length || entries[0].i !== this.next) break;
      // The last entries of a full window only help a spawn call before them find its result. At the end of the log,
      // a call that has no result yet waits for it.
      const end = this.next + entries.length >= target;
      const limit = end ? entries.length : Math.max(1, entries.length - LOOKAHEAD);
      const waiting = end && (this.holdSince === null || Date.now() - this.holdSince < HOLD);
      const { items, used, opener } = convert(entries, this.opener, { limit, held: waiting });
      for (const item of items) this.send(item);
      this.opener = opener;
      if (used > 0) this.next = entries[used - 1].i + 1;
      if (used < limit) { this.hold(); break; }
      this.release();
    }
    this.report();
  }

  // A spawn call at the end of the log waits for its result, which names its threads. The next entry or the timer reads again.
  private hold(): void {
    this.holdSince ??= Date.now();
    this.holdTimer ??= setTimeout(() => { this.holdTimer = null; this.kick(); }, HOLD);
  }

  private release(): void {
    this.holdSince = null;
    if (this.holdTimer) clearTimeout(this.holdTimer);
    this.holdTimer = null;
  }
}

export class ConversationFollow extends Follow {
  private readonly shown = new Set<string>();
  private readonly activity = new Map<string, string>();

  protected total(): number { return this.hub.count; }
  protected fetch(from: number, before: number): Promise<Entry[]> { return this.hub.entries(from, before); }
  protected opening(first: number): Promise<number> { return openerBefore(this.hub, first); }
  protected status(): FeedStatus | null { return statusOf(this.hub.state); }
  protected approvals(): string[] { return [...this.hub.asks.keys()]; }

  protected override report(): void {
    for (const id of [...this.shown]) {
      if (this.hub.asks.has(id)) continue;
      this.shown.delete(id);
      this.send({ approval_closed: { id, by: this.hub.closed.get(id) ?? "interrupt" } });
    }
    this.head();
    for (const ask of this.hub.asks.values()) {
      if (this.shown.has(ask.id)) continue;
      this.shown.add(ask.id);
      this.send(approvalItem(ask));
    }
    const running = new Set(this.hub.state?.subagents ?? []);
    for (const name of this.activity.keys()) if (!running.has(name)) this.activity.delete(name);
    for (const name of running) {
      const log = this.hub.logs.get(name);
      if (!log?.loaded) continue;
      const activity = activityOf(name, log.entries);
      const key = JSON.stringify(activity);
      if (this.activity.get(name) === key) continue;
      this.activity.set(name, key);
      this.send({ thread_activity: activity });
    }
  }
}

export class ThreadFollow extends Follow {
  constructor(hub: Hub, private readonly name: string, emit: (item: Item) => void, fail: (error: RequestError) => void) {
    super(hub, name, emit, fail);
  }

  override async open(after: number | null, count: number): Promise<void> {
    await this.hub.hold(this.name);
    try { await super.open(after, count); }
    catch (error) { this.stop(); throw error; }
  }

  private entries(): readonly Entry[] { return this.hub.logs.get(this.name)?.entries ?? []; }
  protected total(): number { return this.entries().length; }
  protected async fetch(from: number, before: number): Promise<Entry[]> { return this.entries().slice(from, before); }
  protected async opening(first: number): Promise<number> { return this.entries().slice(0, first).findLast((entry) => entry.kind === "user")?.i ?? -1; }
  protected status(): FeedStatus | null { return this.hub.state?.subagents.includes(this.name) ? "working" : "done"; }
  protected override stop(): void { this.hub.release(this.name); }
}
