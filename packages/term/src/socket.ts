import { VERSION, parseEvent, type Act, type Event, type Hello, type Read } from "@membr/protocol";

export type Target = { url: string; token: string | null };

export type LinkOptions = {
  kind: Hello["kind"];
  // Read at each connection attempt, so a hub that moved is found again. It throws an Error that says why no hub can be reached.
  target: () => Target;
  // Wait before reconnect attempt n, the last value repeating. The attempt counter resets on `ready`.
  delays?: number[];
  // What the user reads when the hub closes the socket for a missing or wrong token.
  accessRefused: string;
};

export type LinkEvents = {
  connecting(): void;
  event(event: Event): void;
  // The socket is closed or could not open. A retry follows unless the link is refused or closed. `reason` is why there was no hub to try.
  offline(reason: string | null): void;
  // The hub will not take this client, so the link does not retry.
  refused(reason: string): void;
};

export type Link = {
  // False when the socket is not open: the message went nowhere.
  send(message: Act | Read): boolean;
  close(): void;
};

// One WebSocket to the hub that hellos, parses events and reconnects with a growing wait. What a client does with the
// events, and what it re-sends once `ready` comes back, is the caller's.
export function openLink(options: LinkOptions, events: LinkEvents): Link {
  const delays = options.delays ?? [1000, 2000, 4000, 8000];
  let socket: WebSocket | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;
  let closed = false;
  let refused = false;

  function again(reason: string | null) {
    events.offline(reason);
    if (closed || refused) return;
    timer = setTimeout(connect, delays[Math.min(attempt++, delays.length - 1)]);
  }

  function connect() {
    events.connecting();
    let target: Target;
    try { target = options.target(); }
    catch (error) { again(error instanceof Error ? error.message : String(error)); return; }
    const current = new WebSocket(target.url);
    socket = current;
    current.onopen = () => current.send(JSON.stringify({ type: "hello", version: VERSION, kind: options.kind, device: null, token: target.token }));
    current.onmessage = (message) => {
      if (socket !== current) return;
      try {
        const event = parseEvent(JSON.parse(String(message.data)));
        if (event.type === "refused") refused = true;
        if (event.type === "ready") attempt = 0;
        events.event(event);
      } catch {
        refused = true;
        events.refused("The server sent an invalid response.");
        current.close();
      }
    };
    current.onclose = (event) => {
      if (socket !== current) return;
      socket = null;
      if (event.code === 1008 && !refused) {
        refused = true;
        events.refused(options.accessRefused);
        return;
      }
      again(null);
    };
  }

  connect();
  return {
    send(message) {
      if (socket?.readyState !== WebSocket.OPEN) return false;
      socket.send(JSON.stringify(message));
      return true;
    },
    close() {
      closed = true;
      if (timer) clearTimeout(timer);
      socket?.close();
    },
  };
}
