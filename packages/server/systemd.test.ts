import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { serviceLabel, serviceSpec } from "./src/service.ts";
import { systemd, unitName, unitText, type SystemdHost } from "./src/systemd.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

function temp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "membr-systemd-"));
  dirs.push(dir);
  return dir;
}

// A systemctl that keeps the facts the commands act on: whether the unit is enabled and whether it runs.
function fakeHost(unitsDir: string, linger = true) {
  const calls: string[] = [];
  const state = { enabled: false, active: false };
  const host: SystemdHost = {
    unitsDir,
    linger: () => linger,
    systemctl: (args) => {
      calls.push(args.join(" "));
      const verb = args[0];
      if (verb === "daemon-reload") return { status: 0, output: "" };
      if (verb === "is-enabled") return { status: state.enabled ? 0 : 1, output: "" };
      if (verb === "is-active") return { status: state.active ? 0 : 3, output: state.active ? "active" : "inactive" };
      if (verb === "enable") { state.enabled = true; return { status: 0, output: "" }; }
      if (verb === "start" || verb === "restart") { state.active = true; return { status: 0, output: "" }; }
      if (verb === "disable") { state.enabled = false; state.active = false; return { status: 0, output: "" }; }
      return { status: 1, output: "unknown" };
    },
  };
  return { host, calls, state };
}

const spec = (dir: string, env: Record<string, string> = { PATH: "/usr/bin" }) => serviceSpec({ dir, env, execPath: "/usr/local/bin/membr", entry: null });

test("the unit runs membr server run with the passed variables, the log and a restart after a failure", () => {
  const unit = unitText(serviceSpec({
    dir: "/data",
    env: { PATH: "/opt/bin:/usr/bin", MEMBR_DIR: "/data", HOME: "/h" },
    execPath: "/opt/bun",
    entry: "/repo/packages/server/src/main.ts",
  }));
  expect(unit).toBe(`[Unit]
Description=membr server ${serviceLabel("/data")}
StartLimitIntervalSec=0

[Service]
ExecStart="/opt/bun" "/repo/packages/server/src/main.ts" "server" "run"
WorkingDirectory=/data
Environment="PATH=/opt/bin:/usr/bin"
Environment="MEMBR_DIR=/data"
StandardOutput=append:/data/serve.log
StandardError=append:/data/serve.log
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
`);
});

test("the unit escapes specifiers, quotes and dollars", () => {
  const unit = unitText(serviceSpec({ dir: "/d%a", env: { PATH: `/a"b\\c$d%e` }, execPath: "/x$y", entry: null }));
  expect(unit).toContain(`ExecStart="/x$$y" "server" "run"`);
  expect(unit).toContain(`Environment="PATH=/a\\"b\\\\c$d%%e"`);
  expect(unit).toContain("WorkingDirectory=/d%%a\n");
  expect(unit).toContain("StandardOutput=append:/d%%a/serve.log\n");
});

test("a first start writes the unit, reloads systemd, enables the unit and starts it", () => {
  const dir = temp();
  const { host, calls, state } = fakeHost(path.join(dir, "units"));
  const name = unitName(serviceLabel(dir));
  systemd(host).start(spec(dir));
  expect(calls).toEqual(["daemon-reload", `is-enabled --quiet ${name}`, `enable ${name}`, `restart ${name}`]);
  expect(state).toEqual({ enabled: true, active: true });
  expect(fs.readFileSync(path.join(dir, "units", name), "utf8")).toBe(unitText(spec(dir)));
});

test("an unchanged unit is started, not replaced, and a changed one restarts", () => {
  const dir = temp();
  const { host, calls } = fakeHost(path.join(dir, "units"));
  const name = unitName(serviceLabel(dir));
  systemd(host).start(spec(dir));
  calls.length = 0;
  systemd(host).start(spec(dir));
  expect(calls).toEqual([`is-enabled --quiet ${name}`, `start ${name}`]);
  calls.length = 0;
  systemd(host).start(spec(dir, { PATH: "/opt/bin:/usr/bin" }));
  expect(calls).toEqual(["daemon-reload", `is-enabled --quiet ${name}`, `restart ${name}`]);
});

test("remove disables and stops the unit and deletes it, and does nothing when there is none", () => {
  const dir = temp();
  const { host, calls, state } = fakeHost(path.join(dir, "units"));
  const name = unitName(serviceLabel(dir));
  expect(systemd(host).remove(serviceLabel(dir))).toBe(false);
  expect(calls).toEqual([]);
  systemd(host).start(spec(dir));
  calls.length = 0;
  expect(systemd(host).remove(serviceLabel(dir))).toBe(true);
  expect(calls).toEqual([`disable --now ${name}`, "daemon-reload"]);
  expect(state).toEqual({ enabled: false, active: false });
  expect(fs.existsSync(path.join(dir, "units", name))).toBe(false);
});

test("the status line names the unit, its state and its file, and says when logout stops it", () => {
  const dir = temp();
  const label = serviceLabel(dir), name = unitName(label), file = path.join(dir, "units", name);
  const lingering = fakeHost(path.join(dir, "units"));
  expect(systemd(lingering.host).describe(label)).toBe(`systemd user unit ${name} inactive, unit file ${file} (not installed)`);
  systemd(lingering.host).start(spec(dir));
  expect(systemd(lingering.host).describe(label)).toBe(`systemd user unit ${name} active, unit file ${file}`);
  const other = fakeHost(path.join(dir, "units"), false);
  expect(systemd(other.host).describe(label)).toBe(`systemd user unit ${name} inactive, unit file ${file}. It stops when you log out: loginctl enable-linger keeps it running`);
});
