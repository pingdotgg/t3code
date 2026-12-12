// oxlint-disable effecttsgo/node-builtin-import -- Drives the real host installer against fake systemd and launchd tools.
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
  *"start t3code"*)
    if [ -e '${home}/start-drops-prev' ]; then rm '${home}/start-drops-prev'; rm -rf '${home}/.t3-server.prev'; exit 1; fi
    if [ -e '${home}/start-fails-on' ] && [ "$(cat '${home}/.t3-server/RELEASE')" = "$(cat '${home}/start-fails-on')" ]; then exit 1; fi
    cp '${clock}' '${started}'
    echo "up $(cat '${home}/.t3-server/RELEASE')" >> '${home}/up.log' ;;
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

  // The next mv into $HOME/<contents of mv-fails-into> fails, as on a full disk; later ones work.
  fake(
    "mv",
    `if [ -e '${home}/mv-fails-into' ] && [ "$2" = '${home}'/"$(cat '${home}/mv-fails-into')" ]; then rm '${home}/mv-fails-into'; exit 1; fi
exec /bin/mv "$@"`,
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
  const touch = (path: string, contents = "") =>
    NodeFS.writeFileSync(NodePath.join(home, path), contents);
  return { home, run, read, touch, callLines };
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

  it("a start that fails puts the old release back and starts it", () => {
    const box = host({ running: 0, startedMinutesAgo: 600, drains: false });
    box.touch("start-fails-on", "runtime-v2\n");
    const applied = box.run(["apply", "--now"]);

    expect(applied.status).not.toBe(0);
    expect(box.read(".t3-server/RELEASE")).toBe("runtime-v1\n");
    expect(box.read("up.log")).toBe("up runtime-v1\n");
    expect(box.read("t3-maint/deploy.log")).toContain(
      "runtime-v2 failed: rolled back to runtime-v1",
    );
    expect(box.read("t3-maint/deploy.log")).not.toContain("runtime-v2 started");
    expect(box.callLines().some((line) => line.startsWith("curl"))).toBe(false);
  });

  it("a start that fails with no earlier release keeps the new one and tries it again", () => {
    const box = host({ running: 0, startedMinutesAgo: 600, drains: false });
    box.touch("start-drops-prev", "");
    const applied = box.run(["apply", "--now"]);

    expect(applied.status, applied.stderr).toBe(0);
    expect(box.read(".t3-server/RELEASE")).toBe("runtime-v2\n");
    expect(box.read("up.log")).toBe("up runtime-v2\n");
    expect(box.read("t3-maint/deploy.log")).toContain("runtime-v2 started on a second try");
  });

  it.each([".t3-server.prev", ".t3-server"])(
    "a move into %s that fails after the stop still starts the server",
    (into) => {
      const box = host({ running: 0, startedMinutesAgo: 600, drains: false });
      box.touch("mv-fails-into", into);
      const applied = box.run(["apply", "--now"]);

      expect(applied.status).not.toBe(0);
      expect(box.read(".t3-server/RELEASE")).toBe("runtime-v1\n");
      expect(box.read("up.log")).toBe("up runtime-v1\n");
      expect(box.read("t3-maint/deploy.log")).toContain("runtime-v2 failed: stopped early");
    },
  );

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

/**
 * The same, for macOS: a home with the launchd agent's plist, and logging fakes of launchctl, ps,
 * curl, npm and sleep. The fake launchctl keeps the state of two jobs in marker files: the server
 * (`host-loaded`) and the waiting restart (`applier-loaded`, and `applier-waiting` while it runs).
 * Nothing here reaches the real launchd.
 */
const hostLabel = "com.test.t3-host";
const applierLabel = "com.test.t3-apply-release";

function macHost(input: { running: number; startedMinutesAgo: number; drains: boolean }) {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-mac-install-"));
  roots.push(home);
  const bin = NodePath.join(home, "bin");
  const calls = NodePath.join(home, "calls.log");
  const clock = NodePath.join(home, "clock");
  const base = NodePath.join(home, ".t3-host");
  const db = NodePath.join(base, "userdata/statev2.sqlite");
  const hostPlist = NodePath.join(home, `Library/LaunchAgents/${hostLabel}.plist`);
  const now = 1_800_000_000;
  NodeFS.mkdirSync(bin);
  NodeFS.mkdirSync(NodePath.dirname(db), { recursive: true });
  NodeFS.mkdirSync(NodePath.dirname(hostPlist), { recursive: true });
  NodeFS.writeFileSync(hostPlist, "<plist/>");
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
  NodeFS.writeFileSync(NodePath.join(home, "host-loaded"), "");
  // launchctl <verb> <target> [plist]: the target is gui/<uid>/<label> or the gui/<uid> domain.
  fake(
    "launchctl",
    `verb=$1
case "$verb $2" in
  "print gui/"*"/${hostLabel}")
    [ -e '${home}/host-loaded' ] || exit 113
    printf '%s/%s = {\\n\\tstate = running\\n\\tpid = 4242\\n}\\n' gui ${hostLabel} ;;
  "print gui/"*"/${applierLabel}")
    [ -e '${home}/applier-loaded' ] || exit 113
    if [ -e '${home}/applier-state' ]; then printf '\\tstate = %s\\n' "$(cat '${home}/applier-state')"
    elif [ -e '${home}/applier-waiting' ]; then echo "	state = running"; else echo "	state = not running"; fi ;;
  "bootout gui/"*"/${hostLabel}")
    [ ! -e '${home}/host-tree' ] || kill -9 "$(cat '${home}/host-tree')" 2>/dev/null
    rm -f '${home}/host-loaded' ;;
  "bootout gui/"*"/${applierLabel}")
    rm -f '${home}/applier-loaded' '${home}/applier-waiting' ;;
  "bootstrap gui/"*)
    case "$3" in
      */${hostLabel}.plist)
        [ ! -e '${home}/host-loaded' ] || exit 5
        [ ! -e '${home}/bootstrap-host-busy' ] || { rm '${home}/bootstrap-host-busy'; exit 5; }
        if [ -e '${home}/start-fails-on' ] && [ "$(cat '${home}/.t3-server/RELEASE')" = "$(cat '${home}/start-fails-on')" ]; then exit 5; fi
        touch '${home}/host-loaded'
        cp '${clock}' '${started}'
        echo "up $(cat '${home}/.t3-server/RELEASE')" >> '${home}/up.log' ;;
      */${applierLabel}.plist)
        if [ -e '${home}/bootstrap-refuses' ]; then touch '${home}/applier-loaded' '${home}/applier-waiting'; fi
        [ ! -e '${home}/applier-loaded' ] || { echo "Bootstrap failed: 5: Input/output error" >&2; exit 5; }
        touch '${home}/applier-loaded' '${home}/applier-waiting' ;;
      *) exit 64 ;;
    esac ;;
  *) echo "unexpected launchctl $*" >&2; exit 64 ;;
esac`,
  );
  fake(
    "ps",
    `e=$(( $(cat '${clock}') - $(cat '${started}') ))
d=$((e / 86400)); h=$((e % 86400 / 3600)); m=$((e % 3600 / 60)); s=$((e % 60))
if [ $d -gt 0 ]; then printf '%d-%02d:%02d:%02d\\n' $d $h $m $s
elif [ $h -gt 0 ]; then printf '%d:%02d:%02d\\n' $h $m $s
else printf '%02d:%02d\\n' $m $s; fi`,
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

  // The next mv into $HOME/<contents of mv-fails-into> fails, as on a full disk; later ones work.
  fake(
    "mv",
    `if [ -e '${home}/mv-fails-into' ] && [ "$2" = '${home}'/"$(cat '${home}/mv-fails-into')" ]; then rm '${home}/mv-fails-into'; exit 1; fi
exec /bin/mv "$@"`,
  );

  const env = (extra: Record<string, string> = {}) => ({
    ...process.env,
    HOME: home,
    PATH: `${bin}:${process.env.PATH}`,
    T3_BASE_DIR: base,
    T3_SERVICE_LABEL: hostLabel,
    T3_APPLIER_LABEL: applierLabel,
    T3_NODE: process.execPath,
    T3_INSTALL_SLEEP: NodePath.join(bin, "sleep"),
    T3_INSTALL_CLOCK: clock,
    ...extra,
  });
  const run = (args: ReadonlyArray<string>, extra: Record<string, string> = {}) =>
    NodeChildProcess.spawnSync("sh", [script, ...args], { env: env(extra), encoding: "utf8" });
  const read = (path: string) => {
    try {
      return NodeFS.readFileSync(NodePath.join(home, path), "utf8");
    } catch {
      return "";
    }
  };
  const touch = (path: string, contents = "") =>
    NodeFS.writeFileSync(NodePath.join(home, path), contents);
  const callLines = () => read("calls.log").split("\n").filter(Boolean);
  const launchctlCalls = () =>
    callLines()
      .filter((line) => line.startsWith("launchctl ") && !line.startsWith("launchctl print"))
      .map((line) => line.replace(/gui\/\d+/g, "gui/UID"));
  return { home, bin, fake, run, env, read, touch, callLines, launchctlCalls };
}

describe.skipIf(HostProcess.Platform.defaultValue() !== "darwin")("t3-install.sh on macOS", () => {
  const armWaitingRestart = (box: ReturnType<typeof macHost>) => {
    box.touch("applier-loaded");
    box.touch("applier-waiting");
    NodeFS.mkdirSync(NodePath.join(box.home, "t3-maint"), { recursive: true });
    box.touch("t3-maint/restart-armed");
  };

  it("swap queues one restart in a launchd job of its own and stops nothing", () => {
    const box = macHost({ running: 30, startedMinutesAgo: 5, drains: false });
    const swapped = box.run(["swap", "runtime-v2"], {
      T3_RESTART_SPACING_MIN: "90",
      T3_QUIET_WINDOW_MIN: "45",
      T3_QUIET_RUNS: "7",
    });

    expect(swapped.status, swapped.stderr).toBe(0);
    const applierPlist = NodePath.join(box.home, `t3-maint/${applierLabel}.plist`);
    expect(box.launchctlCalls()).toEqual([`launchctl bootstrap gui/UID ${applierPlist}`]);
    expect(box.read(".t3-server/RELEASE")).toBe("runtime-v1\n");
    expect(box.read(".t3-server.new/RELEASE")).toBe("runtime-v2\n");
    expect(box.read("t3-maint/deploy.log")).toMatch(
      / runtime-v2 queued for the next quiet restart\n$/,
    );
    // The job is the installer's `apply`, started by launchd rather than by this process.
    const job = JSON.parse(
      NodeChildProcess.execFileSync("plutil", ["-convert", "json", "-o", "-", applierPlist], {
        encoding: "utf8",
      }),
    ) as {
      Label: string;
      ProgramArguments: Array<string>;
      RunAtLoad: boolean;
      KeepAlive?: unknown;
      EnvironmentVariables: Record<string, string>;
    };
    expect(job.Label).toBe(applierLabel);
    expect(job.ProgramArguments).toEqual(["/bin/sh", script, "apply"]);
    expect(job.RunAtLoad).toBe(true);
    expect(job.KeepAlive).toBeUndefined();
    expect(job.EnvironmentVariables).toMatchObject({
      HOME: box.home,
      T3_RESTART_SPACING_MIN: "90",
      T3_QUIET_WINDOW_MIN: "45",
      T3_QUIET_RUNS: "7",
      T3_BASE_DIR: NodePath.join(box.home, ".t3-host"),
    });
  });

  it("a restart never kills the shell that deployed", () => {
    const box = macHost({ running: 0, startedMinutesAgo: 600, drains: false });
    // Stopping the server kills this shell, as stopping it kills a chat's: the old swap did that
    // to itself before it could log.
    const chat = NodeChildProcess.spawnSync(
      "sh",
      [
        "-c",
        `echo $$ > '${box.home}/host-tree'; sh '${script}' swap runtime-v2; echo $? > '${box.home}/swap-status'`,
      ],
      { env: box.env(), encoding: "utf8" },
    );

    expect(chat.signal).toBeNull();
    expect(box.read("swap-status")).toBe("0\n");
    expect(box.launchctlCalls().some((line) => line.includes(`bootout gui/UID/${hostLabel}`))).toBe(
      false,
    );
    expect(box.read("t3-maint/deploy.log")).toContain(
      "runtime-v2 queued for the next quiet restart",
    );
  });

  it("a release swapped while a restart waits rides along with it", () => {
    const box = macHost({ running: 30, startedMinutesAgo: 5, drains: false });
    armWaitingRestart(box);
    const swapped = box.run(["swap", "runtime-v2"]);

    expect(swapped.status, swapped.stderr).toBe(0);
    expect(box.launchctlCalls()).toEqual([]);
    expect(box.read("t3-maint/deploy.log")).toContain("the waiting restart takes it");
  });

  it("releases staged close together share one restart", () => {
    const box = macHost({ running: 0, startedMinutesAgo: 600, drains: false });
    expect(box.run(["swap", "runtime-v2"]).status).toBe(0);
    // A newer release is staged over the one still waiting, and swapped.
    NodeFS.writeFileSync(NodePath.join(box.home, ".t3-server.new/RELEASE"), "runtime-v3\n");
    expect(box.run(["swap", "runtime-v3"]).status).toBe(0);
    const applied = box.run(["apply"]);

    expect(applied.status, applied.stderr).toBe(0);
    const calls = box.launchctlCalls();
    expect(
      calls.filter((line) => line.includes(`bootstrap gui/UID ${box.home}/t3-maint`)),
    ).toHaveLength(1);
    expect(calls.filter((line) => line === `launchctl bootout gui/UID/${hostLabel}`)).toHaveLength(
      1,
    );
    expect(box.read(".t3-server/RELEASE")).toBe("runtime-v3\n");
    expect(box.read(".t3-server.prev/RELEASE")).toBe("runtime-v1\n");
    const log = box.read("t3-maint/deploy.log");
    expect(log).toContain("runtime-v3 queued: the waiting restart takes it");
    expect(log).not.toContain("runtime-v2 stopping");
    expect(log).toContain("runtime-v3 ready");
  });

  it("swap starts a new restart once the last one has finished", () => {
    const box = macHost({ running: 0, startedMinutesAgo: 600, drains: false });
    // The finished job is still loaded under its label, which launchd refuses to load again.
    box.touch("applier-loaded");
    const swapped = box.run(["swap", "runtime-v2"]);

    expect(swapped.status, swapped.stderr).toBe(0);
    expect(box.launchctlCalls()).toEqual([
      `launchctl bootout gui/UID/${applierLabel}`,
      `launchctl bootstrap gui/UID ${box.home}/t3-maint/${applierLabel}.plist`,
    ]);
    expect(box.read("t3-maint/deploy.log")).toContain(
      "runtime-v2 queued for the next quiet restart",
    );
  });

  it("swap waits for a restart that has just disarmed to exit, then starts a new one", () => {
    const box = macHost({ running: 0, startedMinutesAgo: 600, drains: false });
    box.touch("applier-loaded");
    box.touch("applier-waiting");
    box.touch("unit-exiting");
    const swapped = box.run(["swap", "runtime-v2"]);

    expect(swapped.status, swapped.stderr).toBe(0);
    expect(box.callLines()).toContain("sleep 1");
    expect(box.launchctlCalls().at(-1)).toMatch(/^launchctl bootstrap gui\/UID .*\.plist$/);
    expect(box.read("t3-maint/deploy.log")).toContain(
      "runtime-v2 queued for the next quiet restart",
    );
  });

  it("a swap that races another to start the restart reports it queued", () => {
    const box = macHost({ running: 0, startedMinutesAgo: 600, drains: false });
    box.touch("bootstrap-refuses");
    const swapped = box.run(["swap", "runtime-v2"]);

    expect(swapped.status, swapped.stderr).toBe(0);
    expect(box.read("t3-maint/deploy.log")).toContain(
      "runtime-v2 queued: a restart is already pending",
    );
  });

  it("swap refuses a release that was not staged, or a server it could not start again", () => {
    const box = macHost({ running: 0, startedMinutesAgo: 600, drains: false });
    expect(box.run(["swap", "runtime-v9"]).status).toBe(1);
    NodeFS.rmSync(NodePath.join(box.home, `Library/LaunchAgents/${hostLabel}.plist`));
    expect(box.run(["swap", "runtime-v2"]).status).toBe(1);

    expect(box.launchctlCalls()).toEqual([]);
    expect(box.read("t3-maint/deploy.log")).toContain("runtime-v2 failed:");
  });

  it("apply waits out the spacing and for a quiet minute, then restarts onto the staged release", () => {
    const box = macHost({ running: 20, startedMinutesAgo: 115, drains: true });
    const applied = box.run(["apply"], { T3_RESTART_SPACING_MIN: "120", T3_QUIET_RUNS: "12" });

    expect(applied.status, applied.stderr).toBe(0);
    const calls = box.callLines();
    const stop = calls.indexOf(`launchctl bootout gui/${process.getuid?.()}/${hostLabel}`);
    expect(stop).toBeGreaterThan(-1);
    // Five minutes of spacing, then three more until twelve runs are left in flight.
    expect(calls.slice(0, stop).filter((line) => line === "sleep 60")).toHaveLength(8);
    expect(calls.slice(stop)).toContainEqual(
      expect.stringMatching(new RegExp(`^launchctl bootstrap gui/\\d+ .*${hostLabel}\\.plist$`)),
    );
    expect(box.read(".t3-server/RELEASE")).toBe("runtime-v2\n");
    expect(box.read(".t3-server.prev/RELEASE")).toBe("runtime-v1\n");
    expect(NodeFS.existsSync(NodePath.join(box.home, ".t3-server.new"))).toBe(false);
    const log = box.read("t3-maint/deploy.log");
    expect(log).toContain("restarting with 12 runs in flight");
    expect(log).toMatch(/runtime-v2 stopping\n.* runtime-v2 started\n.* runtime-v2 ready\n$/);
    expect(NodeFS.existsSync(NodePath.join(box.home, "t3-maint/restart-armed"))).toBe(false);
  });

  it("apply keeps its spacing from a server that has run for days", () => {
    const box = macHost({ running: 0, startedMinutesAgo: 3000, drains: false });
    const applied = box.run(["apply"]);

    expect(applied.status, applied.stderr).toBe(0);
    expect(box.callLines()).not.toContain("sleep 60");
    expect(box.read(".t3-server/RELEASE")).toBe("runtime-v2\n");
  });

  it("the spacing holds for a release swapped while the restart waits for readiness", () => {
    const box = macHost({ running: 0, startedMinutesAgo: 600, drains: false });
    box.touch("applier-loaded");
    box.touch("applier-waiting");
    box.touch("swap-v3-in-probe");
    const applied = box.run(["apply"], { T3_RESTART_SPACING_MIN: "2" });

    expect(applied.status, applied.stderr).toBe(0);
    const log = box.read("t3-maint/deploy.log");
    expect(log).toContain("runtime-v3 queued: the waiting restart takes it");
    expect(log).toContain("runtime-v2 ready");
    expect(log).toContain("runtime-v3 ready");
    expect(box.read(".t3-server/RELEASE")).toBe("runtime-v3\n");
    expect(box.read(".t3-server.prev/RELEASE")).toBe("runtime-v2\n");
    const calls = box.callLines();
    const stops = calls.flatMap((line, index) => (line.includes(`bootout gui/`) ? [index] : []));
    expect(stops).toHaveLength(2);
    expect(calls.slice(stops[0], stops[1]).filter((line) => line === "sleep 60")).toHaveLength(2);
    expect(NodeFS.existsSync(NodePath.join(box.home, "t3-maint/restart-armed"))).toBe(false);
  });

  it("apply restarts when its window runs out, however busy the server is", () => {
    const box = macHost({ running: 20, startedMinutesAgo: 600, drains: false });
    const applied = box.run(["apply"], { T3_QUIET_WINDOW_MIN: "2", T3_QUIET_RUNS: "0" });

    expect(applied.status, applied.stderr).toBe(0);
    const calls = box.callLines();
    const stop = calls.findIndex((line) => line.startsWith("launchctl bootout"));
    expect(calls.slice(0, stop).filter((line) => line === "sleep 60")).toHaveLength(2);
    expect(box.read("t3-maint/deploy.log")).toContain("restarting with 20 runs in flight");
  });

  it("apply waits for the old server to unload before it loads the new one", () => {
    const box = macHost({ running: 0, startedMinutesAgo: 600, drains: false });
    box.touch("bootstrap-host-busy");
    const applied = box.run(["apply", "--now"]);

    expect(applied.status, applied.stderr).toBe(0);
    expect(box.launchctlCalls().filter((line) => line.includes(`${hostLabel}.plist`))).toHaveLength(
      2,
    );
    expect(box.read("t3-maint/deploy.log")).toContain("runtime-v2 ready");
  });

  it("apply --now restarts at once", () => {
    const box = macHost({ running: 20, startedMinutesAgo: 1, drains: false });
    const applied = box.run(["apply", "--now"]);

    expect(applied.status, applied.stderr).toBe(0);
    expect(box.launchctlCalls()[0]).toMatch(new RegExp(`^launchctl bootout gui/UID/${hostLabel}$`));
    expect(box.read(".t3-server/RELEASE")).toBe("runtime-v2\n");
  });

  it("a start that fails puts the old release back and starts it", () => {
    const box = macHost({ running: 0, startedMinutesAgo: 600, drains: false });
    box.touch("start-fails-on", "runtime-v2\n");
    const applied = box.run(["apply", "--now"]);

    expect(applied.status).not.toBe(0);
    expect(box.read(".t3-server/RELEASE")).toBe("runtime-v1\n");
    expect(box.read("up.log")).toBe("up runtime-v1\n");
    expect(NodeFS.existsSync(NodePath.join(box.home, "host-loaded"))).toBe(true);
    expect(box.read("t3-maint/deploy.log")).toContain(
      "runtime-v2 failed: rolled back to runtime-v1",
    );
    expect(box.read("t3-maint/deploy.log")).not.toContain("runtime-v2 started");
    expect(NodeFS.existsSync(NodePath.join(box.home, "t3-maint/restart-armed"))).toBe(false);
  });

  it.each([".t3-server.prev", ".t3-server"])(
    "a move into %s that fails after the stop still starts the server",
    (into) => {
      const box = macHost({ running: 0, startedMinutesAgo: 600, drains: false });
      box.touch("mv-fails-into", into);
      const applied = box.run(["apply", "--now"]);

      expect(applied.status).not.toBe(0);
      expect(box.read(".t3-server/RELEASE")).toBe("runtime-v1\n");
      expect(box.read("up.log")).toBe("up runtime-v1\n");
      expect(NodeFS.existsSync(NodePath.join(box.home, "host-loaded"))).toBe(true);
      expect(box.read("t3-maint/deploy.log")).toContain("runtime-v2 failed: stopped early");
    },
  );

  it("swap counts a restart that launchd has loaded but not yet started as active", () => {
    const box = macHost({ running: 30, startedMinutesAgo: 5, drains: false });
    armWaitingRestart(box);
    box.touch("applier-state", "waiting");
    const swapped = box.run(["swap", "runtime-v2"]);

    expect(swapped.status, swapped.stderr).toBe(0);
    expect(box.launchctlCalls()).toEqual([]);
    expect(box.read("t3-maint/deploy.log")).toContain("the waiting restart takes it");
  });

  it("apply with nothing staged leaves the server running", () => {
    const box = macHost({ running: 0, startedMinutesAgo: 600, drains: false });
    NodeFS.rmSync(NodePath.join(box.home, ".t3-server.new"), { recursive: true });
    const applied = box.run(["apply", "--now"]);

    expect(applied.status, applied.stderr).toBe(0);
    expect(box.launchctlCalls()).toEqual([]);
    expect(box.read("t3-maint/deploy.log")).toContain("nothing staged to restart onto");
    expect(box.read("t3-maint/deploy.log")).not.toContain("ready");
  });

  it("apply leaves the server running when it could not be started again", () => {
    const box = macHost({ running: 0, startedMinutesAgo: 600, drains: false });
    NodeFS.rmSync(NodePath.join(box.home, `Library/LaunchAgents/${hostLabel}.plist`));
    const applied = box.run(["apply", "--now"]);

    expect(applied.status).not.toBe(0);
    expect(box.launchctlCalls()).toEqual([]);
    expect(box.read(".t3-server/RELEASE")).toBe("runtime-v1\n");
    expect(box.read("t3-maint/deploy.log")).toContain("runtime-v2 failed:");
  });

  it("swap waits for the lock while another process holds it", async () => {
    const box = macHost({ running: 0, startedMinutesAgo: 600, drains: false });
    NodeFS.mkdirSync(NodePath.join(box.home, "t3-maint"), { recursive: true });
    // Another process holds the installer's lock, as a restart in the middle of its swap does.
    const heldBy = NodeChildProcess.spawn(
      "sh",
      [
        "-c",
        `exec 9>'${box.home}/t3-maint/install.lock'; perl -MFcntl=:flock -e 'open(my $f, ">&=", 9) or die; flock($f, LOCK_EX) or die'; echo held; read _`,
      ],
      { env: box.env(), stdio: ["pipe", "pipe", "inherit"] },
    );
    await new Promise<void>((resolve) => heldBy.stdout.once("data", () => resolve()));
    // The swap's own perl says when it reaches flock, which then blocks while the lock is held.
    box.fake("perl", `echo flock-wait >&2; exec /usr/bin/perl "$@"`);
    const swap = NodeChildProcess.spawn("sh", [script, "swap", "runtime-v2"], {
      env: box.env(),
      stdio: ["ignore", "ignore", "pipe"],
    });
    const exited = new Promise<number | null>((resolve) => swap.once("exit", resolve));
    await new Promise<void>((resolve) =>
      swap.stderr.on("data", (chunk: Buffer) => {
        if (chunk.toString().includes("flock-wait")) resolve();
      }),
    );

    // Still waiting for the lock: nothing queued yet.
    expect(box.read("t3-maint/deploy.log")).not.toContain("queued");
    heldBy.stdin.end("\n");
    expect(await exited).toBe(0);
    expect(box.read("t3-maint/deploy.log")).toContain(
      "runtime-v2 queued for the next quiet restart",
    );
  });

  describe("stage", () => {
    const stageBox = () => {
      const box = macHost({ running: 0, startedMinutesAgo: 600, drains: false });
      const src = NodePath.join(box.home, "release-src");
      NodeFS.mkdirSync(NodePath.join(src, "dist"), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(src, "node_modules/linux-only"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(src, "dist/bin.mjs"), "console.log('0.0.0');\n");
      NodeFS.writeFileSync(NodePath.join(src, "package.json"), "{}\n");
      NodeFS.writeFileSync(NodePath.join(src, "package-lock.json"), "{}\n");
      NodeFS.writeFileSync(NodePath.join(src, "node_modules/linux-only/x.node"), "ELF");
      const tgz = NodePath.join(box.home, "runtime-linux-amd64.tar.gz");
      NodeChildProcess.execFileSync("tar", ["-czf", tgz, "-C", src, "."]);
      const sum = NodeChildProcess.execFileSync("shasum", ["-a", "256", tgz], { encoding: "utf8" });
      NodeFS.writeFileSync(`${tgz}.sha256`, sum);
      // A release host: `curl -o <file> <base>/<asset>` copies the asset of that name.
      box.fake(
        "curl",
        `out=$3; asset=\${4##*/}
cp '${box.home}'"/$asset" "$out"`,
      );
      box.fake(
        "npm",
        `[ -f package-lock.json ] && [ ! -e node_modules ] && mkdir node_modules && echo mac-build > node_modules/marker`,
      );
      return { box, tgz };
    };

    it("downloads, verifies and unpacks a release beside the running one, with its own node_modules", () => {
      const { box } = stageBox();
      const staged = box.run(["stage", "runtime-v7"], { T3_RELEASE_BASE: "https://release.test" });

      expect(staged.status, staged.stderr).toBe(0);
      expect(box.read(".t3-server.new/RELEASE")).toBe("runtime-v7\n");
      expect(box.read(".t3-server.new/node_modules/marker")).toBe("mac-build\n");
      expect(
        NodeFS.existsSync(NodePath.join(box.home, ".t3-server.new/node_modules/linux-only")),
      ).toBe(false);
      expect(box.read(".t3-server/RELEASE")).toBe("runtime-v1\n");
      expect(box.launchctlCalls()).toEqual([]);
      expect(box.read("t3-maint/deploy.log")).toContain("runtime-v7 staged");
      expect(NodeFS.readdirSync(box.home).filter((name) => name.includes(".stage."))).toEqual([]);
    });

    it("keeps the release already staged when the download does not match its checksum", () => {
      const { box, tgz } = stageBox();
      NodeFS.writeFileSync(`${tgz}.sha256`, `${"0".repeat(64)}  ${tgz}\n`);
      const staged = box.run(["stage", "runtime-v7"], { T3_RELEASE_BASE: "https://release.test" });

      expect(staged.status).not.toBe(0);
      expect(box.read(".t3-server.new/RELEASE")).toBe("runtime-v2\n");
      expect(NodeFS.readdirSync(box.home).filter((name) => name.includes(".stage."))).toEqual([]);
    });
  });
});
