// Run: node --test fork/ultra/rollback.test.ts
// A release goes live and back (fork/ultra/switch.sh) with stand-in servers, supervised by a stand-in systemctl that restarts
// one that fails and counts it: one that answers, then exits after 10 s, goes back by itself, its database put back only
// where it was migrated; an unchanged server isn't restarted; a restart waits for running turns, and not forever.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeTest from "node:test";
import { findSwitchTools, switchToolsSkip } from "./switch-tools.ts";

const ULTRA = import.meta.dirname;
/** A command's whole path, found before the stand-ins are on PATH: a stand-in named date must never run itself. */
const which = (command: string) =>
  NodeChildProcess.spawnSync("sh", ["-c", `command -v ${command}`], {
    encoding: "utf8",
  }).stdout.trim();
/** Host ln (-sfnT, -f), mv (-T), timeout (exit 124), and Bash 5+ (EPOCHREALTIME), probed by behavior. */
const TOOLS = findSwitchTools();
const host = switchToolsSkip(TOOLS);
const sha = (n: number) => `${String(n).repeat(12)}${"0".repeat(28)}`;
// What of a zone still ran once its test had stopped it: each of its processes names the zone's folder.
const outlived: string[] = [];
const runningIn = (root: string) =>
  NodeChildProcess.execFileSync("ps", ["-A", "-o", "pid=,args="], { encoding: "utf8" })
    .split("\n")
    .filter((line) => line.includes(`${root}/`))
    .map((line) => line.trim());
NodeTest.after(() => NodeAssert.deepEqual(outlived, [], "no zone's process outlives its test"));
// Each zone a test opened, stopped after it however it ended: a failed test's supervisor otherwise outlives the run.
const open = new Set<() => void>();
NodeTest.afterEach(() => {
  for (const done of open) done();
});
const A = sha(1);
const B = sha(2);

/** Whether `pid` still runs: a zombie doesn't, though `kill -0` finds it (an init that reaps nothing keeps those). */
const running = (pid: number) => {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  const state = NodeChildProcess.spawnSync("ps", ["-o", "stat=", "-p", String(pid)], {
    encoding: "utf8",
  }).stdout.trim();
  return state !== "" && !state.startsWith("Z");
};

/**
 * systemctl for one unit: start runs the supervisor below in a process group of its own, stop ends that group. A start
 * replaces a supervisor still waiting to start its server again, as systemd's replaces a pending restart. Its start
 * limit is the zone unit's (10 starts in 300 s, automatic ones counted): past it, starts fail until reset-failed.
 */
const SYSTEMCTL = `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path"), { spawn } = require("node:child_process");
const state = process.env.STATE, at = (name) => path.join(state, name);
const read = (name) => (fs.existsSync(at(name)) ? fs.readFileSync(at(name), "utf8").trim() : "");
// A zombie isn't alive, though kill -0 finds it: an init that reaps nothing keeps those.
const alive = (pid) => { try { if (!(pid > 0)) return false; process.kill(pid, 0); } catch { return false; } const stat = require("node:child_process").spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim(); return stat !== "" && !stat.startsWith("Z"); };
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CALLS, "systemctl " + args.join(" ") + "\\n");
// A release cut short where told: the script that reloads the units ends there, as a kill would end it.
if (args[0] === "daemon-reload" && fs.existsSync(at("cut-at-reload"))) { fs.rmSync(at("cut-at-reload")); process.kill(process.ppid, "SIGKILL"); process.exit(1); }
function end() {
  const group = Number(read("supervisor"));
  if (alive(group)) {
    try { process.kill(-group, "SIGTERM"); } catch {}
    for (let i = 0; i < 100 && alive(group); i++) sleep(50);
    try { process.kill(-group, "SIGKILL"); } catch {}
  }
}
function stop() {
  if (fs.existsSync(at("stop-fails"))) { console.error("Job for the unit failed."); process.exit(1); }
  end();
  fs.writeFileSync(at("mainpid"), "0");
}
function start() {
  // Left running, a supervisor waiting out its server's restart would start a second server, which no stop reaches.
  end();
  fs.writeFileSync(at("mainpid"), "0");
  if (fs.existsSync(at("start-limit-hit"))) { console.error("Start request repeated too quickly."); process.exit(1); }
  const child = spawn(process.execPath, [process.env.SUPERVISOR], { detached: true, stdio: "ignore" });
  fs.writeFileSync(at("supervisor"), String(child.pid));
  child.unref();
  for (let i = 0; i < 100 && !alive(Number(read("mainpid"))); i++) sleep(20);
}
const [verb] = args;
if (verb === "reset-failed") { fs.rmSync(at("start-limit-hit"), { force: true }); fs.rmSync(at("starts"), { force: true }); }
else if (verb === "restart") { stop(); start(); }
else if (verb === "start") { if (!alive(Number(read("mainpid")))) start(); }
else if (verb === "stop") stop();
else if (verb === "is-active") {
  const active = alive(Number(read("supervisor"))) && alive(Number(read("mainpid")));
  if (!args.includes("--quiet")) console.log(active ? "active" : "inactive");
  process.exit(active ? 0 : 3);
}
else if (verb === "show") console.log(args[2] === "MainPID" ? read("mainpid") || "0" : read("nrestarts") || "0");
`;

/**
 * The unit's service: its ExecStart, current's bin.mjs, started again RESTART_MS after it fails (a second), each restart
 * counted; each start counts toward the start limit, past which it stays down, failed.
 */
const SUPERVISOR = `const fs = require("node:fs"), path = require("node:path"), { spawn } = require("node:child_process");
const state = process.env.STATE, at = (name) => path.join(state, name);
let child = null, stopping = false;
process.on("SIGTERM", () => { stopping = true; if (child) child.kill("SIGTERM"); else process.exit(0); });
function start() {
  const now = Date.now();
  const starts = (fs.existsSync(at("starts")) ? fs.readFileSync(at("starts"), "utf8").split("\\n").filter(Boolean).map(Number) : [])
    .filter((at) => at > now - 300_000).concat(now);
  fs.writeFileSync(at("starts"), starts.join("\\n"));
  if (starts.length > 10) { fs.writeFileSync(at("start-limit-hit"), ""); fs.writeFileSync(at("mainpid"), "0"); process.exit(1); }
  child = spawn(process.execPath, [path.join(process.env.CURRENT, "apps/server/dist/bin.mjs")], { stdio: "ignore" });
  fs.writeFileSync(at("mainpid"), String(child.pid));
  child.on("exit", (code) => {
    fs.writeFileSync(at("mainpid"), "0");
    child = null;
    if (stopping || code === 0) process.exit(0);
    const before = fs.existsSync(at("nrestarts")) ? Number(fs.readFileSync(at("nrestarts"), "utf8")) : 0;
    fs.writeFileSync(at("nrestarts"), String(before + 1));
    setTimeout(start, Number(process.env.RESTART_MS ?? 1000));
  });
}
start();
`;

interface Behaviour {
  /** Exits 1 this long after it starts (it has answered by then). */
  readonly exitAfterMs?: number;
  /** Exits 1 as it starts, before it answers. */
  readonly crashes?: boolean;
  /** A migration it records as it starts, as a newer build's would. */
  readonly migrates?: number;
  /** A thread it writes as it starts. */
  readonly writes?: string;
  /** How many asks of the shell find a thread running; forever where true. */
  readonly busy?: number | true;
  /** Exits 1 once it has answered an ask of the shell while the state's replace-once is there, which goes. */
  readonly replaced?: boolean;
}

/** The zone's server, as far as a release looks at it: it answers, and its shell says which threads run. */
const server = (port: number, db: string, how: Behaviour) => `import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import { DatabaseSync } from "node:sqlite";
const how = ${JSON.stringify(how)};
if (how.crashes) process.exit(1);
if (how.migrates || how.writes) {
  const db = new DatabaseSync(${JSON.stringify(db)});
  if (how.migrates) db.exec("INSERT OR IGNORE INTO effect_sql_migrations VALUES (" + how.migrates + ", '', 'm" + how.migrates + "')");
  if (how.writes) db.exec("INSERT OR IGNORE INTO orchestration_v2_projection_threads VALUES ('" + how.writes + "')");
  db.close();
  // Last, once the database is closed: what it wrote can be read now.
  if (how.writes) NodeFS.writeFileSync(process.env.STATE + "/wrote-" + how.writes, "");
}
let asked = 0;
NodeHttp.createServer((request, response) => {
  if (request.url === "/.well-known/t3/environment") return response.end("{}");
  if (request.url === "/api/orchestration/shell") {
    if (request.headers.authorization !== "Bearer stand-in-token" || request.headers["x-t3-orchestration-protocol"] !== "2") {
      response.statusCode = 401;
      return response.end();
    }
    asked += 1;
    const runs = how.busy === true || asked <= (how.busy ?? 0);
    const once = process.env.STATE + "/replace-once";
    if (how.replaced && NodeFS.existsSync(once)) {
      NodeFS.rmSync(once);
      response.on("finish", () => process.exit(1));
    }
    return response.end(JSON.stringify({ threads: [{ id: "t-1", status: runs ? "running" : "completed", activityRunStatus: runs ? "running" : null, deletedAt: null }] }));
  }
  response.statusCode = 404;
  response.end();
}).listen(${port}, "127.0.0.1");
if (how.exitAfterMs) setTimeout(() => process.exit(1), how.exitAfterMs);
`;

/** The zone's command: a session for orchestration:read (its token is the stand-in server's), and its revoke. */
const ZONE_COMMAND = `#!/usr/bin/env bash
echo "invapp-t1 $*" >> "$CALLS"
case "$1 $2 $3" in
  "auth session issue") [ -z "\${SLOW_ASK:-}" ] || sleep "\$SLOW_ASK"; echo '{"sessionId":"session-1","token":"stand-in-token","scopes":["orchestration:read"]}' ;;
  "auth session revoke") ;;
  *) exit 2 ;;
esac
`;

/** Once <file> is there, as a stand-in writes it to say what it did: its folder's events, no clock. */
function appears(file: string): Promise<void> {
  return new Promise((resolve) => {
    const there = () => {
      if (!NodeFS.existsSync(file)) return false;
      watcher.close();
      resolve();
      return true;
    };
    const watcher = NodeFS.watch(NodePath.dirname(file), there);
    there();
  });
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = NodeNet.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as NodeNet.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

function database(path: string) {
  const db = new NodeSqlite.DatabaseSync(path);
  db.exec("PRAGMA journal_mode=WAL");
  db.exec("CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY)");
  db.exec("INSERT INTO orchestration_v2_projection_threads VALUES ('t-1'), ('t-2'), ('t-3')");
  db.exec(
    "CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, created_at TEXT, name TEXT)",
  );
  for (let id = 1; id <= 130; id++)
    db.exec(`INSERT INTO effect_sql_migrations VALUES (${id}, '', 'm${id}')`);
  db.close();
}

async function zone(releases: Readonly<Record<string, Behaviour>>) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "inv-rollback-"));
  const at = (...parts: string[]) => NodePath.join(root, ...parts);
  for (const dir of ["opt/releases", "userdata", "backups", "state", "bin"])
    NodeFS.mkdirSync(at(dir), { recursive: true });
  const port = await freePort();
  database(at("userdata/statev2.sqlite"));
  Object.entries(releases).forEach(([release, how], index) => {
    NodeFS.mkdirSync(at("opt/releases", release, "apps/server/dist"), { recursive: true });
    NodeFS.writeFileSync(
      at("opt/releases", release, "apps/server/dist/bin.mjs"),
      server(port, at("userdata/statev2.sqlite"), how),
    );
    NodeFS.utimesSync(
      at("opt/releases", release),
      1_700_000_000 + index * 60,
      1_700_000_000 + index * 60,
    );
  });
  NodeFS.writeFileSync(at("node"), "a node\n");
  // The zone's unit as setup.sh renders it; each release stages it again, as deploy.sh and release-ultra.sh do.
  const unit = `[Service]\nExecStart=${at("node")} /opt/invz-t1/current/apps/server/dist/bin.mjs serve\n`;
  NodeFS.writeFileSync(at("invz-t1.service"), unit);
  const stubs: Record<string, string> = {
    systemctl: SYSTEMCTL,
    "invapp-t1": ZONE_COMMAND,
    runuser:
      '#!/usr/bin/env bash\necho "runuser $*" >> "$CALLS"\nwhile [ "$1" != -- ]; do shift; done; shift; exec "$@"\n',
    // systemd-run [options] <command...>: the command, here; where told, systemd starts (or restarts) the zone's server first.
    "systemd-run":
      '#!/usr/bin/env bash\n[ ! -e "$STATE/start-at-run" ] || { rm -f "$STATE/start-at-run"; systemctl start invz-t1.service; }\n[ ! -e "$STATE/restart-at-run" ] || { rm -f "$STATE/restart-at-run"; systemctl restart invz-t1.service; }\nwhile [ $# -gt 0 ]; do case $1 in -p) shift 2 ;; -*) shift ;; *) break ;; esac; done; exec "$@"\n',
    ln: '#!/usr/bin/env bash\n[ "$1" != -f ] || [ ! -e "$STATE/link-fails" ] || exit 1\nexec "$TOOL_LN" "$@"\n',
    // date as the zone's names ask it: a second of its own each time (a snapshot's name is its second), as on a machine
    // slower than a test. Anything else, the real date.
    date: `#!/usr/bin/env bash\n[ "$*" = "-u +%Y%m%dT%H%M%SZ" ] || exec '${which("date")}' "$@"\nn=$(($(cat "$STATE/clock" 2> /dev/null || echo 0) + 1)); echo "$n" > "$STATE/clock"\nprintf '20261206T%06dZ\\n' "$n"\n`,
    mv: '#!/usr/bin/env bash\nexec "$TOOL_MV" "$@"\n',
    timeout: '#!/usr/bin/env bash\nexec "$TOOL_TIMEOUT" "$@"\n',
  };
  for (const [name, body] of Object.entries(stubs))
    NodeFS.writeFileSync(at("bin", name), body, { mode: 0o755 });
  NodeFS.writeFileSync(at("supervisor.cjs"), SUPERVISOR);
  /** Runs commands of switch.sh's, as release.sh and invz-rollback do. */
  const run = (commands: string, env: Readonly<Record<string, string>> = {}) => {
    if (commands.includes("switch_to") && !NodeFS.existsSync(at(".invz-t1.service.new")))
      NodeFS.writeFileSync(at(".invz-t1.service.new"), unit);
    const script = [
      NodeFS.readFileSync(NodePath.join(ULTRA, "zone.sh"), "utf8"),
      `ZONE_BASE='${at("opt")}' ZONE_DATA='${at("userdata")}' ZONE_BACKUPS='${at("backups")}' INVZ_LIB='${ULTRA}'`,
      `ZONE_UNIT_FILE='${at("invz-t1.service")}' ZONE_UNIT_STAGED='${at(".invz-t1.service.new")}'`,
      `ZONE_STARTED='${at("state/started")}' INVAPP_PORT=${port}`,
      NodeFS.readFileSync(NodePath.join(ULTRA, "switch.sh"), "utf8"),
      "set -euo pipefail",
      commands,
    ].join("\n");
    return NodeChildProcess.spawnSync(TOOLS.bash ?? "bash", ["-s"], {
      input: script,
      encoding: "utf8",
      env: {
        PATH: `${at("bin")}:${process.env.PATH}`,
        INVAPP_ZONE: "t1",
        INVAPP_PORT: "7400",
        INVZ_WATCH_SECONDS: "6",
        INVZ_IDLE_POLL_SECONDS: "1",
        STATE: at("state"),
        CALLS: at("state/calls"),
        CURRENT: at("opt/current"),
        SUPERVISOR: at("supervisor.cjs"),
        TOOL_LN: TOOLS.ln ?? "/bin/false",
        TOOL_MV: TOOLS.mv ?? "/bin/false",
        TOOL_TIMEOUT: TOOLS.timeout ?? "/bin/false",
        ...env,
      },
    });
  };
  let staged = 0;
  /** A release put in place now, as release.sh stages one just before it goes live. */
  const stage = (release: string, how: Behaviour) => {
    NodeFS.mkdirSync(at("opt/releases", release, "apps/server/dist"), { recursive: true });
    NodeFS.writeFileSync(
      at("opt/releases", release, "apps/server/dist/bin.mjs"),
      server(port, at("userdata/statev2.sqlite"), how),
    );
    staged += 1;
    NodeFS.utimesSync(
      at("opt/releases", release),
      1_700_100_000 + staged * 60,
      1_700_100_000 + staged * 60,
    );
  };
  /** A release live, as one that went in before: placed, started, answering, recorded. */
  const live = (release: string) => {
    const started = run(
      `point ${release} && systemctl restart "$ZONE_UNIT" && answers && record_start ${release} "$(systemctl show -p MainPID --value "$ZONE_UNIT")" && record_event live ${release}`,
    );
    NodeAssert.equal(started.status, 0, started.stderr);
  };
  const query = (sql: string) => {
    const db = new NodeSqlite.DatabaseSync(at("userdata/statev2.sqlite"), { readOnly: true });
    try {
      return db.prepare(sql).get();
    } finally {
      db.close();
    }
  };
  const read = {
    current: () => NodeFS.readlinkSync(at("opt/current")),
    calls: () =>
      NodeFS.existsSync(at("state/calls")) ? NodeFS.readFileSync(at("state/calls"), "utf8") : "",
    mainPid: () => NodeFS.readFileSync(at("state/mainpid"), "utf8").trim(),
    migration: () =>
      (query("SELECT max(migration_id) AS id FROM effect_sql_migrations") as { id: number }).id,
    thread: (id: string) =>
      (
        query(
          `SELECT thread_id FROM orchestration_v2_projection_threads WHERE thread_id = '${id}'`,
        ) as { thread_id: string } | undefined
      )?.thread_id,
    snapshots: () => NodeFS.readdirSync(at("backups")).sort(),
    started: () => NodeFS.readFileSync(at("state/started"), "utf8").split(" ")[1],
  };
  // Out of the open zones only once stopped: one whose stop threw is stopped again after its test.
  const done = () => {
    if (!open.has(done)) return;
    const stopped = run('systemctl stop "$ZONE_UNIT"');
    NodeAssert.equal(stopped.status, 0, `the zone's stop failed: ${stopped.stderr}`);
    outlived.push(...runningIn(root));
    NodeFS.rmSync(root, { recursive: true, force: true });
    open.delete(done);
  };
  open.add(done);
  return { at, run, stage, live, read, done };
}

NodeTest.test(
  "a release that answers, then exits after 10 s, goes back by itself, its snapshot put back where it migrated the database",
  host,
  async () => {
    const z = await zone({
      [A]: {},
      [B]: { migrates: 131, writes: "written-under-B", exitAfterMs: 10_000 },
    });
    try {
      z.live(A);
      const ran = z.run(`switch_to ${B}`, { INVZ_WATCH_SECONDS: "16" });
      NodeAssert.equal(ran.status, 1, ran.stdout + ran.stderr);
      NodeAssert.match(
        ran.stdout,
        new RegExp(`${B} answers, \\d+ ms after the restart began; watching it 16 s`),
      );
      NodeAssert.match(ran.stderr, /it restarted or stopped within \d+ s/);
      NodeAssert.match(
        ran.stderr,
        new RegExp(
          `${B.slice(0, 12)} migrated the database \\(130 to 131\\): ${A.slice(0, 12)}'s snapshot is back`,
        ),
      );
      NodeAssert.match(
        ran.stderr,
        new RegExp(`back on ${A.slice(0, 12)}: it answers, and ran 16 s with no restart`),
      );
      NodeAssert.equal(z.read.current(), `releases/${A}`);
      NodeAssert.equal(z.read.migration(), 130);
      NodeAssert.equal(z.read.thread("written-under-B"), undefined);
      // What B wrote is kept, in its own snapshot.
      NodeAssert.equal(
        z.read.snapshots().filter((name) => name.startsWith(B.slice(0, 12))).length,
        1,
      );
      NodeAssert.equal(z.read.started(), A);
    } finally {
      z.done();
    }
  },
);

NodeTest.test(
  "a release that goes back without having migrated the database leaves it as it is, with what it wrote",
  host,
  async () => {
    const z = await zone({ [A]: {}, [B]: { writes: "written-under-B", exitAfterMs: 3_000 } });
    try {
      z.live(A);
      const ran = z.run(`switch_to ${B}`);
      NodeAssert.equal(ran.status, 1, ran.stdout + ran.stderr);
      NodeAssert.match(
        ran.stderr,
        /the database wasn't migrated \(migration 130, as .*'s snapshot has it\): it stays/,
      );
      NodeAssert.equal(z.read.current(), `releases/${A}`);
      NodeAssert.equal(z.read.thread("written-under-B"), "written-under-B");
    } finally {
      z.done();
    }
  },
);

NodeTest.test(
  "invz-rollback puts the release before back, and its snapshot where the live one migrated the database",
  host,
  async () => {
    const z = await zone({ [A]: {}, [B]: { migrates: 131 } });
    try {
      z.live(A);
      const released = z.run(`switch_to ${B}`);
      NodeAssert.equal(released.status, 0, released.stdout + released.stderr);
      NodeAssert.equal(z.read.migration(), 131);
      const back = z.run("roll_back");
      NodeAssert.equal(back.status, 0, back.stdout + back.stderr);
      NodeAssert.equal(z.read.current(), `releases/${A}`);
      NodeAssert.equal(z.read.migration(), 130);
      NodeAssert.equal(z.read.started(), A);
      const rollback = NodeFS.readFileSync(NodePath.join(ULTRA, "runner/rollback.sh"), "utf8");
      for (const line of [
        '. "$LIB/zone.sh"',
        '. "$LIB/switch.sh"',
        "open_lock",
        "flock 9",
        'roll_back "$@"',
      ])
        NodeAssert.ok(rollback.split("\n").includes(line), line);
    } finally {
      z.done();
    }
  },
);

NodeTest.test(
  "a rollback holds the zone: no release goes live again until a person removes the hold",
  host,
  async () => {
    const z = await zone({ [A]: {}, [B]: { migrates: 131 } });
    try {
      z.live(A);
      NodeAssert.equal(z.run(`switch_to ${B}`).status, 0);
      const back = z.run("roll_back");
      NodeAssert.equal(back.status, 0, back.stdout + back.stderr);
      const hold = z.at("opt", "rollback.hold");
      NodeAssert.match(NodeFS.readFileSync(hold, "utf8"), new RegExp(`left ${B}`, "u"));
      // A gate already running for the same commit deploys it again: refused, current stays where the rollback put it.
      const again = z.run(`switch_to ${B}`);
      NodeAssert.equal(again.status, 1, again.stdout + again.stderr);
      NodeAssert.match(
        again.stderr,
        /rolled back from .*: no release goes live until a person removes .*rollback\.hold/u,
      );
      NodeAssert.equal(z.read.current(), `releases/${A}`);
      // Once a person has looked and removed it, releases go on.
      NodeFS.rmSync(hold);
      const after = z.run(`switch_to ${B}`);
      NodeAssert.equal(after.status, 0, after.stdout + after.stderr);
      NodeAssert.equal(z.read.current(), `releases/${B}`);
    } finally {
      z.done();
    }
  },
);

// A deploy or rollback outlives its job, so a rollback whose answer was lost may be run again.
NodeTest.test(
  "a rollback run again goes back no further: the hold refuses it, and current stays",
  host,
  async () => {
    const C = sha(3);
    const z = await zone({ [A]: {}, [B]: {}, [C]: {} });
    try {
      z.live(A);
      NodeAssert.equal(z.run(`switch_to ${B}`).status, 0);
      NodeAssert.equal(z.run(`switch_to ${C}`).status, 0);
      const back = z.run("roll_back --now");
      NodeAssert.equal(back.status, 0, back.stdout + back.stderr);
      NodeAssert.equal(z.read.current(), `releases/${B}`);
      const again = z.run("roll_back --now");
      NodeAssert.equal(again.status, 1, again.stdout + again.stderr);
      NodeAssert.match(
        again.stderr,
        new RegExp(`already rolled back from ${C}; a person removes .*rollback\\.hold first`, "u"),
      );
      NodeAssert.equal(z.read.current(), `releases/${B}`);
      NodeAssert.equal(z.read.started(), B);
    } finally {
      z.done();
    }
  },
);

NodeTest.test("roll_back --from <sha> goes back only from that release", host, async () => {
  const z = await zone({ [A]: {}, [B]: {} });
  try {
    z.live(A);
    NodeAssert.equal(z.run(`switch_to ${B}`).status, 0);
    const wrong = z.run(`roll_back --now --from ${A}`);
    NodeAssert.equal(wrong.status, 1, wrong.stdout + wrong.stderr);
    NodeAssert.match(wrong.stderr, /current is 222222222222, not 111111111111 \(--from\)/u);
    NodeAssert.equal(z.read.current(), `releases/${B}`);
    NodeAssert.ok(!NodeFS.existsSync(z.at("opt", "rollback.hold")), "refused, it holds nothing");
    NodeAssert.equal(z.run("roll_back --from main").status, 2);
    // An empty or missing operand is refused, never read as no --from.
    for (const args of ['--now --from ""', "--now --from"]) {
      const empty = z.run(`roll_back ${args}`);
      NodeAssert.equal(empty.status, 2, `${args}: ${empty.stdout}${empty.stderr}`);
      NodeAssert.match(empty.stderr, /--from: a release's sha after it/u);
    }
    NodeAssert.equal(z.read.current(), `releases/${B}`);
    const right = z.run(`roll_back --now --from ${B}`);
    NodeAssert.equal(right.status, 0, right.stdout + right.stderr);
    NodeAssert.equal(z.read.current(), `releases/${A}`);
  } finally {
    z.done();
  }
});

NodeTest.test(
  "no rollback where the release before has no snapshot to put back or compare",
  host,
  async () => {
    const z = await zone({ [A]: {}, [B]: {} });
    try {
      // A was live before B, by the history, and nothing snapshotted the database under it.
      z.live(A);
      z.live(B);
      const back = z.run("roll_back");
      NodeAssert.equal(back.status, 1);
      NodeAssert.match(
        back.stderr,
        /no snapshot of the database under .* to put back or compare: nothing goes back/,
      );
      NodeAssert.equal(z.read.current(), `releases/${B}`);
      NodeAssert.doesNotMatch(z.read.calls(), /systemctl stop/);
    } finally {
      z.done();
    }
  },
);

NodeTest.test(
  "a release that runs the same server byte for byte isn't restarted; one that changes it, or its node, is",
  host,
  async () => {
    const z = await zone({ [A]: {}, [B]: {} });
    try {
      // B's server is A's, byte for byte.
      NodeFS.copyFileSync(
        z.at("opt/releases", A, "apps/server/dist/bin.mjs"),
        z.at("opt/releases", B, "apps/server/dist/bin.mjs"),
      );
      z.live(A);
      const pid = z.read.mainPid();
      const same = z.run(`switch_to ${B}`);
      NodeAssert.equal(same.status, 0, same.stdout + same.stderr);
      NodeAssert.match(
        same.stdout,
        /what the server runs is the same byte for byte .* so it isn't restarted/,
      );
      NodeAssert.equal(z.read.current(), `releases/${B}`);
      NodeAssert.equal(z.read.mainPid(), pid);
      NodeAssert.equal(z.read.started(), A, "the server still runs A, and A's folder stays");
      // Current moved over a snapshot of the database A runs, as a restart's would: a rollback has it to go back to.
      NodeAssert.match(same.stdout, /the database under 111111111111 snapshotted, whole/);
      NodeAssert.equal(
        z.read.snapshots().filter((name) => name.startsWith(A.slice(0, 12))).length,
        1,
      );
      // Its unit went in, and with nothing restarted, the release is as confirmed as it gets: no unit before stays.
      NodeAssert.ok(!NodeFS.existsSync(z.at(".invz-t1.service.new.before")));
      NodeAssert.ok(NodeFS.existsSync(z.at("opt/releases", A)));
      // A new node is a restart, even onto the same server.
      NodeFS.writeFileSync(z.at("node"), "another node\n");
      const node = z.run(`switch_to ${B}`);
      NodeAssert.equal(node.status, 0, node.stderr);
      NodeAssert.notEqual(z.read.mainPid(), pid);
      // B again, unchanged and the release the server runs: nothing to snapshot.
      const snapshots = z.read.snapshots().length;
      const again = z.run(`switch_to ${B}`);
      NodeAssert.equal(again.status, 0, again.stdout + again.stderr);
      NodeAssert.match(
        again.stdout,
        /^222222222222 is the release the server runs: no snapshot is needed$/m,
      );
      NodeAssert.equal(z.read.snapshots().length, snapshots);
      // So is a server that differs.
      z.stage(sha(3), { writes: "a change" });
      const changed = z.run(`switch_to ${sha(3)}`);
      NodeAssert.equal(changed.status, 0, changed.stderr);
      NodeAssert.match(changed.stdout, /answers, \d+ ms after the restart began/);
      NodeAssert.equal(z.read.started(), sha(3));
    } finally {
      z.done();
    }
  },
);

NodeTest.test(
  "a restart waits for the turns under way, asking the zone's own API",
  host,
  async () => {
    const z = await zone({ [A]: { busy: 2 }, [B]: { writes: "a change" } });
    try {
      z.live(A);
      // Each sleep is written down beside the calls: the waits between its asks are IDLE_POLL each (1 s here), whatever
      // else the machine runs.
      NodeFS.writeFileSync(
        z.at("bin/sleep"),
        `#!/usr/bin/env bash\necho "sleep $*" >> "$CALLS"\nexec '${which("sleep")}' "$@"\n`,
        { mode: 0o755 },
      );
      const ran = z.run(`switch_to ${B}`);
      NodeAssert.equal(ran.status, 0, ran.stdout + ran.stderr);
      NodeAssert.match(
        ran.stdout,
        /^1 threads run: waiting for their turns to end \(\d+ s of 1200 at most\)$/m,
      );
      // It says how long it waited; the waits are two of IDLE_POLL between its three asks, and none else before the restart.
      NodeAssert.match(ran.stdout, /^no thread runs now, after \d+ s$/m);
      const calls = z.read.calls();
      NodeAssert.deepEqual(
        calls
          .slice(
            calls.indexOf("invapp-t1 auth session issue"),
            calls.lastIndexOf("systemctl restart"),
          )
          .match(/^sleep .*$/gm),
        ["sleep 1", "sleep 1"],
      );
      NodeAssert.equal(
        calls.match(/^invapp-t1 auth session issue --scope orchestration:read --ttl 5m /gm)?.length,
        3,
      );
      NodeAssert.equal(calls.match(/^invapp-t1 auth session revoke session-1$/gm)?.length, 3);
      NodeAssert.ok(
        calls.lastIndexOf("auth session revoke") < calls.lastIndexOf("systemctl restart"),
      );
    } finally {
      z.done();
    }
  },
);

NodeTest.test("the wait for running turns ends, and says so", host, async () => {
  const z = await zone({ [A]: { busy: true }, [B]: { writes: "a change" } });
  try {
    z.live(A);
    // Room for its first ask on a busy machine: an ask runs within what is left of the wait.
    const ran = z.run(`switch_to ${B}`, { INVZ_IDLE_WAIT_SECONDS: "10" });
    NodeAssert.equal(ran.status, 0, ran.stdout + ran.stderr);
    // By the clock: at its end or after it, however late the machine ran it.
    const after = Number(
      /^1 threads still run after (\d+) s: restarting anyway$/m.exec(ran.stderr)?.[1],
    );
    NodeAssert.ok(after >= 10, ran.stderr);
    NodeAssert.equal(z.read.current(), `releases/${B}`);
  } finally {
    z.done();
  }
});

NodeTest.test(
  "a rollback never goes back to a release that failed, or one a rollback left",
  host,
  async () => {
    const C = sha(3);
    const D = sha(4);
    const z = await zone({ [A]: {} });
    try {
      z.live(A);
      z.stage(B, { exitAfterMs: 1_500 });
      NodeAssert.equal(z.run(`switch_to ${B}`).status, 1, "B fails, and A comes back");
      z.stage(C, { writes: "under C" });
      const onC = z.run(`switch_to ${C}`);
      NodeAssert.equal(onC.status, 0, onC.stdout + onC.stderr);
      // C was live after A: a rollback from C goes to A, never to B, which never went live.
      const back = z.run("roll_back");
      NodeAssert.equal(back.status, 0, back.stdout + back.stderr);
      NodeAssert.equal(z.read.current(), `releases/${A}`);
      // And a rollback from A doesn't go to C, which was gone back from, nor to B (the hold, which refuses first, set
      // aside for it: the history's answer is what this asks).
      const hold = z.at("opt", "rollback.hold");
      NodeFS.renameSync(hold, `${hold}.aside`);
      const again = z.run("roll_back");
      NodeFS.renameSync(`${hold}.aside`, hold);
      NodeAssert.equal(again.status, 1);
      NodeAssert.match(
        again.stderr,
        /no release was live before 111111111111|no snapshot of the database under/,
      );
      // The rollback held the zone: D waits until a person removes the hold.
      z.stage(D, { writes: "under D" });
      const held = z.run(`switch_to ${D}`);
      NodeAssert.equal(held.status, 1, held.stdout + held.stderr);
      NodeAssert.equal(z.read.current(), `releases/${A}`);
      NodeFS.rmSync(z.at("opt", "rollback.hold"));
      z.stage(D, { writes: "under D" });
      const released = z.run(`switch_to ${D}`);
      NodeAssert.equal(released.status, 0, released.stdout + released.stderr);
      // Current and the two others placed most recently (A and C) stay; B goes.
      NodeAssert.match(released.stdout, new RegExp(`^pruned release ${B.slice(0, 12)}$`, "m"));
      NodeAssert.deepEqual(NodeFS.readdirSync(z.at("opt/releases")).sort(), [A, C, D]);
    } finally {
      z.done();
    }
  },
);

NodeTest.test(
  "going back clears the start limit a crash-looping release spent, and the release before starts",
  host,
  async () => {
    const z = await zone({ [A]: {} });
    try {
      z.live(A);
      // B exits as it starts, before it answers: started again every 50 ms, it spends the unit's 10 starts in 300 s.
      z.stage(B, { crashes: true });
      const ran = z.run(`switch_to ${B}`, { RESTART_MS: "50" });
      NodeAssert.equal(ran.status, 1, ran.stdout + ran.stderr);
      NodeAssert.match(
        ran.stderr,
        new RegExp(`back on ${A.slice(0, 12)}: it answers, and ran 6 s with no restart`),
      );
      NodeAssert.equal(z.read.current(), `releases/${A}`);
      NodeAssert.ok(
        z.read.calls().indexOf("systemctl reset-failed") <
          z.read.calls().lastIndexOf("systemctl restart"),
      );
    } finally {
      z.done();
    }
  },
);

NodeTest.test(
  "a rollback waits for the turns under way; --now goes back at once",
  host,
  async () => {
    for (const now of [false, true]) {
      const z = await zone({ [A]: {}, [B]: { busy: 2 } });
      try {
        z.live(A);
        NodeAssert.equal(z.run(`switch_to ${B}`).status, 0);
        const asked = () => z.read.calls().match(/^invapp-t1 auth session issue /gm)?.length ?? 0;
        const before = asked();
        const back = z.run(now ? "roll_back --now" : "roll_back");
        NodeAssert.equal(back.status, 0, back.stdout + back.stderr);
        NodeAssert.equal(z.read.current(), `releases/${A}`);
        if (now) {
          NodeAssert.match(back.stdout, /^--now: going back at once, with any turn under way$/m);
          NodeAssert.equal(asked(), before);
        } else {
          NodeAssert.match(back.stdout, /^no thread runs now, after \d+ s$/m);
          NodeAssert.equal(asked() - before, 3);
        }
      } finally {
        z.done();
      }
    }
  },
);

NodeTest.test(
  "a rollback goes only to a release the history says was live, never to one only staged",
  host,
  async () => {
    const C = sha(3);
    const z = await zone({ [A]: {} });
    try {
      // A runs from before the history said what went live: placed, started, answering, and nothing more recorded.
      NodeAssert.equal(z.run(`point ${A} && systemctl restart "$ZONE_UNIT" && answers`).status, 0);
      // B is staged (a candidate) after it, and never goes live; C goes live.
      z.stage(B, {});
      z.stage(C, { writes: "under C" });
      const onC = z.run(`switch_to ${C}`);
      NodeAssert.equal(onC.status, 0, onC.stdout + onC.stderr);
      const back = z.run("roll_back --now");
      NodeAssert.equal(back.status, 0, back.stdout + back.stderr);
      NodeAssert.equal(z.read.current(), `releases/${A}`);
      // With no release recorded live before it, nothing goes back.
      const none = await zone({ [A]: {} });
      try {
        NodeAssert.equal(
          none.run(`point ${A} && systemctl restart "$ZONE_UNIT" && answers`).status,
          0,
        );
        none.stage(B, {});
        const refused = none.run("roll_back --now");
        NodeAssert.equal(refused.status, 1);
        NodeAssert.match(
          refused.stderr,
          /no release was live before 111111111111, by the zone's history/,
        );
        NodeAssert.equal(none.read.current(), `releases/${A}`);
      } finally {
        none.done();
      }
    } finally {
      z.done();
    }
  },
);

NodeTest.test(
  "a server that doesn't stop is left as it is, the database and current with it",
  host,
  async () => {
    const z = await zone({ [A]: {}, [B]: { migrates: 131 } });
    try {
      z.live(A);
      NodeAssert.equal(z.run(`switch_to ${B}`).status, 0);
      const snapshots = z.read.snapshots();
      NodeFS.writeFileSync(z.at("state/stop-fails"), "");
      const back = z.run("roll_back --now");
      NodeAssert.equal(back.status, 1, back.stdout + back.stderr);
      NodeAssert.match(
        back.stderr,
        /the server didn't stop: nothing goes back, the database and current are as they were/,
      );
      NodeAssert.equal(z.read.current(), `releases/${B}`);
      NodeAssert.equal(z.read.migration(), 131);
      NodeAssert.deepEqual(z.read.snapshots(), snapshots);
      NodeAssert.equal(z.read.started(), B);
    } finally {
      NodeFS.rmSync(z.at("state/stop-fails"), { force: true });
      z.done();
    }
  },
);

NodeTest.test(
  "a release whose server is the same but whose dependencies aren't (the lockfile) is restarted",
  host,
  async () => {
    const z = await zone({ [A]: {}, [B]: {} });
    try {
      NodeFS.copyFileSync(
        z.at("opt/releases", A, "apps/server/dist/bin.mjs"),
        z.at("opt/releases", B, "apps/server/dist/bin.mjs"),
      );
      // A patch of a native dependency the server loads from outside dist (@ff-labs/fff-node, say).
      NodeFS.writeFileSync(z.at("opt/releases", A, "pnpm-lock.yaml"), "fff-node: 1.0.0\n");
      NodeFS.writeFileSync(
        z.at("opt/releases", B, "pnpm-lock.yaml"),
        "fff-node: 1.0.0(patch_hash=b)\n",
      );
      z.live(A);
      const pid = z.read.mainPid();
      const ran = z.run(`switch_to ${B}`);
      NodeAssert.equal(ran.status, 0, ran.stdout + ran.stderr);
      NodeAssert.match(ran.stdout, /answers, \d+ ms after the restart began/);
      NodeAssert.notEqual(z.read.mainPid(), pid);
      NodeAssert.equal(z.read.started(), B);
    } finally {
      z.done();
    }
  },
);

NodeTest.test("the wait for running turns asks nothing once its time is up", host, async () => {
  const z = await zone({ [A]: { busy: true }, [B]: { writes: "a change" } });
  try {
    z.live(A);
    // A 2 s wait, asked every 5 s: one ask, then the sleep is cut to what is left, and no ask after it.
    const ran = z.run(`switch_to ${B}`, {
      INVZ_IDLE_WAIT_SECONDS: "2",
      INVZ_IDLE_POLL_SECONDS: "5",
    });
    NodeAssert.equal(ran.status, 0, ran.stdout + ran.stderr);
    NodeAssert.equal(
      z.read.calls().match(/^invapp-t1 auth session issue /gm)?.length,
      1,
      z.read.calls(),
    );
    // By the clock: at its end or after it, however late the machine ran it.
    const after = Number(
      /^1 threads still run after (\d+) s: restarting anyway$/m.exec(ran.stderr)?.[1],
    );
    NodeAssert.ok(after >= 2, ran.stderr);
  } finally {
    z.done();
  }
});

NodeTest.test("the wait for running turns counts the time its asks take", host, async () => {
  const z = await zone({ [A]: { busy: true }, [B]: { writes: "a change" } });
  try {
    z.live(A);
    // Each ask takes 2 s of a 3 s wait: the second runs out the wait, and none follows.
    const ran = z.run(`switch_to ${B}`, { INVZ_IDLE_WAIT_SECONDS: "3", SLOW_ASK: "2" });
    NodeAssert.equal(ran.status, 0, ran.stdout + ran.stderr);
    NodeAssert.ok(
      (z.read.calls().match(/^invapp-t1 auth session issue /gm)?.length ?? 0) <= 2,
      z.read.calls(),
    );
    NodeAssert.equal(z.read.current(), `releases/${B}`);
  } finally {
    z.done();
  }
});

NodeTest.test(
  "a release placed with no restart has a snapshot of its own name, for a rollback to it",
  host,
  async () => {
    const C = sha(3);
    const z = await zone({ [A]: {}, [B]: {}, [C]: { writes: "written-under-C" } });
    try {
      NodeFS.copyFileSync(
        z.at("opt/releases", A, "apps/server/dist/bin.mjs"),
        z.at("opt/releases", B, "apps/server/dist/bin.mjs"),
      );
      z.live(A);
      const same = z.run(`switch_to ${B}`);
      NodeAssert.match(same.stdout, /so it isn't restarted/);
      NodeAssert.match(same.stdout, /it is 222222222222's too, the same server/);
      NodeAssert.ok(
        z.read.snapshots().some((name) => name.startsWith(B.slice(0, 12))),
        z.read.snapshots().join(" "),
      );
      // C, another server, restarts; a rollback from it goes back to B, the last live, by a snapshot of B's name.
      const next = z.run(`switch_to ${C}`);
      NodeAssert.equal(next.status, 0, next.stdout + next.stderr);
      const back = z.run("roll_back --now");
      NodeAssert.equal(back.status, 0, back.stdout + back.stderr);
      NodeAssert.equal(z.read.current(), `releases/${B}`);
    } finally {
      z.done();
    }
  },
);

NodeTest.test(
  "a zone whose history says nothing went live never goes back to a release it says was gone back from",
  host,
  async () => {
    const C = sha(3);
    const z = await zone({ [A]: {}, [B]: {}, [C]: {} });
    try {
      // A and B each snapshotted when the next went in; B gone back from, its restart after failing too: no live line.
      NodeAssert.equal(
        z.run(
          `point ${A} && snapshot ${A} && point ${B} && snapshot ${B} && record_event left ${B}`,
        ).status,
        0,
      );
      NodeAssert.equal(z.run(`point ${C} && systemctl restart "$ZONE_UNIT" && answers`).status, 0);
      const back = z.run("roll_back --now");
      NodeAssert.equal(back.status, 0, back.stdout + back.stderr);
      NodeAssert.match(back.stdout, /going back to the release placed before, 111111111111$/m);
      NodeAssert.equal(z.read.current(), `releases/${A}`);
    } finally {
      z.done();
    }
  },
);

NodeTest.test(
  "a snapshot that can't be named for the release it is too stops the release before current moves",
  host,
  async () => {
    const z = await zone({ [A]: {}, [B]: {} });
    try {
      NodeFS.copyFileSync(
        z.at("opt/releases", A, "apps/server/dist/bin.mjs"),
        z.at("opt/releases", B, "apps/server/dist/bin.mjs"),
      );
      z.live(A);
      NodeFS.writeFileSync(z.at("state/link-fails"), "");
      const refused = z.run(`switch_to ${B}`);
      NodeAssert.equal(refused.status, 1, refused.stdout + refused.stderr);
      NodeAssert.match(
        refused.stderr,
        /no release of [0-9a-f]{40}: the snapshot couldn't be kept under its name too/,
      );
      NodeAssert.equal(z.read.current(), `releases/${A}`);
      NodeAssert.doesNotMatch(
        NodeFS.readFileSync(z.at("opt/history"), "utf8"),
        new RegExp(` live ${B}$`, "m"),
      );
      // With its link made, B goes in, and a rollback from it finds A's snapshot.
      NodeFS.rmSync(z.at("state/link-fails"));
      NodeAssert.equal(z.run(`switch_to ${B}`).status, 0);
      const back = z.run("roll_back --now");
      NodeAssert.equal(back.status, 0, back.stdout + back.stderr);
      NodeAssert.equal(z.read.current(), `releases/${A}`);
    } finally {
      z.done();
    }
  },
);

NodeTest.test(
  "after a placing cut short, with no start record, which release runs isn't guessed",
  host,
  async () => {
    const C = sha(3);
    const z = await zone({ [A]: {}, [B]: {}, [C]: {} });
    try {
      // A runs, from before any start record; B was placed and the release was cut short, its mark left.
      NodeAssert.equal(z.run(`point ${A} && systemctl restart "$ZONE_UNIT" && answers`).status, 0);
      NodeAssert.equal(z.run(`point ${B}`).status, 0);
      NodeFS.writeFileSync(z.at("opt/history.pending"), "");
      const snapshots = z.read.snapshots();
      const history = NodeFS.readFileSync(z.at("opt/history"), "utf8");
      const ran = z.run(`switch_to ${C}`);
      NodeAssert.equal(ran.status, 1, ran.stdout + ran.stderr);
      NodeAssert.match(
        ran.stderr,
        /nothing says which release runs, and the history may miss an event \(.*history\.pending\)/,
      );
      NodeAssert.equal(z.read.current(), `releases/${B}`);
      NodeAssert.deepEqual(z.read.snapshots(), snapshots);
      NodeAssert.equal(NodeFS.readFileSync(z.at("opt/history"), "utf8"), history);
    } finally {
      z.done();
    }
  },
);

NodeTest.test(
  "a switch cut short after current moved, before its restart, leaves the next one knowing the release before runs",
  host,
  async () => {
    const C = sha(3);
    const z = await zone({ [A]: {}, [B]: {}, [C]: {} });
    try {
      // A runs from before any start record, as #33's switch left it.
      NodeAssert.equal(z.run(`point ${A} && systemctl restart "$ZONE_UNIT" && answers`).status, 0);
      const a = z.read.mainPid();
      // The switch to B ends once current has moved, before its restart: A still runs, and no mark says anything.
      NodeFS.writeFileSync(z.at("state/cut-at-reload"), "");
      const cut = z.run(`switch_to ${B}`);
      NodeAssert.equal(cut.signal, "SIGKILL", cut.stdout + cut.stderr);
      NodeAssert.equal(z.read.current(), `releases/${B}`);
      NodeAssert.equal(z.read.mainPid(), a);
      const ran = z.run(`switch_to ${C}`);
      NodeAssert.equal(ran.status, 0, ran.stdout + ran.stderr);
      // The database it kept is A's, which wrote it; B never ran, so it never went live.
      NodeAssert.deepEqual(
        z.read.snapshots().filter((name) => !name.startsWith(A.slice(0, 12))),
        [],
      );
      NodeAssert.doesNotMatch(
        NodeFS.readFileSync(z.at("opt/history"), "utf8"),
        new RegExp(` live ${B}$`, "m"),
      );
      const back = z.run("roll_back --now");
      NodeAssert.equal(back.status, 0, back.stdout + back.stderr);
      NodeAssert.equal(z.read.current(), `releases/${A}`);
    } finally {
      z.done();
    }
  },
);

NodeTest.test(
  "a server systemd starts again while a release waits for turns runs current's release: the release snapshots it and goes back to it",
  host,
  async () => {
    const C = sha(3);
    // A and B the same server, a turn running at the first ask; C another, which answers and exits within its watch.
    const z = await zone({
      [A]: { busy: 1, replaced: true },
      [B]: { busy: 1, replaced: true },
      [C]: { exitAfterMs: 2000 },
    });
    try {
      z.live(A);
      NodeAssert.match(z.run(`switch_to ${B}`).stdout, /so it isn't restarted/);
      const a = z.read.mainPid();
      // The process that answers the wait's first ask exits: systemd starts the server again, from current (B).
      NodeFS.writeFileSync(z.at("state/replace-once"), "");
      const ran = z.run(`switch_to ${C}`);
      NodeAssert.equal(ran.status, 1, ran.stdout + ran.stderr);
      NodeAssert.ok(!NodeFS.existsSync(z.at("state/replace-once")));
      NodeAssert.match(ran.stdout, /^the database under 222222222222 snapshotted/m);
      NodeAssert.doesNotMatch(ran.stdout, /^the database under 111111111111 snapshotted/m);
      // C failed, and the zone went back to the release its server ran, B, which answers.
      NodeAssert.equal(z.read.current(), `releases/${B}`);
      NodeAssert.notEqual(z.read.mainPid(), a);
      NodeAssert.equal(z.read.started(), B);
    } finally {
      z.done();
    }
  },
);

NodeTest.test(
  "a server down as a switch begins, started again before current moves, is recorded before current moves",
  host,
  async () => {
    const C = sha(3);
    const z = await zone({ [A]: {}, [B]: {}, [C]: {} });
    try {
      z.live(A);
      // A is down as the switch to B begins; systemd starts it again (from current, A) while its snapshot is checked, and the
      // switch ends once current has moved, before its restart.
      NodeAssert.equal(z.run('systemctl stop "$ZONE_UNIT"').status, 0);
      NodeFS.writeFileSync(z.at("state/start-at-run"), "");
      NodeFS.writeFileSync(z.at("state/cut-at-reload"), "");
      const cut = z.run(`switch_to ${B}`);
      NodeAssert.equal(cut.signal, "SIGKILL", cut.stdout + cut.stderr);
      NodeAssert.equal(z.read.current(), `releases/${B}`);
      NodeAssert.equal(z.read.started(), A);
      NodeAssert.equal(
        NodeFS.readFileSync(z.at("state/started"), "utf8").split(" ")[0],
        z.read.mainPid(),
      );
      // The next switch knows A runs: its snapshot is A's, B never goes live, and a rollback from C goes to A.
      const ran = z.run(`switch_to ${C}`);
      NodeAssert.equal(ran.status, 0, ran.stdout + ran.stderr);
      NodeAssert.match(ran.stdout, /^the database under 111111111111 snapshotted/m);
      NodeAssert.doesNotMatch(
        NodeFS.readFileSync(z.at("opt/history"), "utf8"),
        new RegExp(` live ${B}$`, "m"),
      );
      const back = z.run("roll_back --now");
      NodeAssert.equal(back.status, 0, back.stdout + back.stderr);
      NodeAssert.equal(z.read.current(), `releases/${A}`);
    } finally {
      z.done();
    }
  },
);

NodeTest.test(
  "a server systemd starts again from current while the snapshot is taken stops the release, nothing moved",
  host,
  async () => {
    const C = sha(3);
    const z = await zone({ [A]: {}, [B]: {}, [C]: { writes: "written-under-C" } });
    try {
      z.live(A);
      // B the same server: its restart is skipped, so A's process runs while current names B.
      NodeAssert.match(z.run(`switch_to ${B}`).stdout, /so it isn't restarted/);
      // Older snapshots, named for days long gone: a rotation takes these first.
      const older = [1, 2, 3, 4].map((day) => `${A.slice(0, 12)}-2000010${day}T000000Z.sqlite`);
      older.forEach((name, index) => {
        NodeFS.writeFileSync(z.at("backups", name), "");
        NodeFS.utimesSync(z.at("backups", name), 946_684_800 + index, 946_684_800 + index);
      });
      const catalog = z.read.snapshots();
      // While C's snapshot (of A's) is checked, systemd starts the server again, from current: B.
      NodeFS.writeFileSync(z.at("state/restart-at-run"), "");
      const ran = z.run(`switch_to ${C}`);
      NodeAssert.equal(ran.status, 1, ran.stdout + ran.stderr);
      NodeAssert.match(
        ran.stderr,
        /^no release of 3{12}0{28}: the release that runs changed during the snapshot \(1{12} to 2{12}\)/m,
      );
      // Nothing moved: current, and the unit (none put in place, so none kept before), and the start record names what runs.
      NodeAssert.equal(z.read.current(), `releases/${B}`);
      NodeAssert.ok(!NodeFS.existsSync(z.at(".invz-t1.service.new")));
      NodeAssert.ok(!NodeFS.existsSync(z.at(".invz-t1.service.new.before")));
      NodeAssert.equal(z.read.started(), B);
      NodeAssert.equal(
        NodeFS.readFileSync(z.at("state/started"), "utf8").split(" ")[0],
        z.read.mainPid(),
      );
      // Its snapshot, of A's, and the same one under B's name, are set aside: no rollback takes them, a person can look.
      const after = z.read.snapshots();
      const kept = after.filter((name) => name.endsWith(".sqlite"));
      NodeAssert.ok(
        kept.every((name) => catalog.includes(name)),
        `${kept.join(" ")} against ${catalog.join(" ")}`,
      );
      NodeAssert.deepEqual(
        after.filter((name) => name.endsWith(".sqlite.suspect")).map((name) => name.slice(0, 12)),
        ["111111111111", "222222222222"],
      );
      // And none older went: a release stopped before current moves rotates none away.
      NodeAssert.deepEqual(
        after.filter((name) => older.includes(name)),
        older,
      );
    } finally {
      z.done();
    }
  },
);

NodeTest.test(
  "a release current names that never passed its watch isn't taken for what runs: a person decides",
  host,
  async () => {
    const C = sha(3);
    const z = await zone({ [A]: {}, [B]: {}, [C]: { exitAfterMs: 2000 } });
    try {
      z.live(A);
      // The switch to B ends once current has moved and B is placed, before its restart: A still runs.
      NodeFS.writeFileSync(z.at("state/cut-at-reload"), "");
      const cut = z.run(`switch_to ${B}`);
      NodeAssert.equal(cut.signal, "SIGKILL", cut.stdout + cut.stderr);
      // A ends, and systemd starts the server again, from current: B, which never passed a watch.
      NodeAssert.equal(z.run('systemctl restart "$ZONE_UNIT"').status, 0);
      const history = NodeFS.readFileSync(z.at("opt/history"), "utf8");
      const ran = z.run(`switch_to ${C}`);
      NodeAssert.equal(ran.status, 1, ran.stdout + ran.stderr);
      NodeAssert.match(ran.stderr, /current's release never passed its watch: a person decides/);
      // Nothing moved, nothing went back to B, and the history says nothing more.
      NodeAssert.equal(z.read.current(), `releases/${B}`);
      NodeAssert.equal(NodeFS.readFileSync(z.at("opt/history"), "utf8"), history);
    } finally {
      z.done();
    }
  },
);

NodeTest.test(
  "a release current names that never passed its watch, started while the snapshot is taken, stops the release and sets the snapshot aside",
  host,
  async () => {
    const C = sha(3);
    const z = await zone({ [A]: {}, [B]: {}, [C]: { writes: "written-under-C" } });
    try {
      z.live(A);
      // The switch to B ends once current has moved and B is placed, before its restart: A still runs.
      NodeFS.writeFileSync(z.at("state/cut-at-reload"), "");
      NodeAssert.equal(z.run(`switch_to ${B}`).signal, "SIGKILL");
      const catalog = z.read.snapshots();
      const history = NodeFS.readFileSync(z.at("opt/history"), "utf8");
      // While C's snapshot (of A's) is checked, A ends and systemd starts the server again from current: B, never confirmed.
      NodeFS.writeFileSync(z.at("state/restart-at-run"), "");
      const ran = z.run(`switch_to ${C}`);
      NodeAssert.equal(ran.status, 1, ran.stdout + ran.stderr);
      NodeAssert.match(ran.stderr, /current's release never passed its watch: a person decides/);
      // Nothing moved, the history says nothing more, and the snapshot it took is set aside.
      NodeAssert.equal(z.read.current(), `releases/${B}`);
      NodeAssert.equal(NodeFS.readFileSync(z.at("opt/history"), "utf8"), history);
      const after = z.read.snapshots();
      NodeAssert.ok(
        after.filter((name) => name.endsWith(".sqlite")).every((name) => catalog.includes(name)),
        `${after.join(" ")} against ${catalog.join(" ")}`,
      );
      NodeAssert.deepEqual(
        after.filter((name) => name.endsWith(".sqlite.suspect")).map((name) => name.slice(0, 12)),
        ["111111111111"],
      );
    } finally {
      z.done();
    }
  },
);

NodeTest.test(
  "a snapshot, or its link, whose name is taken already in the same second stops the release and leaves every file as it was",
  host,
  async () => {
    const [C, D] = [sha(3), sha(4)];
    // B and D the same server as A (their restarts are skipped), C a change (a restart).
    const z = await zone({ [A]: {}, [B]: {}, [C]: { writes: "written-under-C" }, [D]: {} });
    try {
      z.live(A);
      NodeAssert.match(z.run(`switch_to ${B}`).stdout, /so it isn't restarted/);
      // From here the clock gives one second, the one in state/second: each attempt takes its names from it.
      NodeFS.writeFileSync(
        z.at("bin/date"),
        `#!/usr/bin/env bash\n[ "$*" != "-u +%Y%m%dT%H%M%SZ" ] || exec cat "$STATE/second"\nexec '${which("date")}' "$@"\n`,
        { mode: 0o755 },
      );
      const files = () =>
        new Map(
          z.read.snapshots().map((name) => {
            const file = z.at("backups", name);
            return [
              name,
              [NodeFS.statSync(file).ino, NodeFS.readFileSync(file, "base64")],
            ] as const;
          }),
        );
      const attempt = (release: string, second: string, taken: string) => {
        NodeFS.writeFileSync(z.at("state/second"), `${second}\n`);
        NodeFS.writeFileSync(z.at("backups", taken), `taken earlier in ${second}\n`);
        const before = files();
        const ran = z.run(`switch_to ${release}`);
        const after = files();
        for (const [name, was] of before) NodeAssert.deepEqual(after.get(name), was, name);
        NodeAssert.equal(ran.status, 1, ran.stdout + ran.stderr);
        NodeAssert.match(
          ran.stderr,
          /there is a snapshot by that name already, taken in the same second/,
        );
        NodeAssert.equal(z.read.current(), `releases/${B}`);
      };
      // C's snapshot of A's, its own name taken.
      attempt(C, "20000101T000001Z", `111111111111-20000101T000001Z.sqlite`);
      // C's snapshot under B's name too (B's restart was skipped), that name taken.
      attempt(C, "20000101T000002Z", `222222222222-20000101T000002Z.sqlite`);
      // D's restart skipped: its snapshot under D's name too, that name taken.
      attempt(D, "20000101T000003Z", `444444444444-20000101T000003Z.sqlite`);
    } finally {
      z.done();
    }
  },
);

NodeTest.test(
  "a release whose restart is skipped stops before current moves when systemd starts current's unverified release during its snapshot",
  host,
  async () => {
    const C = sha(3);
    // C is A again byte for byte (a revert of B): its restart is skipped.
    const z = await zone({ [A]: {}, [B]: { writes: "written-under-B" }, [C]: {} });
    try {
      z.live(A);
      // The switch to B ends once current has moved and B is placed, before its restart: A still runs.
      NodeFS.writeFileSync(z.at("state/cut-at-reload"), "");
      NodeAssert.equal(z.run(`switch_to ${B}`).signal, "SIGKILL");
      const catalog = z.read.snapshots();
      const history = NodeFS.readFileSync(z.at("opt/history"), "utf8");
      // While C's snapshot (of A's) is checked, A ends and systemd starts the server again from current: B, never confirmed.
      NodeFS.writeFileSync(z.at("state/restart-at-run"), "");
      const ran = z.run(`switch_to ${C}`);
      NodeAssert.match(ran.stdout, /^it is 3{12}'s too, the same server: /m);
      NodeAssert.equal(ran.status, 1, ran.stdout + ran.stderr);
      NodeAssert.match(ran.stderr, /current's release never passed its watch: a person decides/);
      // B runs, and wrote meanwhile (its stand-in says so last): what the snapshot may hold.
      await appears(z.at("state/wrote-written-under-B"));
      NodeAssert.equal(z.read.thread("written-under-B"), "written-under-B");
      // Nothing moved, the history says nothing more, and the snapshot and its link under C's name are set aside.
      NodeAssert.equal(z.read.current(), `releases/${B}`);
      NodeAssert.equal(NodeFS.readFileSync(z.at("opt/history"), "utf8"), history);
      const after = z.read.snapshots();
      NodeAssert.ok(
        after.filter((name) => name.endsWith(".sqlite")).every((name) => catalog.includes(name)),
        `${after.join(" ")} against ${catalog.join(" ")}`,
      );
      NodeAssert.deepEqual(
        after.filter((name) => name.endsWith(".sqlite.suspect")).map((name) => name.slice(0, 12)),
        ["111111111111", "333333333333"],
      );
    } finally {
      z.done();
    }
  },
);

NodeTest.test(
  "a snapshot whose link finds its name taken is set aside, and the file of that name stays as it was, on either path",
  host,
  async () => {
    const [C, D] = [sha(3), sha(4)];
    const second = "20000101T000001Z";
    // A live, then B, the same server, in with its restart skipped (current names B, A's process runs); then one second.
    const ready = async (third: Readonly<Record<string, Behaviour>>) => {
      const z = await zone({ [A]: {}, [B]: {}, ...third });
      z.live(A);
      NodeAssert.match(z.run(`switch_to ${B}`).stdout, /so it isn't restarted/);
      NodeFS.writeFileSync(
        z.at("bin/date"),
        `#!/usr/bin/env bash\n[ "$*" != "-u +%Y%m%dT%H%M%SZ" ] || exec echo ${second}\nexec '${which("date")}' "$@"\n`,
        { mode: 0o755 },
      );
      return z;
    };
    const attempt = (z: Awaited<ReturnType<typeof zone>>, release: string, link: string) => {
      const file = z.at("backups", link);
      NodeFS.writeFileSync(file, `taken earlier in ${second}\n`);
      const was = [NodeFS.statSync(file).ino, NodeFS.readFileSync(file, "base64")];
      // While the snapshot is checked, A ends and systemd starts the server again from current: B.
      NodeFS.writeFileSync(z.at("state/restart-at-run"), "");
      const ran = z.run(`switch_to ${release}`);
      NodeAssert.deepEqual([NodeFS.statSync(file).ino, NodeFS.readFileSync(file, "base64")], was);
      NodeAssert.equal(ran.status, 1, ran.stdout + ran.stderr);
      NodeAssert.match(
        ran.stderr,
        /there is a snapshot by that name already, taken in the same second/,
      );
      NodeAssert.equal(z.read.current(), `releases/${B}`);
      // The snapshot it took, of A's, which B may have written into: set aside.
      NodeAssert.deepEqual(
        z.read.snapshots().filter((name) => name.includes(second)),
        [`111111111111-${second}.sqlite.suspect`, link].sort(),
      );
    };
    // The restart path: C's snapshot of A's, linked under B's name, where B's restart was skipped.
    const z = await ready({ [C]: { writes: "written-under-C" } });
    try {
      attempt(z, C, `222222222222-${second}.sqlite`);
    } finally {
      z.done();
    }
    // The skip path: D, A again byte for byte, its snapshot of A's linked under D's name.
    const y = await ready({ [D]: {} });
    try {
      attempt(y, D, `444444444444-${second}.sqlite`);
    } finally {
      y.done();
    }
  },
);

NodeTest.test(
  "a rollback whose snapshot finds its name taken takes it again the next second, and puts the database back",
  host,
  async () => {
    const z = await zone({ [A]: {}, [B]: { migrates: 131 } });
    try {
      z.live(A);
      NodeAssert.equal(z.run(`switch_to ${B}`).status, 0);
      NodeAssert.equal(z.read.migration(), 131);
      // The clock holds one second till something sleeps a whole one: the name the rollback's snapshot of B's database
      // takes first is taken already.
      const second = "20000101T000001Z";
      NodeFS.writeFileSync(z.at("state/hold"), "");
      NodeFS.renameSync(z.at("bin/date"), z.at("bin/date.clock"));
      NodeFS.writeFileSync(
        z.at("bin/date"),
        `#!/usr/bin/env bash\n[ ! -e "$STATE/hold" ] || [ "$*" != "-u +%Y%m%dT%H%M%SZ" ] || exec echo ${second}\nexec "$(dirname "$0")/date.clock" "$@"\n`,
        { mode: 0o755 },
      );
      NodeFS.writeFileSync(
        z.at("bin/sleep"),
        `#!/usr/bin/env bash\n[ "$*" != 1 ] || rm -f "$STATE/hold"\nexec '${which("sleep")}' "$@"\n`,
        { mode: 0o755 },
      );
      const taken = z.at("backups", `${B.slice(0, 12)}-${second}.sqlite`);
      NodeFS.writeFileSync(taken, `taken earlier in ${second}\n`);
      const was = [NodeFS.statSync(taken).ino, NodeFS.readFileSync(taken, "base64")];
      const back = z.run("roll_back --now");
      NodeAssert.deepEqual([NodeFS.statSync(taken).ino, NodeFS.readFileSync(taken, "base64")], was);
      NodeAssert.match(
        back.stderr,
        /there is a snapshot by that name already, taken in the same second/,
      );
      NodeAssert.match(
        back.stderr,
        new RegExp(
          `${B.slice(0, 12)} migrated the database \\(130 to 131\\): ${A.slice(0, 12)}'s snapshot is back`,
        ),
      );
      NodeAssert.equal(z.read.migration(), 130);
      NodeAssert.equal(back.status, 0, back.stdout + back.stderr);
      NodeAssert.equal(z.read.current(), `releases/${A}`);
    } finally {
      z.done();
    }
  },
);

NodeTest.test(
  "two refusals in one second keep both snapshots set aside, the second under a number of its own",
  host,
  async () => {
    const C = sha(3);
    const second = "20000101T000001Z";
    const z = await zone({ [A]: {}, [B]: {}, [C]: { writes: "written-under-C" } });
    try {
      z.live(A);
      NodeAssert.match(z.run(`switch_to ${B}`).stdout, /so it isn't restarted/);
      NodeFS.writeFileSync(
        z.at("bin/date"),
        `#!/usr/bin/env bash\n[ "$*" != "-u +%Y%m%dT%H%M%SZ" ] || exec echo ${second}\nexec '${which("date")}' "$@"\n`,
        { mode: 0o755 },
      );
      // C's link under B's name is taken: each attempt sets its snapshot of A's aside, both by one name.
      NodeFS.writeFileSync(
        z.at("backups", `222222222222-${second}.sqlite`),
        `taken earlier in ${second}\n`,
      );
      const first = z.at("backups", `111111111111-${second}.sqlite.suspect`);
      NodeAssert.equal(z.run(`switch_to ${C}`).status, 1);
      const was = [NodeFS.statSync(first).ino, NodeFS.readFileSync(first, "base64")];
      const ran = z.run(`switch_to ${C}`);
      NodeAssert.equal(ran.status, 1, ran.stdout + ran.stderr);
      NodeAssert.deepEqual([NodeFS.statSync(first).ino, NodeFS.readFileSync(first, "base64")], was);
      NodeAssert.deepEqual(
        z.read.snapshots().filter((name) => name.includes(second)),
        [
          `111111111111-${second}.sqlite.2.suspect`,
          `111111111111-${second}.sqlite.suspect`,
          `222222222222-${second}.sqlite`,
        ],
      );
    } finally {
      z.done();
    }
  },
);

NodeTest.test("no rollback while the zone's history may miss an event", host, async () => {
  const z = await zone({ [A]: {}, [B]: {} });
  try {
    z.live(A);
    NodeAssert.equal(z.run(`switch_to ${B}`).status, 0);
    for (const mark of ["history.incomplete", "history.pending"]) {
      NodeFS.writeFileSync(z.at("opt", mark), "");
      const back = z.run("roll_back --now");
      NodeAssert.equal(back.status, 1, mark);
      NodeAssert.match(
        back.stderr,
        new RegExp(`nothing goes back: zone t1's history may miss an event \\(.*${mark}\\)`),
      );
      NodeAssert.equal(z.read.current(), `releases/${B}`);
      NodeFS.rmSync(z.at("opt", mark));
    }
  } finally {
    z.done();
  }
});

NodeTest.test(
  "a zone that ran #33's switch: its first release here keeps the one before to go back to",
  host,
  async () => {
    const z = await zone({ [A]: {}, [B]: { writes: "under B" } });
    try {
      // A placed by #33's switch (a placed line, no live one, no start record), and running.
      NodeAssert.equal(z.run(`point ${A} && systemctl restart "$ZONE_UNIT" && answers`).status, 0);
      const onB = z.run(`switch_to ${B}`);
      NodeAssert.equal(onB.status, 0, onB.stdout + onB.stderr);
      const back = z.run("roll_back --now");
      NodeAssert.equal(back.status, 0, back.stdout + back.stderr);
      NodeAssert.equal(z.read.current(), `releases/${A}`);
    } finally {
      z.done();
    }
  },
);

NodeTest.test(
  "inv2a as it is today (one placed line, two releases from before it): a rollback goes to the release placed before",
  host,
  async () => {
    const [afa, b506, c653] = [
      "afa107a1475527282fc44e3f4b70710358fa4f0a",
      "b506b9e651a44f145f84a32e92a58554db3e9416",
      "653cd93834e46f46fc667429a5657693eb6bb8e3",
    ];
    // Folders oldest first, as on Ultra; b506's snapshot from when 653 went in; 653 placed and running.
    const z = await zone({ [afa]: {}, [b506]: {}, [c653]: {} });
    try {
      NodeAssert.equal(z.run(`snapshot ${b506}`).status, 0);
      NodeAssert.equal(
        z.run(`point ${c653} && systemctl restart "$ZONE_UNIT" && answers`).status,
        0,
      );
      NodeAssert.deepEqual(
        NodeFS.readFileSync(z.at("opt/history"), "utf8").trim().split(" ").slice(1),
        ["placed", c653],
      );
      const back = z.run("roll_back --now");
      NodeAssert.equal(back.status, 0, back.stdout + back.stderr);
      NodeAssert.match(
        back.stdout,
        /^the zone's history says nothing went live yet: going back to the release placed before, b506b9e651a4$/m,
      );
      NodeAssert.equal(z.read.current(), `releases/${b506}`);
    } finally {
      z.done();
    }
  },
);

NodeTest.test(
  "after a restart was skipped, a rollback finds the database as the skipped release left it",
  host,
  async () => {
    const C = sha(3);
    const z = await zone({ [A]: {}, [B]: {} });
    try {
      NodeFS.copyFileSync(
        z.at("opt/releases", A, "apps/server/dist/bin.mjs"),
        z.at("opt/releases", B, "apps/server/dist/bin.mjs"),
      );
      z.live(A);
      // B is A's server: in place with no restart. C differs, and restarts.
      NodeAssert.match(z.run(`switch_to ${B}`).stdout, /so it isn't restarted/);
      z.stage(C, { writes: "under C" });
      const onC = z.run(`switch_to ${C}`);
      NodeAssert.equal(onC.status, 0, onC.stdout + onC.stderr);
      NodeAssert.match(onC.stdout, /it is 222222222222's too, the same server/);
      const back = z.run("roll_back --now");
      NodeAssert.equal(back.status, 0, back.stdout + back.stderr);
      NodeAssert.equal(z.read.current(), `releases/${B}`);
    } finally {
      z.done();
    }
  },
);

NodeTest.test(
  "a start while the unit waits to start its server again replaces the supervisor that waits",
  host,
  async () => {
    const z = await zone({ [A]: {} });
    // A supervisor whose server went down, waiting out its restart: alive, and the unit's MainPID 0.
    NodeFS.writeFileSync(
      z.at("waiting.cjs"),
      'require("node:fs").writeFileSync(require("node:path").join(process.env.STATE, "mainpid"), "0");\nsetInterval(() => {}, 1 << 30);\n',
    );
    let waiting = 0;
    try {
      const first = z.run(`point ${A} && systemctl start "$ZONE_UNIT"`, {
        SUPERVISOR: z.at("waiting.cjs"),
      });
      NodeAssert.equal(first.status, 0, first.stdout + first.stderr);
      waiting = Number(NodeFS.readFileSync(z.at("state/supervisor"), "utf8"));
      const started = z.run('systemctl start "$ZONE_UNIT" && answers');
      NodeAssert.equal(started.status, 0, started.stdout + started.stderr);
      NodeAssert.ok(!running(waiting), "the supervisor that waited is gone");
    } finally {
      // Ended here too, so a failing run leaves nothing behind.
      if (waiting > 0) {
        try {
          process.kill(-waiting, "SIGKILL");
        } catch {}
      }
      z.done();
    }
  },
);
