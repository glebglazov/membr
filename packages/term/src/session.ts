import { act, createModel, hear, type Input, type Model } from "@membr/core";
import { openLink } from "./socket.ts";

export type Session = {
  model(): Model;
  subscribe(listener: () => void): () => void;
  input(value: Input): void;
  close(): void;
};

export type SessionOptions = {
  url: string;
  token: string | null;
  // Wait before reconnect attempt n, the last value repeating. The attempt counter resets on `ready`.
  delays?: number[];
};

export function newId(): string {
  return [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

// The socket adapter. It owns the connection lifecycle and the current Model, and nothing about the screen.
export function connectSession(options: SessionOptions): Session {
  const listeners = new Set<() => void>();
  let model = createModel();

  const change = (next: Model) => { model = next; for (const listener of listeners) listener(); };

  function input(value: Input) {
    const result = act(model, value);
    change(result.model);
    for (const message of [...result.acts, ...result.reads]) link.send(message);
  }

  const link = openLink({
    kind: "term",
    target: () => ({ url: options.url, token: options.token }),
    delays: options.delays,
    accessRefused: "Access refused. Pass --token with the token that membr serve printed.",
  }, {
    connecting: () => change(hear(model, { type: "connecting" })),
    event(event) {
      change(hear(model, event));
      if (event.type === "ready") input({ type: "flush" });
      else if (event.type === "view") input({ type: "reads" });
      else if (event.type === "when") input({ type: "schedule-save", id: newId() });
    },
    offline: () => change(hear(model, { type: "offline" })),
    refused: (reason) => change(hear(model, { type: "refused", reason })),
  });

  return {
    model: () => model,
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    input,
    close: () => link.close(),
  };
}
