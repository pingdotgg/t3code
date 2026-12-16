// Run: node --test fork/ultra/zone-health.test.ts
// The zone's health check (fork/ultra/zone-health.sh), with systemctl, nft, curl, sleep and flock stood in for: what it
// calls a problem, when it stops the zone, and when it leaves the zone to a release in progress.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { AGENTS, statusLine } from "./agents-update.mjs";

const SCRIPT = NodePath.join(import.meta.dirname, "zone-health.sh");

/**
 * One stand-in for every command: answers from state.json, each list taken one answer per call (the last one stays).
 * tableRounds, when given, is what each look at the walls sees: the first table asked starts a round.
 */
const STAND_IN = `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path");
const dir = process.env.STUB, name = path.basename(process.argv[1]), args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, "calls"), name + " " + args.join(" ") + "\\n");
const statePath = path.join(dir, "state.json"), state = JSON.parse(fs.readFileSync(statePath, "utf8"));
const save = () => fs.writeFileSync(statePath, JSON.stringify(state));
const next = (key) => { const list = state[key]; const value = list.length > 1 ? list.shift() : list[0]; save(); return value; };
if (name === "sleep") process.exit(0);
// The zone's lock, as held: a release holds it exclusively, a backup shared; a shared ask fails only beside an exclusive hold.
if (name === "flock") process.exit(state.held === "release" || (state.held === "backup" && !args.includes("-s")) ? 1 : 0);
// The zone's microVM broker: its socket unit (no answer: not installed), and Docker's VMs by the zone's label.
if (name === "systemctl" && (args[1] ?? "").endsWith("-vm.socket")) {
  const s = args[0] === "is-enabled" ? state.vmSocket : (state.vmActive ?? "inactive");
  if (s) console.log(s);
  process.exit(s === "enabled" || s === "active" ? 0 : 1);
}
// The zone's tunnel, where it has one: active as the test says, and its stop is only written down.
if (name === "systemctl" && (args[1] ?? "").endsWith("-tunnel.service")) {
  if (args[0] !== "is-active") process.exit(0);
  const s = state.tunnel ?? "inactive";
  console.log(s);
  process.exit(s === "active" ? 0 : 3);
}
if (name === "timeout") process.exit(require("node:child_process").spawnSync(args[1], args.slice(2), { stdio: "inherit" }).status ?? 1);
// As another user: what follows its "--", run as it is.
if (name === "runuser") {
  if (state.runuser === "fails") process.exit(1);
  const command = args.slice(args.indexOf("--") + 1);
  process.exit(require("node:child_process").spawnSync(command[0], command.slice(1), { stdio: "inherit" }).status ?? 1);
}
if (name === "docker") {
  if (state.vms === "fails") process.exit(1);
  const ids = args.includes("-aq") ? state.vms.all : state.vms.running;
  if (ids.length) console.log(ids.join("\\n"));
  process.exit(0);
}
if (name === "systemctl" && args[0] === "is-enabled") { console.log(state.enabled); process.exit(state.enabled === "enabled" ? 0 : 1); }
if (name === "systemctl" && args[0] === "is-active") { const s = next("active"); console.log(s); process.exit(s === "active" ? 0 : 3); }
if (name === "systemctl" && args[0] === "stop") process.exit(0);
if (name === "nft") {
  if (state.tableRounds) {
    if (args[3] === "invz_t1") { state.current = next("tableRounds"); save(); }
    process.exit(state.current.includes(args[3]) ? 0 : 1);
  }
  process.exit(state.tables.includes(args[3]) ? 0 : 1);
}
if (name === "curl") { process.stdout.write(next("http")); process.exit(0); }
// The agents updater's journal, as journalctl -o cat prints it.
if (name === "journalctl") { for (const line of state.agents ?? []) console.log(line); process.exit(0); }
process.exit(99);
`;

function check(state: {
  enabled?: string;
  active?: string[];
  tables?: string[];
  tableRounds?: string[][];
  http?: string[];
  held?: "release" | "backup";
  vmSocket?: string;
  vmActive?: string;
  vms?: { running: string[]; all: string[] } | "fails";
  vmConf?: string;
  mounts?: string[];
  /** A tunnel of the zone's (its rule in the zone's folder), active or not. */
  tunnel?: "active" | "inactive";
  /** A metering proxy the zone's agents spend through (the rule for its connections in the zone's folder). */
  meter?: boolean;
  agents?: string[];
  /** The zone's host repositories folder: each name's objects holding a file of that many MiB. */
  repos?: Record<string, number>;
  runuser?: "fails";
}) {
  const stub = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zone-health-"));
  try {
    for (const name of [
      "systemctl",
      "nft",
      "curl",
      "sleep",
      "flock",
      "timeout",
      "docker",
      "journalctl",
      "runuser",
    ])
      NodeFS.writeFileSync(NodePath.join(stub, name), STAND_IN, { mode: 0o755 });
    NodeFS.writeFileSync(
      NodePath.join(stub, "state.json"),
      JSON.stringify({
        enabled: "enabled",
        active: ["active"],
        tables: ["invz_t1", "invz_t1_lo"],
        http: ["200"],
        vms: { running: [], all: [] },
        ...state,
      }),
    );
    // The host's mount table as /proc/1/mountinfo has it: the mount point is the fifth field.
    NodeFS.writeFileSync(
      NodePath.join(stub, "mountinfo"),
      (state.mounts ?? [])
        .map((at, n) => `${40 + n} 25 0:31 / ${at} rw - tmpfs tmpfs rw\n`)
        .join(""),
    );
    if (state.vmConf !== undefined)
      NodeFS.writeFileSync(NodePath.join(stub, "vm.conf"), state.vmConf);
    NodeFS.mkdirSync(NodePath.join(stub, "etc"));
    if (state.tunnel) NodeFS.writeFileSync(NodePath.join(stub, "etc", "tunnel.nft"), "");
    if (state.meter) NodeFS.writeFileSync(NodePath.join(stub, "etc", "meter-lo.nft"), "");
    // Random bytes, which no filesystem stores in less than their size.
    for (const [name, mib] of Object.entries(state.repos ?? {})) {
      NodeFS.mkdirSync(NodePath.join(stub, "repos", name, "objects"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(stub, "repos", name, "objects", "pack"),
        NodeCrypto.randomBytes(mib * 1024 * 1024),
      );
    }
    const ran = NodeChildProcess.spawnSync("bash", [SCRIPT, "t1", "7400"], {
      encoding: "utf8",
      env: {
        PATH: `${stub}:${process.env.PATH ?? ""}`,
        STUB: stub,
        INVZ_LOCK: NodePath.join(stub, "lock"),
        INVZ_MOUNTINFO: NodePath.join(stub, "mountinfo"),
        INVZ_VM_CONF: NodePath.join(stub, "vm.conf"),
        INVZ_ETC: NodePath.join(stub, "etc"),
        INVZ_REPOS: NodePath.join(stub, "repos"),
      },
    });
    const calls = NodeFS.existsSync(NodePath.join(stub, "calls"))
      ? NodeFS.readFileSync(NodePath.join(stub, "calls"), "utf8")
      : "";
    return {
      code: ran.status,
      said: ran.stderr,
      out: ran.stdout,
      calls,
      stopped: calls.includes("systemctl stop invz-t1.service"),
      tunnelStopped: calls.includes("systemctl stop invz-t1-tunnel.service"),
      looked: calls.includes("systemctl is-active"),
    };
  } finally {
    NodeFS.rmSync(stub, { recursive: true, force: true });
  }
}

// What the checks below judge: the exit, the problems said, and what was done about them.
const judged = ({ code, said, stopped, looked }: ReturnType<typeof check>) => ({
  code,
  said,
  stopped,
  looked,
});

NodeTest.test("a zone serving behind both of its tables is healthy", () => {
  NodeAssert.deepEqual(judged(check({})), { code: 0, said: "", stopped: false, looked: true });
});

NodeTest.test("a zone that isn't enabled isn't watched", () => {
  NodeAssert.deepEqual(judged(check({ enabled: "disabled", active: ["inactive"] })), {
    code: 0,
    said: "",
    stopped: false,
    looked: false,
  });
});

NodeTest.test("while a release holds the zone's lock, serving is the release's to judge", () => {
  for (const state of [{ active: ["inactive"] }, { http: ["502"] }]) {
    NodeAssert.deepEqual(
      { ...judged(check({ held: "release", ...state })), looked: true },
      { code: 0, said: "", stopped: false, looked: true },
      JSON.stringify(state),
    );
  }
});

NodeTest.test(
  "while a backup holds the zone's lock (shared), serving is still judged, and alerts",
  () => {
    const { code, said, stopped } = check({ held: "backup", http: ["502"] });
    NodeAssert.equal(code, 1);
    NodeAssert.equal(stopped, false);
    NodeAssert.match(said, /answered 502/);
    NodeAssert.match(NodeFS.readFileSync(SCRIPT, "utf8"), /^flock -s -n 9 \|\| release=yes$/m);
  },
);

NodeTest.test(
  "while a release holds the zone's lock, the walls are still looked at, and a gone one stops the zone",
  () => {
    const { code, said, stopped } = check({ held: "release", tables: ["invz_t1_lo"] });
    NodeAssert.equal(code, 1);
    NodeAssert.ok(stopped);
    NodeAssert.match(said, /table inet invz_t1 is gone/);
  },
);

NodeTest.test(
  "a table of its walls gone while it runs: the zone is stopped, and that's a problem",
  () => {
    for (const [tables, gone] of [
      [["invz_t1_lo"], "invz_t1"],
      [["invz_t1"], "invz_t1_lo"],
    ] as const) {
      const { code, said, stopped } = check({ tables: [...tables] });
      NodeAssert.equal(code, 1);
      NodeAssert.ok(stopped, gone);
      NodeAssert.match(said, new RegExp(`table inet ${gone} is gone`));
      NodeAssert.match(said, /stopped invz-t1\.service \(fail closed\)/);
    }
  },
);

NodeTest.test(
  "a zone's tunnel without one of its tables while it runs is stopped, and that's a problem; the zone goes on",
  () => {
    for (const gone of ["invz_t1_tunnel", "invz_t1_tunnel_lo"]) {
      const tables = ["invz_t1", "invz_t1_lo", "invz_t1_tunnel", "invz_t1_tunnel_lo"].filter(
        (table) => table !== gone,
      );
      const { code, said, stopped, tunnelStopped } = check({ tunnel: "active", tables });
      NodeAssert.equal(code, 1);
      NodeAssert.ok(tunnelStopped, gone);
      NodeAssert.equal(stopped, false);
      NodeAssert.match(said, new RegExp(`table inet ${gone} is gone`));
      NodeAssert.match(said, /stopped invz-t1-tunnel\.service \(fail closed\)/);
    }
  },
);

NodeTest.test(
  "a tunnel behind both of its tables, or one that isn't running, is left as it is",
  () => {
    const both = ["invz_t1", "invz_t1_lo", "invz_t1_tunnel", "invz_t1_tunnel_lo"];
    for (const [tunnel, tables] of [
      ["active", both],
      ["inactive", ["invz_t1", "invz_t1_lo"]],
    ] as const) {
      const { code, tunnelStopped } = check({ tunnel, tables: [...tables] });
      NodeAssert.equal(code, 0, tunnel);
      NodeAssert.equal(tunnelStopped, false);
    }
  },
);

NodeTest.test(
  "the rule that lands a zone's connections to its metering proxy on that proxy alone is a wall: gone, the zone stops",
  () => {
    NodeAssert.equal(
      check({ meter: true, tables: ["invz_t1", "invz_t1_lo", "invz_t1_meter"] }).code,
      0,
    );
    const { code, said, stopped } = check({ meter: true, tables: ["invz_t1", "invz_t1_lo"] });
    NodeAssert.equal(code, 1);
    NodeAssert.ok(stopped);
    NodeAssert.match(said, /table inet invz_t1_meter is gone/);
  },
);

NodeTest.test(
  "a table gone for a moment, as when it's reloaded, isn't a problem: it's looked at again",
  () => {
    const { code, stopped } = check({ tableRounds: [["invz_t1_lo"], ["invz_t1", "invz_t1_lo"]] });
    NodeAssert.equal(code, 0);
    NodeAssert.equal(stopped, false);
  },
);

NodeTest.test("a zone that runs but doesn't answer is a problem, and isn't stopped", () => {
  const { code, said, stopped } = check({ http: ["502"] });
  NodeAssert.equal(code, 1);
  NodeAssert.equal(stopped, false);
  NodeAssert.match(said, /answered 502 for 60 s/);
});

NodeTest.test(
  "it waits for an answer longer than a release does, so a slow healthy start never alerts",
  () => {
    // A release waits for its answer in switch.sh (release.sh's).
    const release = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "switch.sh"), "utf8");
    const waits = /answers\(\) \{ for _ in \$\(seq 1 (\d+)\); do .*?sleep ([\d.]+); done/.exec(
      release,
    );
    NodeAssert.ok(waits, "switch.sh's answers() as it is");
    const own = /^TRIES=(\d+) INTERVAL=(\d+)$/m.exec(NodeFS.readFileSync(SCRIPT, "utf8"));
    NodeAssert.ok(own);
    NodeAssert.ok(Number(own[1]) * Number(own[2]) >= 2 * Number(waits[1]) * Number(waits[2]));
  },
);

NodeTest.test("a zone that is restarting (a deploy) is looked at again before it counts", () => {
  NodeAssert.deepEqual(judged(check({ active: ["activating", "active"] })), {
    code: 0,
    said: "",
    stopped: false,
    looked: true,
  });
});

NodeTest.test("a zone that stays down is a problem", () => {
  const { code, said, stopped } = check({ active: ["inactive"] });
  NodeAssert.equal(code, 1);
  NodeAssert.equal(stopped, false);
  NodeAssert.match(said, /invz-t1\.service is inactive/);
});

const read = (name: string) =>
  NodeFS.readFileSync(NodePath.join(import.meta.dirname, name), "utf8");
NodeTest.test(
  "setup installs the check as root's and starts its timer; a problem alerts the owner",
  () => {
    const setup = read("setup.sh");
    NodeAssert.ok(
      setup.includes('install -m 755 "$HERE/zone-health.sh" /usr/local/lib/invz/zone-health.sh'),
    );
    NodeAssert.ok(setup.includes('systemctl enable --now "invz-$INVAPP_ZONE-health.timer"'));
    const service = read("invz-health.service").split("\n");
    NodeAssert.ok(service.includes("OnFailure=sovware-alert@%n.service"));
    NodeAssert.ok(service.includes("ExecStart=/usr/local/lib/invz/zone-health.sh @ZONE@ @PORT@"));
    const timer = read("invz-health.timer").split("\n");
    NodeAssert.ok(timer.includes("OnUnitActiveSec=5min"));
    NodeAssert.ok(timer.includes("OnBootSec=5min"));
  },
);

NodeTest.test("the zone's lock is root's alone, an older one tightened", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zone-health-lock-"));
  try {
    const script = NodeFS.readFileSync(SCRIPT, "utf8");
    const lines = script.split("\n");
    const made = lines.findIndex((line) =>
      line.startsWith('(umask 077 && : >> "$LOCK") && chmod 600 "$LOCK"'),
    );
    const opened = lines.findIndex((line) => line === 'exec 9> "$LOCK"');
    NodeAssert.ok(made !== -1 && made < opened, "made root's alone before it is opened");
    const older = NodePath.join(dir, "older.lock");
    NodeFS.writeFileSync(older, "");
    NodeFS.chmodSync(older, 0o644);
    NodeChildProcess.execFileSync("bash", ["-c", `LOCK='${older}'; ${lines[made]}`]);
    NodeAssert.equal(NodeFS.statSync(older).mode & 0o777, 0o600);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

NodeTest.test(
  "each look reports the zone's microVM broker: its socket, its VMs and their pins, and none of it fails the check",
  () => {
    // The report's VMs line (the agents' follows it).
    const vms = (out: string) => out.split("\n").find((line) => line.startsWith("zone t1: VMs: "));
    // Nothing of the broker installed yet: no socket unit, no VM, no pin.
    const none = check({});
    NodeAssert.equal(none.code, 0);
    NodeAssert.equal(
      vms(none.out),
      "zone t1: VMs: socket not installed (inactive); 0 running, 0 in all; 0 pins",
    );
    // In use: the pins under the broker's state folder are counted, not the folder's own mount, nor another zone's.
    const used = check({
      vmSocket: "enabled",
      vmActive: "active",
      vms: { running: ["a1", "b2"], all: ["a1", "b2", "c3"] },
      mounts: [
        "/run/invz-vm/t1",
        "/run/invz-vm/t1/0123456789ab/project",
        "/run/invz-vm/t1/0123456789ab/worktrees",
        "/run/invz-vm/t1/abcdef012345/project",
        "/run/invz-vm/t1/abcdef012345/worktrees",
        "/run/invz-vm/t10/0123456789ab/project",
        "/home",
      ],
    });
    NodeAssert.equal(used.code, 0);
    // Docker only ever within its 10 s: a daemon that hangs must not hold the unit into its timeout, an alert.
    const docker = used.calls.split("\n").filter((call) => call.includes("docker ps"));
    NodeAssert.deepEqual(docker, [
      "timeout 10 docker ps -q --filter label=invz.zone=t1",
      "docker ps -q --filter label=invz.zone=t1",
      "timeout 10 docker ps -aq --filter label=invz.zone=t1",
      "docker ps -aq --filter label=invz.zone=t1",
    ]);
    NodeAssert.equal(
      vms(used.out),
      "zone t1: VMs: socket enabled (active); 2 running, 3 in all; 4 pins",
    );
    // vm.conf's state folder, where it names one, read as the broker reads it: the value stripped, CRLF or trailing spaces
    // and all, and the last setting the one that counts.
    for (const vmConf of [
      "state = /var/lib/invz-vm/t1\n",
      "state = /var/lib/invz-vm/t1   \n",
      "state = /var/lib/invz-vm/t1\r\n",
      "state = /run/elsewhere\n  state =   /var/lib/invz-vm/t1 \t\n",
    ]) {
      const moved = check({ vmConf, mounts: ["/var/lib/invz-vm/t1/0123456789ab/project"] });
      NodeAssert.match(vms(moved.out) ?? "", /; 1 pins$/, JSON.stringify(vmConf));
    }
    // Docker that doesn't answer is reported, and alerts no one; a zone's own problem still does, the report beside it.
    const blind = check({ vms: "fails" });
    NodeAssert.equal(blind.code, 0);
    NodeAssert.match(blind.out, /; \? running, \? in all;/);
    const down = check({ vms: "fails", http: ["502"] });
    NodeAssert.equal(down.code, 1);
    NodeAssert.match(down.said, /answered 502/);
    NodeAssert.match(down.out, /^zone t1: VMs: /);
  },
);

NodeTest.test(
  "each look says where the zone's agents stand, by their updater's last word on each: never a problem",
  () => {
    const said = check({
      agents: [
        "claude: on 2.1.337, no proof on record",
        "claude: 2.1.339: proof failed (haiku, 0.1 s, a reply of 33 bytes)",
        "claude: 2.1.339: kept unproven: not signed in",
        "opencode: 2.4.6: proof passed (offline: its --help, 0.4 s)",
        "opencode: on 2.4.6, proven offline",
        "claude: on 2.1.339, unproven: not signed in",
        // Not a status line of the updater's: never read.
        "codex: on 9.9.9, proven",
        "claude: on 2.1.339, proven\u001b[2J",
      ],
    });
    NodeAssert.equal(said.code, 0);
    NodeAssert.equal(said.said, "");
    NodeAssert.ok(
      said.out
        .split("\n")
        .includes(
          "zone t1: agents: claude on 2.1.339, unproven: not signed in; opencode on 2.4.6, proven offline",
        ),
      said.out,
    );
    // A newer build held back: the build before's line says why, and the health line passes it on.
    const held =
      "claude: on 2.1.337, proven, held back from 2.1.339 (it failed its proof, which 2.1.337 passes)";
    NodeAssert.ok(
      check({ agents: [held] })
        .out.split("\n")
        .includes(`zone t1: agents: ${held.replace("claude: on", "claude on")}`),
    );
    // An updater that has said nothing yet: said so.
    NodeAssert.ok(
      check({ agents: [] }).out.split("\n").includes("zone t1: agents: no word from their updater"),
    );
  },
);

NodeTest.test(
  "a held status line too long for the health check is cut in its held reason, never its version or state",
  () => {
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "held-line-"));
    try {
      // Two release versions of 35 characters, a provider outage on record, and an offline self-test's hold.
      const live = "123456789012.12345678901.1234567890";
      const target = "123456789012.12345678901.1234567891";
      const state = "unproven: https://api.anthropic.com doesn't answer";
      NodeFS.mkdirSync(NodePath.join(home, ".local/bin"), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(home, ".local/lib/agents"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(home, ".local/bin/claude"),
        `#!/bin/sh\necho "${live} (Claude Code)"\n`,
        { mode: 0o755 },
      );
      NodeFS.writeFileSync(
        NodePath.join(home, ".local/lib/agents/claude.proof"),
        JSON.stringify({ version: live, state }),
      );
      const claude = AGENTS.find((agent) => agent.command === "claude")!;
      const line = statusLine(
        claude,
        home,
        `held back from ${target} (it failed its offline self-test, which ${live} passes)`,
      )!;
      // An older line of the agent's before it in the journal: the health check reports the new one.
      const health = check({ agents: ["claude: on 2.1.337, proven", line] })
        .out.split("\n")
        .find((one) => one.startsWith("zone t1: agents: "));
      const stands = `zone t1: agents: claude on ${live}, ${state}, held back from ${target} (`;
      NodeAssert.ok(health?.startsWith(stands), health);
      NodeAssert.ok(health.endsWith("..."), health);
      NodeAssert.ok(health.length - `zone t1: agents: claude on ${live}, `.length <= 160, health);
    } finally {
      NodeFS.rmSync(home, { recursive: true, force: true });
    }
  },
);

NodeTest.test(
  "each look reports the zone's host repositories by their objects' size, read as the zone's user: never a name, nor a problem",
  () => {
    const repos = (out: string) =>
      out.split("\n").find((line) => line.startsWith("zone t1: host repositories: "));
    const named = (digit: string) => `${digit.repeat(64)}.git`;
    // No routed project has captured yet.
    NodeAssert.equal(repos(check({}).out), "zone t1: host repositories: none");
    // Only names a host repository has (hostRepositoryPath, apps/server/src/fork/hostRepository.ts): a sha256 and .git.
    const held = { [named("a")]: 3, [named("1")]: 1, [named("b")]: 2, "notes.git": 5, x: 7 };
    const some = check({ repos: held });
    NodeAssert.equal(some.code, 0);
    NodeAssert.equal(
      repos(some.out),
      "zone t1: host repositories: 3, 6 MiB in all; largest first 3, 2, 1 MiB",
    );
    NodeAssert.doesNotMatch(some.out, /[0-9a-f]{64}|notes/);
    // As the zone's user, so a link of theirs leads nowhere they couldn't read; within 30 s, on one filesystem.
    NodeAssert.match(
      some.calls,
      /^timeout 30 runuser -u invz-t1 -- env -i PATH=\/usr\/bin:\/bin LC_ALL=C du -skx \S+\/objects \S+\/objects \S+\/objects$/m,
    );
    // du that gives no sizes: said so, and alerts no one.
    const blind = check({ repos: held, runuser: "fails" });
    NodeAssert.equal(blind.code, 0);
    NodeAssert.equal(repos(blind.out), "zone t1: host repositories: 3, their size unknown");
    // Its unit sees the zone's home no further than that folder, read-only.
    const service = read("invz-health.service").split("\n");
    NodeAssert.ok(service.includes("ProtectHome=tmpfs"));
    NodeAssert.ok(service.includes("BindReadOnlyPaths=-/home/invz-@ZONE@/.invz/repos"));
  },
);
