import { MAX_ENTRIES_READ } from "@membr/protocol";
import type { Target } from "../../term/src/socket.ts";
import { AGENT, type Item } from "./feed.ts";
import { ConversationFollow, ThreadFollow, conversationEntries, threadEntries, type Follow } from "./follow.ts";
import { Hub } from "./hub.ts";
import { RequestError, parseRequest, type Call } from "./wire.ts";

const PROTOCOL = 1;
const VERBS = ["say", "answer", "threads"];
const CHOICES = ["once", "always", "deny"] as const;
// How long the adapter finishes the open requests after its input ends. Muxify waits 5 s for the exit before SIGTERM.
export const DRAIN = 4000;

export type AdapterOptions = {
  // The membr agent whose conversation this adapter serves: Muxify's conversation id.
  agent: string;
  target: () => Target;
  // The request lines, which end when Muxify closes the input.
  lines: AsyncIterable<string>;
  write(line: string): void;
  // Plain lines for stderr, which Muxify keeps and quotes when the adapter fails.
  log?(line: string): void;
  delays?: number[];
};

// Splits a byte stream into lines, the way Muxify frames its requests.
export async function* readLines(stream: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true });
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      yield buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
    }
  }
  if (buffer) yield buffer;
}

// Muxify's Chat Adapter protocol for a membr agent: it reads requests as lines, follows the agent through the hub, and
// writes items and replies as lines. It returns when the input ends.
export async function runAdapter(options: AdapterOptions): Promise<void> {
  const log = options.log ?? (() => {});
  const hub = new Hub({ target: options.target, delays: options.delays });
  const follows = new Map<number, Follow>();
  const out = (value: object) => options.write(JSON.stringify(value));
  const reply = (id: number, body: object = {}) => out({ reply: { id, ...body } });
  const failure = (id: number, error: RequestError) => reply(id, { error: { code: error.code, message: error.message } });

  let status: Hub["status"] = "connecting";
  const note = () => { if (hub.status !== status) { status = hub.status; log(`membr adapter: the hub is ${status}`); } };
  hub.subscribe(note);
  note();

  async function follow(id: number, call: Extract<Call, { verb: "follow" }>): Promise<void> {
    const emit = (item: Item) => out({ of: id, ...item });
    const fail = (error: RequestError) => { follows.delete(id); started.close(); failure(id, error); };
    const started = call.thread === null ? new ConversationFollow(hub, options.agent, emit, fail) : new ThreadFollow(hub, call.thread, emit, fail);
    follows.set(id, started);
    try { await started.open(call.after, call.count); }
    catch (error) { follows.delete(id); started.close(); throw error; }
  }

  async function entries(call: Extract<Call, { verb: "entries" }>) {
    if (call.to < call.from || call.to - call.from + 1 > MAX_ENTRIES_READ) throw new RequestError("invalid", `ask for 1 to ${MAX_ENTRIES_READ} entries, from the first to the last`);
    if (call.thread === null) { await hub.ready(); return await conversationEntries(hub, call.from, call.to); }
    const log = await hub.hold(call.thread);
    try { return threadEntries(log.entries, call.from, call.to); }
    finally { hub.release(call.thread); }
  }

  async function handle(id: number, call: Call): Promise<void> {
    switch (call.verb) {
      case "follow": return await follow(id, call);
      case "unfollow": {
        const followed = follows.get(call.follow);
        follows.delete(call.follow);
        followed?.close();
        if (followed) reply(call.follow);
        return reply(id);
      }
      case "entries": return reply(id, { entries: await entries(call) });
      case "answer": {
        const choice = CHOICES.find((option) => option === call.option);
        if (!choice) throw new RequestError("invalid", `an approval takes the option ${CHOICES.join(", ")}`);
        const result = await hub.answer(call.approval, choice);
        return reply(id, result === "won" ? {} : { refusal: result });
      }
      case "say": {
        const index = await hub.say(call.text);
        return reply(id, index === null ? {} : { index });
      }
    }
  }

  out({ hello: { protocol: PROTOCOL, agent: AGENT, verbs: VERBS } });
  const open = new Set<Promise<void>>();
  for await (const line of options.lines) {
    if (!line.trim()) continue;
    const parsed = parseRequest(line);
    if ("error" in parsed) {
      if (parsed.id === null) log(`membr adapter: ignored a line: ${parsed.error.message}`);
      else failure(parsed.id, parsed.error);
      continue;
    }
    const { id, call } = parsed;
    const running: Promise<void> = handle(id, call).catch((error) => {
      if (error instanceof RequestError) failure(id, error);
      else { log(`membr adapter: request ${id} failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`); failure(id, new RequestError("failed", error instanceof Error ? error.message : String(error))); }
    }).finally(() => { open.delete(running); });
    open.add(running);
  }
  // Muxify closes the input when nothing is open, but a script can close it at once and still want its replies.
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([Promise.allSettled([...open]), new Promise((resolve) => { timer = setTimeout(resolve, DRAIN); })]);
  clearTimeout(timer);
  for (const followed of follows.values()) followed.close();
  hub.close();
}
