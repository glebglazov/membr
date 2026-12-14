import { afterEach, expect, test } from "bun:test";
import { markPane } from "../src/muxify.ts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

// A throwaway tmux server, so the test never touches the user's Panes.
function tmuxServer(serverPID?: string): { env: Record<string, string>; options(): Record<string, string>; run(...args: string[]): unknown } {
  const name = `membr-test-${process.pid}-${Math.random().toString(36).slice(2)}`;
  const run = (...args: string[]) => Bun.spawnSync(["tmux", "-L", name, "-f", "/dev/null", ...args], { stdout: "pipe", stderr: "pipe" });
  run("new-session", "-d", "-s", "t");
  cleanups.push(() => run("kill-server"));
  const pane = run("display", "-p", "-t", "t", "#{pane_id}").stdout.toString().trim();
  const socket = run("display", "-p", "#{socket_path}").stdout.toString().trim();
  const pid = serverPID ?? run("display", "-p", "#{pid}").stdout.toString().trim();
  return {
    run,
    env: { ...process.env as Record<string, string>, TMUX: `${socket},${pid},0`, TMUX_PANE: pane },
    options() {
      const lines = run("show-options", "-p", "-t", pane).stdout.toString().split("\n").filter((line) => line.startsWith("@muxify"));
      const names = lines.map((line) => line.slice(0, line.indexOf(" ")));
      return Object.fromEntries(names.map((name) => [name, run("show-options", "-p", "-v", "-t", pane, name).stdout.toString().replace(/\n$/, "")]));
    },
  };
}

async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 300; i++) { if (check()) return; await Bun.sleep(10); }
  throw new Error(`Timed out waiting for ${what}`);
}

test.skipIf(Bun.which("tmux") === null)("a terminal chat marks its Pane as the Agent membr with its conversation and status, and clears the marks when it closes", async () => {
  const server = tmuxServer();
  const marks = markPane({ agent: "research", env: server.env, pid: 4242, adapter: ["/opt/bun", "/opt/membr/main.ts", "adapter"] });
  marks.status(null);
  marks.status("working");
  marks.status("blocked");

  await until(() => server.options()["@muxify_agent_status"] === "blocked", "the blocked status");
  expect(server.options()).toEqual({
    "@muxify_agent": "membr",
    "@muxify_agent_conversation": "research",
    "@muxify_agent_adapter": '["/opt/bun","/opt/membr/main.ts","adapter"]',
    "@muxify_agent_status": "blocked",
    "@muxify_resume_command": "membr research",
    "@muxify_resume_pid": "4242",
  });

  await marks.close();
  expect(server.options()).toEqual({});
});

test.skipIf(Bun.which("tmux") === null)("a terminal chat of an older server on the same socket leaves the Pane of another Agent alone", async () => {
  // A new server took the socket path, and the Pane id in TMUX_PANE now names another Agent's Pane.
  const server = tmuxServer("1");
  server.run("set", "-p", "-t", server.env.TMUX_PANE, "@muxify_agent", "claude", ";", "set", "-p", "-t", server.env.TMUX_PANE, "@muxify_agent_conversation", "other");
  const marks = markPane({ agent: "research", env: server.env, pid: 4242, adapter: ["/opt/bun", "/opt/membr/main.ts", "adapter"] });
  marks.status("working");
  await marks.close();
  expect(server.options()).toEqual({ "@muxify_agent": "claude", "@muxify_agent_conversation": "other" });
});
