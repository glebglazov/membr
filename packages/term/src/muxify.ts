import type { ChatStatus } from "@membr/protocol";

export type PaneMarks = {
  // Writes the status when it differs from the last one. null is no status, and writes nothing.
  status(status: ChatStatus | null): void;
  // Removes every mark and resolves when tmux has taken it.
  close(): Promise<void>;
};

// A command that hangs must not keep the terminal from closing.
const TIMEOUT = 10_000;

// This very program, as absolute paths: a Host Server that SSH starts can have a PATH without membr or bun on it.
const ADAPTER = [process.execPath, Bun.main, "adapter"];

// Marks this terminal's tmux Pane so that Muxify shows it as the Agent membr. The Adapter is this program's
// `adapter` command, and Muxify adds the conversation, the agent's name, as its last argument, so Muxify's Chat View
// reads the same chat. The Resume Command lets Muxify's Reopen start the chat again while this process leads the
// Pane. Outside tmux it does nothing.
export function markPane({ agent, env = process.env, pid = process.pid, adapter = ADAPTER }: { agent: string; env?: Readonly<Record<string, string | undefined>>; pid?: number; adapter?: readonly string[] }): PaneMarks {
  const pane = env.TMUX_PANE;
  if (!pane) return { status() {}, close: () => Promise.resolve() };
  // $TMUX is "socket,server pid,session". A new server can take the socket path while the old server still runs this
  // terminal, and there TMUX_PANE names another Agent's Pane. So each change goes only to the server that started this
  // terminal. Without a pid in $TMUX there is nothing to compare, and the change goes on.
  const fields = (env.TMUX ?? "").split(",");
  const server = fields.length >= 3 ? fields[fields.length - 2] : "";
  const ours = async () => {
    if (server === "") return true;
    const read = Bun.spawn(["tmux", "display", "-p", "-t", pane, "#{pid}"], { env, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: TIMEOUT });
    return (await new Response(read.stdout).text()).trim() === server;
  };
  let queue = Promise.resolve();
  // One tmux call for each change, with its commands split by ";", so Muxify never reads half of it.
  const tmux = (commands: string[][]) => {
    const args = commands.flatMap((command, index) => index === 0 ? command : [";", ...command]);
    queue = queue.then(async () => {
      try { if (await ours()) await Bun.spawn(["tmux", ...args], { env, stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: TIMEOUT }).exited; } catch {}
    });
  };
  const set = (option: string, value: string) => ["set", "-p", "-t", pane, option, value];
  const unset = (option: string) => ["set", "-p", "-u", "-t", pane, option];
  const agentMarks = [set("@muxify_agent", "membr"), set("@muxify_agent_conversation", agent), set("@muxify_agent_adapter", JSON.stringify(adapter))];

  // No turn has run yet, so the status stays unset.
  tmux([...agentMarks, set("@muxify_resume_command", `membr ${agent}`), set("@muxify_resume_pid", String(pid))]);
  let last: ChatStatus | null | undefined;
  return {
    status(status) {
      if (status === last) return;
      last = status;
      if (status !== null) tmux([...agentMarks, set("@muxify_agent_status", status)]);
    },
    close() {
      tmux(["@muxify_agent", "@muxify_agent_conversation", "@muxify_agent_adapter", "@muxify_agent_status", "@muxify_resume_command", "@muxify_resume_pid"].map(unset));
      return queue;
    },
  };
}
