/* oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Spawns a real process tree for /proc; a record goes to the test log. */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import { describe, expect, it } from "vite-plus/test";

import { stopZygotesBeforeExit } from "./DesktopExitChildren.ts";

// The fork's copy of upstream's zygote test (DesktopExitChildren.test.ts), which flaked once in CI
// with the zygote still running. Same scenario and checks; a failure names the zygote's state,
// pending signals and where it was found. Upstream's copy stays as upstream's (fork/AGENTS.md).

const procState = (pid: number) => {
  try {
    const stat = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.charAt(stat.lastIndexOf(")") + 2);
  } catch {
    return "gone";
  }
};

const isRunning = (pid: number) => !["Z", "X", "gone"].includes(procState(pid));

// The state alone can't say whether SIGKILL was sent (a fresh, unsignalled sleep can be R); a set
// bit 9 (0x100) in these pending masks says one is queued.
const pendingSignals = (pid: number) =>
  readOr(`/proc/${pid}/status`, "")
    .split("\n")
    .filter((line) => line.startsWith("SigPnd:") || line.startsWith("ShdPnd:"))
    .join(" ");

const readOr = (path: string, fallback: string) => {
  try {
    return NodeFS.readFileSync(path, "utf8");
  } catch {
    return fallback;
  }
};

// What stopZygotesBeforeExit reads. proc(5) calls these files unreliable unless the children are
// stopped, so they are compared with a scan of every process's parent.
const taskChildren = (pid: number) =>
  NodeFS.readdirSync(`/proc/${pid}/task`).flatMap((task) =>
    readOr(`/proc/${pid}/task/${task}/children`, "")
      .split(" ")
      .filter((value) => value.trim() !== "")
      .map(Number),
  );

const childrenByParentScan = (pid: number) =>
  NodeFS.readdirSync("/proc")
    .filter((entry) => /^\d+$/.test(entry))
    .filter((entry) => {
      const stat = readOr(`/proc/${entry}/stat`, "");
      return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]) === pid;
    })
    .map(Number);

describe.runIf(NodeFS.existsSync("/proc/self/task"))(
  "stopZygotesBeforeExit (fork diagnostics)",
  () => {
    it("kills zygote children before returning and leaves other helpers running", async () => {
      const spawnTitled = async (title: string) => {
        const child = NodeChildProcess.spawn("sleep", ["60"], { argv0: title, stdio: "ignore" });
        await new Promise((resolve) => child.once("spawn", resolve));
        return child;
      };
      const zygote = await spawnTitled("/opt/T3 Code/t3code --type=zygote --no-sandbox");
      const utility = await spawnTitled("/opt/T3 Code/t3code --type=utility");
      try {
        const listed = taskChildren(process.pid).includes(zygote.pid!);
        const scanned = childrenByParentScan(process.pid).includes(zygote.pid!);
        // A record in the log, not a check: a miss here is the production bug's evidence, and
        // asserting on it would make this test flake the way the one it watches does.
        if (listed !== scanned) {
          console.warn(`zygote ${zygote.pid}: task children=${listed}, parent scan=${scanned}`);
        }
        stopZygotesBeforeExit(process.pid);

        expect(
          isRunning(zygote.pid!),
          `zygote ${zygote.pid} state=${procState(zygote.pid!)} ${pendingSignals(zygote.pid!)} ` +
            `cmdline=${JSON.stringify(readOr(`/proc/${zygote.pid}/cmdline`, "gone"))} ` +
            `before: task children=${listed} parent scan=${scanned}; ` +
            `after: task children=${taskChildren(process.pid).includes(zygote.pid!)} parent scan=${childrenByParentScan(process.pid).includes(zygote.pid!)}`,
        ).toBe(false);
        expect(isRunning(utility.pid!)).toBe(true);
      } finally {
        zygote.kill("SIGKILL");
        utility.kill("SIGKILL");
      }
    });
  },
);
