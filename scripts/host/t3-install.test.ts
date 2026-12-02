// @effect-diagnostics nodeBuiltinImport:off - Drives the real host installer against fake systemd tools.
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { afterEach, describe, expect, it } from "vite-plus/test";

const script = NodePath.resolve(import.meta.dirname, "t3-install.sh");
const roots: Array<string> = [];

/**
 * A home with a running and a staged release, a database with `running` runs in flight, and logging
 * fakes of systemctl, systemd-run, curl and sleep; each sleep advances the clock file. Marker files
 * in the home steer the fakes, as each test names them.
 */
function host(input: { running: number; startedMinutesAgo: number; drains: boolean }) {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-host-install-"));
  roots.push(home);
  const bin = NodePath.join(home, "bin");
  const calls = NodePath.join(home, "calls.log");
  const clock = NodePath.join(home, "clock");
  const db = NodePath.join(home, ".t3/userdata/statev2.sqlite");
  const now = 1_800_000_000;
  NodeFS.mkdirSync(bin);
  NodeFS.mkdirSync(NodePath.dirname(db), { recursive: true });
  for (const [dir, tag] of [
    [".t3-server", "runtime-v1"],
    [".t3-server.new", "runtime-v2"],
  ] as const) {
    NodeFS.mkdirSync(NodePath.join(home, dir));
    NodeFS.writeFileSync(NodePath.join(home, dir, "RELEASE"), `${tag}\n`);
  }
  NodeFS.writeFileSync(clock, `${now}\n`);
  const database = new NodeSqlite.DatabaseSync(db);
  database.exec(
    "CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, status TEXT NOT NULL)",
  );
  const insert = database.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?)");
  for (let index = 0; index < input.running; index++) insert.run(`run-${index}`, "running");
  insert.run("run-done", "completed");
  database.close();

  const fake = (name: string, body: string) =>
    NodeFS.writeFileSync(
      NodePath.join(bin, name),
      `#!/bin/sh\necho "${name} $*" >> '${calls}'\n${body}\n`,
      { mode: 0o755 },
    );
  const started = NodePath.join(home, "started");
  NodeFS.writeFileSync(started, `${now - input.startedMinutesAgo * 60}\n`);
  fake(
    "systemctl",
    `case "$*" in
  *"show t3code -p ActiveEnterTimestamp --value"*) echo "@$(cat '${started}')" ;;
  *"start t3code"*) cp '${clock}' '${started}' ;;
  *"is-active --quiet t3-apply-release"*) [ -e '${home}/applier-waiting' ] ;;
esac`,
  );
  fake(
    "systemd-run",
    `[ -e '${home}/systemd-run-refuses' ] || exit 0
touch '${home}/applier-waiting'
echo "Failed to start transient service unit: Unit t3-apply-release.service was already loaded" >&2
exit 1`,
  );
  fake(
    "curl",
    `if [ -e '${home}/swap-v3-in-probe' ]; then
  rm '${home}/swap-v3-in-probe'
  mkdir '${home}/.t3-server.new' && echo runtime-v3 > '${home}/.t3-server.new/RELEASE'
  sh '${script}' swap runtime-v3 || exit 1
fi
printf 200`,
  );
  const drain = NodePath.join(home, "drain.cjs");
  NodeFS.writeFileSync(
    drain,
    `const { DatabaseSync } = require("node:sqlite");
new DatabaseSync(process.argv[2]).exec(
  "UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = " +
    "(SELECT run_id FROM orchestration_v2_projection_runs WHERE status = 'running' LIMIT 1)",
);`,
  );
  fake(
    "sleep",
    `echo $(( $(cat '${clock}') + $1 )) > '${clock}'
${input.drains ? `'${process.execPath}' '${drain}' '${db}' 2>/dev/null` : ""}
[ -e '${home}/unit-exiting' ] && rm -f '${home}/unit-exiting' '${home}/applier-waiting'
exit 0`,
  );

  const run = (args: ReadonlyArray<string>, env: Record<string, string> = {}) =>
    NodeChildProcess.spawnSync("sh", [script, ...args], {
      env: {
        ...process.env,
        HOME: home,
        T3CODE_HOME: NodePath.join(home, ".t3"),
        PATH: `${bin}:${process.env.PATH}`,
        T3_NODE: process.execPath,
        T3_INSTALL_SLEEP: NodePath.join(bin, "sleep"),
        T3_INSTALL_CLOCK: clock,
        ...env,
      },
      encoding: "utf8",
    });
  const read = (path: string) => {
    try {
      return NodeFS.readFileSync(NodePath.join(home, path), "utf8");
    } catch {
      return "";
    }
  };
  const callLines = () => read("calls.log").split("\n").filter(Boolean);
  return { home, run, read, callLines };
}

afterEach(() => {
  for (const root of roots.splice(0)) NodeFS.rmSync(root, { recursive: true, force: true });
});

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("t3-install.sh", () => {
  it("swap queues the staged release for one waiting restart and stops nothing", () => {
    const box = host({ running: 30, startedMinutesAgo: 5, drains: false });
    const swapped = box.run(["swap", "runtime-v2"]);

    expect(swapped.status, swapped.stderr).toBe(0);
    const calls = box.callLines();
    expect(calls.some((line) => line.startsWith("systemctl --user stop"))).toBe(false);
    expect(calls).toContainEqual(
      expect.stringMatching(/^systemd-run .*--unit=t3-apply-release .* apply$/),
    );
    expect(box.read(".t3-server/RELEASE")).toBe("runtime-v1\n");
    expect(box.read("t3-maint/deploy.log")).toContain(
      "runtime-v2 queued for the next quiet restart",
    );
  });

  it("a release swapped while a restart waits rides along with it", () => {
    const box = host({ running: 30, startedMinutesAgo: 5, drains: false });
    NodeFS.writeFileSync(NodePath.join(box.home, "applier-waiting"), "");
    NodeFS.mkdirSync(NodePath.join(box.home, "t3-maint"));
    NodeFS.writeFileSync(NodePath.join(box.home, "t3-maint/restart-armed"), "");
    const swapped = box.run(["swap", "runtime-v2"]);

    expect(swapped.status, swapped.stderr).toBe(0);
    expect(box.callLines().some((line) => line.startsWith("systemd-run"))).toBe(false);
    expect(box.read("t3-maint/deploy.log")).toContain("the waiting restart takes it");
  });

  it("a release swapped while the restart waits for readiness is applied next", () => {
    const box = host({ running: 0, startedMinutesAgo: 600, drains: false });
    NodeFS.writeFileSync(NodePath.join(box.home, "applier-waiting"), "");
    NodeFS.writeFileSync(NodePath.join(box.home, "swap-v3-in-probe"), "");
    const applied = box.run(["apply"], { T3_RESTART_SPACING_MIN: "2" });

    expect(applied.status, applied.stderr).toBe(0);
    const log = box.read("t3-maint/deploy.log");
    expect(log).toContain("runtime-v3 queued: the waiting restart takes it");
    expect(log).toContain("runtime-v2 ready");
    expect(log).toContain("runtime-v3 ready");
    expect(box.read(".t3-server/RELEASE")).toBe("runtime-v3\n");
    expect(box.read(".t3-server.prev/RELEASE")).toBe("runtime-v2\n");
    // The second restart still keeps its spacing from the first.
    const calls = box.callLines();
    const stops = calls.flatMap((line, index) =>
      line === "systemctl --user stop t3code" ? [index] : [],
    );
    expect(stops).toHaveLength(2);
    expect(calls.slice(stops[0], stops[1]).filter((line) => line === "sleep 60")).toHaveLength(2);
    expect(NodeFS.existsSync(NodePath.join(box.home, "t3-maint/restart-armed"))).toBe(false);
  });

  it("swap starts a new restart once one that already disarmed has exited", () => {
    const box = host({ running: 0, startedMinutesAgo: 600, drains: false });
    NodeFS.writeFileSync(NodePath.join(box.home, "applier-waiting"), "");
    NodeFS.writeFileSync(NodePath.join(box.home, "unit-exiting"), "");
    const swapped = box.run(["swap", "runtime-v2"]);

    expect(swapped.status, swapped.stderr).toBe(0);
    const calls = box.callLines();
    expect(calls).toContain("sleep 1");
    expect(calls).toContainEqual(expect.stringMatching(/^systemd-run .*--unit=t3-apply-release/));
    expect(box.read("t3-maint/deploy.log")).toContain(
      "runtime-v2 queued for the next quiet restart",
    );
  });

  it("a swap that races another to start the restart reports it queued", () => {
    const box = host({ running: 0, startedMinutesAgo: 600, drains: false });
    NodeFS.writeFileSync(NodePath.join(box.home, "systemd-run-refuses"), "");
    const swapped = box.run(["swap", "runtime-v2"]);

    expect(swapped.status, swapped.stderr).toBe(0);
    expect(box.read("t3-maint/deploy.log")).toContain(
      "runtime-v2 queued: a restart is already pending",
    );
  });

  it("a waiting restart that finds the release already taken exits without a readiness claim", () => {
    const box = host({ running: 0, startedMinutesAgo: 600, drains: false });
    NodeFS.rmSync(NodePath.join(box.home, ".t3-server.new"), { recursive: true });
    const applied = box.run(["apply"]);

    expect(applied.status, applied.stderr).toBe(0);
    const log = box.read("t3-maint/deploy.log");
    expect(log).toContain("nothing staged to restart onto");
    expect(log).not.toContain("ready");
    expect(box.callLines().some((line) => line.startsWith("curl"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(box.home, "t3-maint/restart-armed"))).toBe(false);
  });

  it("swap refuses a release that was not staged", () => {
    const box = host({ running: 0, startedMinutesAgo: 600, drains: false });
    expect(box.run(["swap", "runtime-v9"]).status).toBe(1);
    expect(box.callLines().some((line) => line.startsWith("systemd-run"))).toBe(false);
  });

  it("apply waits out the spacing and for a quiet minute, then restarts onto the staged release", () => {
    const box = host({ running: 20, startedMinutesAgo: 115, drains: true });
    const applied = box.run(["apply"], { T3_RESTART_SPACING_MIN: "120", T3_QUIET_RUNS: "12" });

    expect(applied.status, applied.stderr).toBe(0);
    const calls = box.callLines();
    const stop = calls.indexOf("systemctl --user stop t3code");
    // Five minutes of spacing, then three more until twelve runs are left in flight.
    expect(calls.slice(0, stop).filter((line) => line === "sleep 60")).toHaveLength(8);
    expect(calls.slice(stop)).toContain("systemctl --user start t3code");
    expect(box.read(".t3-server/RELEASE")).toBe("runtime-v2\n");
    expect(box.read(".t3-server.prev/RELEASE")).toBe("runtime-v1\n");
    expect(NodeFS.existsSync(NodePath.join(box.home, ".t3-server.new"))).toBe(false);
    expect(box.read("t3-maint/deploy.log")).toContain("restarting with 12 runs in flight");
    expect(box.read("t3-maint/deploy.log")).toContain("runtime-v2 ready");
  });

  it("apply restarts when its window runs out, however busy the server is", () => {
    const box = host({ running: 20, startedMinutesAgo: 600, drains: false });
    const applied = box.run(["apply"], { T3_QUIET_WINDOW_MIN: "2", T3_QUIET_RUNS: "0" });

    expect(applied.status, applied.stderr).toBe(0);
    const calls = box.callLines();
    const stop = calls.indexOf("systemctl --user stop t3code");
    expect(calls.slice(0, stop).filter((line) => line === "sleep 60")).toHaveLength(2);
    expect(box.read("t3-maint/deploy.log")).toContain("restarting with 20 runs in flight");
  });

  it("apply --now restarts at once", () => {
    const box = host({ running: 20, startedMinutesAgo: 1, drains: false });
    const applied = box.run(["apply", "--now"]);

    expect(applied.status, applied.stderr).toBe(0);
    expect(box.callLines()[0]).toBe("systemctl --user stop t3code");
    expect(box.read(".t3-server/RELEASE")).toBe("runtime-v2\n");
  });

  it("apply with nothing staged leaves the server running", () => {
    const box = host({ running: 0, startedMinutesAgo: 600, drains: false });
    NodeFS.rmSync(NodePath.join(box.home, ".t3-server.new"), { recursive: true });
    const applied = box.run(["apply", "--now"]);

    expect(applied.status, applied.stderr).toBe(0);
    expect(box.callLines().some((line) => line.includes("stop t3code"))).toBe(false);
    expect(box.read("t3-maint/deploy.log")).toContain("nothing staged to restart onto");
    expect(box.read("t3-maint/deploy.log")).not.toContain("ready");
  });
});
