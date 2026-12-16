// end-left.sh ends, by PID, what a gate's tests left running (servers outlived their gate, its folder deleted, and loaded
// later gates), and nothing else; tests.sh runs it at a gate's start and end, and keeps each suite's processes its own.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

const SCRIPT = NodePath.join(import.meta.dirname, "end-left.sh");
const TESTS = NodePath.join(import.meta.dirname, "tests.sh");
const linux =
  NodeChildProcess.spawnSync("uname", [], { encoding: "utf8" }).stdout.trim() === "Linux"
    ? {}
    : { skip: "reads /proc: Linux alone" };

/** A process left in <cwd>, as a test's server is: detached, nobody waiting on it. */
function leave(cwd: string): number {
  const child = NodeChildProcess.spawn("sleep", ["300"], { cwd, detached: true, stdio: "ignore" });
  child.unref();
  return child.pid!;
}

/** Whether it still runs: a zombie, ended and not yet reaped, doesn't. */
function running(pid: number): boolean {
  try {
    return !/^State:\s+Z/mu.test(NodeFS.readFileSync(`/proc/${pid}/status`, "utf8"));
  } catch {
    return false;
  }
}

const end = (...args: string[]) =>
  NodeChildProcess.spawnSync("bash", [SCRIPT, ...args], { encoding: "utf8" });

NodeTest.test(
  "what a gate whose folder is gone left is ended, and a gate still there keeps its own",
  linux,
  (t) => {
    const gates = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "gates-"));
    const left: number[] = [];
    t.after(() => {
      for (const pid of left) if (running(pid)) process.kill(pid, "SIGKILL");
      NodeFS.rmSync(gates, { recursive: true, force: true });
    });
    NodeFS.mkdirSync(NodePath.join(gates, "inv2-old", "apps"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(gates, "inv2-live"));
    const old = leave(NodePath.join(gates, "inv2-old", "apps"));
    const live = leave(NodePath.join(gates, "inv2-live"));
    left.push(old, live);
    NodeFS.rmSync(NodePath.join(gates, "inv2-old"), { recursive: true, force: true });
    const said = end("--gone", gates);
    NodeAssert.equal(said.status, 0, said.stderr);
    NodeAssert.match(
      said.stdout,
      new RegExp(
        `^ended, left by a gate whose folder is gone \\(inv2-old\\): ${old} sleep, in ${gates}/inv2-old/apps \\(deleted\\)$`,
        "mu",
      ),
    );
    NodeAssert.equal(running(old), false, "the old gate's process is ended");
    NodeAssert.equal(running(live), true, "a gate still there keeps its own");
    NodeAssert.doesNotMatch(said.stdout, new RegExp(`: ${live} `, "u"));
  },
);

NodeTest.test(
  "what still runs in a gate's own folder once its suites are done is ended, and nothing outside it",
  linux,
  (t) => {
    const gate = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "gate-"));
    const outside = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "elsewhere-"));
    const left: number[] = [];
    t.after(() => {
      for (const pid of left) if (running(pid)) process.kill(pid, "SIGKILL");
      NodeFS.rmSync(gate, { recursive: true, force: true });
      NodeFS.rmSync(outside, { recursive: true, force: true });
    });
    const inside = leave(gate);
    const other = leave(outside);
    left.push(inside, other);
    const said = end("--in", gate);
    NodeAssert.equal(said.status, 0, said.stderr);
    NodeAssert.match(
      said.stdout,
      new RegExp(`^ended, left by this run: ${inside} sleep, in ${gate}$`, "mu"),
    );
    NodeAssert.equal(running(inside), false);
    NodeAssert.equal(running(other), true);
    // Nothing left: nothing said.
    NodeAssert.equal(end("--in", gate).stdout, "");
  },
);

NodeTest.test(
  "a process gone between its discovery and its start time's read is passed over, not the end of the sweep",
  linux,
  () => {
    // end-left.sh's own started(), under its own shell options, for a PID with no process.
    const started = /^started\(\) \{.*\}$/mu.exec(NodeFS.readFileSync(SCRIPT, "utf8"))?.[0];
    NodeAssert.ok(started, "end-left.sh defines started");
    const said = NodeChildProcess.spawnSync(
      "bash",
      ["-c", `set -euo pipefail\n${started}\nstart=$(started 999999999)\necho "read: [$start]"`],
      { encoding: "utf8" },
    );
    NodeAssert.equal(said.status, 0, said.stderr);
    NodeAssert.equal(said.stdout, "read: []\n");
  },
);

NodeTest.test("end-left.sh takes one mode and an absolute folder", linux, () => {
  for (const args of [[], ["--gone"], ["--in", "relative"], ["--all", "/tmp"]])
    NodeAssert.equal(end(...args).status, 2, args.join(" "));
});

NodeTest.test(
  "tests.sh ends what earlier gates left, keeps each suite's processes its own, and ends its own at the end",
  () => {
    const text = NodeFS.readFileSync(TESTS, "utf8");
    NodeAssert.match(
      text,
      /^NET="bwrap --unshare-net --unshare-user --unshare-pid --die-with-parent /mu,
      "a network suite's processes die with it",
    );
    NodeAssert.match(
      text,
      /bash fork\/ultra\/end-left\.sh --gone "\$HOME\/gates"/u,
      "what earlier gates left, at the start",
    );
    NodeAssert.match(
      text,
      /bash fork\/ultra\/end-left\.sh --in "\$CHECKOUT"/u,
      "its own, at the end of a gate",
    );
    NodeAssert.match(text, /setsid --wait/u, "each other suite in a process group of its own");
    NodeAssert.match(text, /left by \$suite/u, "what a suite left is said by its name");
  },
);

NodeTest.test(
  "a suite that leaves a process behind has it ended by its group, said by the suite's name",
  linux,
  (t) => {
    const out = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "suite-"));
    t.after(() => NodeFS.rmSync(out, { recursive: true, force: true }));
    const text = NodeFS.readFileSync(TESTS, "utf8");
    // tests.sh's own run() and end_suite(), as it defines them, around a suite that starts a sleep and exits.
    const lead = /^LEAD=.*$/mu.exec(text)?.[0];
    const endSuite = /^end_suite\(\) \{[\s\S]*?^\}$/mu.exec(text)?.[0];
    const run = /^run\(\) \{[\s\S]*?^\}$/mu.exec(text)?.[0];
    NodeAssert.ok(lead && endSuite && run, "tests.sh defines LEAD, end_suite and run");
    const script = [
      lead,
      endSuite,
      run,
      `OUT='${out}' NICE=0 NET= NET_SUITES=none`,
      `run stub '${out}' sh -c 'sleep 300 & echo "$!" > "${out}/sleep.pid"' --`,
    ].join("\n");
    const said = NodeChildProcess.spawnSync("bash", ["-c", script], { encoding: "utf8" });
    NodeAssert.equal(said.status, 0, said.stderr);
    const pid = Number(NodeFS.readFileSync(NodePath.join(out, "sleep.pid"), "utf8"));
    NodeAssert.match(said.stdout, new RegExp(`^left by stub: ${pid} sleep$`, "mu"));
    NodeAssert.match(said.stdout, /^stub exit 0$/mu);
    NodeAssert.equal(running(pid), false, "the suite's leftover is ended");
  },
);

NodeTest.test(
  "a run's teardown ends what its tests left in its checkout, a gate's or not",
  linux,
  (t) => {
    const checkout = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "checkout-"));
    const temporary = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "run-tmp-"));
    const left: number[] = [];
    t.after(() => {
      for (const pid of left) if (running(pid)) process.kill(pid, "SIGKILL");
      NodeFS.rmSync(checkout, { recursive: true, force: true });
      NodeFS.rmSync(temporary, { recursive: true, force: true });
    });
    const pid = leave(checkout);
    left.push(pid);
    // tests.sh's own teardown, as it defines it, in a run with no --release.
    const teardown = /^teardown\(\) \{[\s\S]*?^\}$/mu.exec(NodeFS.readFileSync(TESTS, "utf8"))?.[0];
    NodeAssert.ok(teardown, "tests.sh defines teardown");
    const said = NodeChildProcess.spawnSync(
      "bash",
      ["-c", `${teardown}\nunset RELEASE; CHECKOUT='${checkout}' TMPDIR='${temporary}'; teardown`],
      { cwd: NodePath.join(import.meta.dirname, "../.."), encoding: "utf8" },
    );
    NodeAssert.equal(said.status, 0, said.stderr);
    NodeAssert.match(
      said.stdout,
      new RegExp(`^ended, left by this run: ${pid} sleep, in ${checkout}$`, "mu"),
    );
    NodeAssert.equal(running(pid), false);
    NodeAssert.equal(NodeFS.existsSync(temporary), false, "its temporary folder goes too");
  },
);

NodeTest.test(
  "a process that ignores TERM is ended at KILL, and said so once it's gone",
  linux,
  async (t) => {
    const gate = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "gate-stubborn-"));
    const left: number[] = [];
    t.after(() => {
      for (const pid of left) if (running(pid)) process.kill(pid, "SIGKILL");
      NodeFS.rmSync(gate, { recursive: true, force: true });
    });
    const child = NodeChildProcess.spawn(
      "bash",
      ["-c", "trap '' TERM; echo ready; while :; do sleep 1; done"],
      {
        cwd: gate,
        detached: true,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    child.unref();
    left.push(child.pid!);
    // TERM before the trap is set would end it at TERM: wait for the trap.
    await NodeEvents.once(child.stdout, "data");
    child.stdout.destroy();
    const said = end("--in", gate);
    NodeAssert.equal(said.status, 0, said.stderr);
    NodeAssert.match(
      said.stdout,
      new RegExp(`^ended, left by this run: ${child.pid} bash, in ${gate} \\(at KILL\\)$`, "mu"),
    );
    NodeAssert.equal(running(child.pid!), false);
  },
);
