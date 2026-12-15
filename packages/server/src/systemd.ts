import fs from "node:fs";
import path from "node:path";
import type { ServiceSpec, Supervisor } from "./service.ts";

// The Linux counterpart of the launchd agent: a systemd user unit per base directory, in the user's own manager.

export type Systemctl = (args: string[]) => { status: number; output: string };
// linger says whether the user's manager runs with no session open, so that schedules fire after logout too.
export type SystemdHost = Readonly<{ systemctl: Systemctl; unitsDir: string; linger: () => boolean }>;

// null when there is no systemd user manager to talk to, such as in a container or over SSH with no session bus.
export function realSystemdHost(env: Readonly<Record<string, string | undefined>>): SystemdHost | null {
  const systemctl: Systemctl = (args) => {
    try {
      const proc = Bun.spawnSync(["systemctl", "--user", ...args], { stdout: "pipe", stderr: "pipe" });
      return { status: proc.exitCode ?? 1, output: (proc.stdout.toString() + proc.stderr.toString()).trim() };
    } catch (error) { return { status: 127, output: String(error) }; }
  };
  if (systemctl(["show-environment"]).status !== 0) return null;
  const config = env.XDG_CONFIG_HOME || path.join(env.HOME ?? "", ".config");
  const user = env.USER ?? env.LOGNAME ?? "";
  return { systemctl, unitsDir: path.join(config, "systemd", "user"), linger: () => user !== "" && fs.existsSync(path.join("/var/lib/systemd/linger", user)) };
}

export const unitName = (label: string) => `${label}.service`;
export const unitPath = (host: SystemdHost, label: string) => path.join(host.unitsDir, unitName(label));

// systemd expands % specifiers everywhere, and $ in ExecStart; a quoted word takes C escapes.
const specifiers = (text: string) => text.replace(/%/g, "%%");
const quoted = (text: string) => `"${specifiers(text).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;
const argument = (text: string) => quoted(text).replace(/\$/g, "$$$$");

// Restart=on-failure is launchd's KeepAlive SuccessfulExit false: a crash, a kill and a held lock (exit 1) restart
// the server, and the exit 0 after the SIGTERM of systemctl stop does not. With no start limit it keeps trying, as
// launchd does, until `make run` lets go of the base directory or Tailscale comes up after login.
export function unitText(spec: ServiceSpec): string {
  return [
    "[Unit]",
    `Description=membr server ${spec.label}`,
    "StartLimitIntervalSec=0",
    "",
    "[Service]",
    `ExecStart=${spec.program.map(argument).join(" ")}`,
    `WorkingDirectory=${specifiers(spec.workingDirectory)}`,
    ...Object.entries(spec.env).map(([key, value]) => `Environment=${quoted(`${key}=${value}`)}`),
    `StandardOutput=append:${specifiers(spec.logPath)}`,
    `StandardError=append:${specifiers(spec.logPath)}`,
    "Restart=on-failure",
    "RestartSec=10",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

function systemctl(host: SystemdHost, args: string[]): void {
  const out = host.systemctl(args);
  if (out.status !== 0) throw new Error(`systemctl --user ${args.join(" ")} failed: ${out.output}`);
}

export function systemd(host: SystemdHost): Supervisor {
  return {
    // Converges on "this unit is enabled and its server runs". A changed unit replaces the running one; an unchanged
    // one that waits to restart starts at once. Enabled, it starts with the user's manager at the next login too.
    start(spec) {
      const file = unitPath(host, spec.label), name = unitName(spec.label);
      const text = unitText(spec);
      const changed = !fs.existsSync(file) || fs.readFileSync(file, "utf8") !== text;
      if (changed) {
        fs.mkdirSync(host.unitsDir, { recursive: true });
        fs.writeFileSync(file, text);
        systemctl(host, ["daemon-reload"]);
      }
      if (host.systemctl(["is-enabled", "--quiet", name]).status !== 0) systemctl(host, ["enable", name]);
      systemctl(host, [changed ? "restart" : "start", name]);
    },
    // Without the unit, nothing starts the server at the next login either, so it stays stopped until membr runs.
    // systemctl stop waits until the server has exited.
    remove(label) {
      const file = unitPath(host, label), name = unitName(label);
      if (!fs.existsSync(file)) return false;
      systemctl(host, ["disable", "--now", name]);
      fs.rmSync(file, { force: true });
      systemctl(host, ["daemon-reload"]);
      return true;
    },
    describe(label) {
      const file = unitPath(host, label);
      const state = host.systemctl(["is-active", unitName(label)]).output || "unknown";
      const installed = fs.existsSync(file);
      const linger = installed && !host.linger() ? ". It stops when you log out: loginctl enable-linger keeps it running" : "";
      return `systemd user unit ${unitName(label)} ${state}, unit file ${file}${installed ? "" : " (not installed)"}${linger}`;
    },
  };
}
