// Muxify's requests to the adapter, one JSON object a line: an `id` and the one key that names the request.
type Code = "unsupported" | "invalid" | "unavailable" | "failed";

export class RequestError extends Error {
  constructor(readonly code: Code, message: string) { super(message); }
}

export type Call =
  | { verb: "follow"; after: number | null; count: number; thread: string | null }
  | { verb: "unfollow"; follow: number }
  | { verb: "entries"; from: number; to: number; thread: string | null }
  | { verb: "answer"; approval: string; option: string | null }
  | { verb: "say"; text: string };

type Parsed = { id: number; call: Call } | { id: number | null; error: RequestError };

function invalid(what: string): never { throw new RequestError("invalid", what); }
function object(value: unknown, what: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalid(`${what} must be an object`);
  return value as Record<string, unknown>;
}
function integer(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) invalid(`${what} must be a whole number, 0 or more`);
  return value as number;
}
function text(value: unknown, what: string): string {
  if (typeof value !== "string") invalid(`${what} must be a string`);
  return value as string;
}
function optional<T>(value: unknown, parse: (value: unknown) => T): T | null { return value === undefined || value === null ? null : parse(value); }

const VERBS: Record<string, (body: Record<string, unknown>) => Call> = {
  follow: (body) => ({ verb: "follow", after: optional(body.after, (v) => integer(v, "after")), count: optional(body.count, (v) => integer(v, "count")) ?? 200, thread: optional(body.thread, (v) => text(v, "thread")) }),
  unfollow: (body) => ({ verb: "unfollow", follow: integer(body.follow, "follow") }),
  entries: (body) => ({ verb: "entries", from: integer(body.from, "from"), to: integer(body.to, "to"), thread: optional(body.thread, (v) => text(v, "thread")) }),
  answer: (body) => ({ verb: "answer", approval: text(body.approval, "approval"), option: optional(body.option, (v) => text(v, "option")) }),
  say: (body) => ({ verb: "say", text: text(body.text, "text") }),
};

export function parseRequest(line: string): Parsed {
  let value: unknown;
  try { value = JSON.parse(line); } catch { return { id: null, error: new RequestError("invalid", "the line is not JSON") }; }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return { id: null, error: new RequestError("invalid", "the line is not an object") };
  const message = value as Record<string, unknown>;
  if (typeof message.id !== "number" || !Number.isSafeInteger(message.id)) return { id: null, error: new RequestError("invalid", "the request has no id") };
  const id = message.id;
  const verb = Object.keys(message).find((key) => key !== "id");
  if (verb === undefined || !Object.hasOwn(VERBS, verb)) return { id, error: new RequestError("unsupported", `the adapter takes no ${verb ?? "empty"} request`) };
  try { return { id, call: VERBS[verb](object(message[verb], verb)) }; }
  catch (error) { return { id, error: error instanceof RequestError ? error : new RequestError("invalid", String(error)) }; }
}
