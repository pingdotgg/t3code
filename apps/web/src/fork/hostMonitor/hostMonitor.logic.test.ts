import type { HostMonitorProcess } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildProcessTree,
  flattenFocusedProcessTree,
  flattenProcessList,
  formatDuration,
  pressureLevel,
  resolveSnapshotReceivedAt,
  splitCommandDisplay,
  type FocusedTreeOptions,
  type ProcessListOptions,
} from "./hostMonitor.logic";

function triplet(live: number | null, ewma30s = live, ewma5m = live) {
  return { live, ewma30s, ewma5m };
}

function makeProcess(
  pid: number,
  ppid: number,
  overrides: Partial<HostMonitorProcess> & { cpu?: number; rss?: number } = {},
): HostMonitorProcess {
  const { cpu = 0, rss = 0, ...rest } = overrides;
  return {
    pid,
    ppid,
    startTimeTicks: String(pid * 10),
    uid: 1000,
    user: "dev",
    name: `proc-${pid}`,
    command: `/usr/bin/proc-${pid}`,
    uptimeSeconds: 60,
    isT3Process: false,
    cpuPercent: triplet(cpu),
    rssBytes: triplet(rss),
    ...rest,
  };
}

const listDefaults: ProcessListOptions = {
  sortBy: "cpu",
  sortDir: "desc",
  searchQuery: "",
};

const focusedDefaults: Omit<FocusedTreeOptions, "targetKey"> = {
  sortBy: "cpu",
  sortDir: "desc",
  collapsedKeys: new Set(),
};

// 1 ─┬─ 2 (cpu 5, rss 200) ─┬─ 4 (cpu 50, rss 400)
//    │                      └─ 5 (cpu 10, rss 150)
//    └─ 3 (cpu 20, rss 300)
const processes = [
  makeProcess(1, 0, { cpu: 1, rss: 100, uptimeSeconds: 900 }),
  makeProcess(2, 1, { cpu: 5, rss: 200, uptimeSeconds: 300 }),
  makeProcess(3, 1, { cpu: 20, rss: 300, name: "worker", user: "svc", uptimeSeconds: 600 }),
  makeProcess(4, 2, {
    cpu: 50,
    rss: 400,
    command: "/opt/tool --serve",
    uptimeSeconds: 120,
  }),
  makeProcess(5, 2, { cpu: 10, rss: 150, uptimeSeconds: null }),
];

describe("buildProcessTree", () => {
  it("nests by parent pid and rolls subtree totals up", () => {
    const [root] = buildProcessTree(processes, "live");
    expect(root!.process.pid).toBe(1);
    expect(root!.descendantCount).toBe(4);
    expect(root!.subtree.cpu).toBe(86);
    expect(root!.subtree.rss).toBe(1150);
    const two = root!.children.find((child) => child.process.pid === 2)!;
    expect(two.subtree.cpu).toBe(65);
    expect(two.descendantCount).toBe(2);
  });

  it("promotes orphans to roots and cuts pid cycles at the smallest pid", () => {
    const forest = buildProcessTree(
      [
        makeProcess(10, 999),
        makeProcess(20, 22),
        makeProcess(21, 20),
        makeProcess(22, 21),
        makeProcess(30, 30),
      ],
      "live",
    );
    expect(forest.map((node) => node.process.pid).toSorted((a, b) => a - b)).toEqual([10, 20, 30]);
    const cycleRoot = forest.find((node) => node.process.pid === 20)!;
    expect(cycleRoot.descendantCount).toBe(2);
  });

  it("reads the chosen average mode", () => {
    const [root] = buildProcessTree(
      [makeProcess(1, 0, { cpuPercent: triplet(10, 20, 30) })],
      "ewma5m",
    );
    expect(root!.self.cpu).toBe(30);
  });

  it("keeps an unmeasured cpu as null and sorts it after measured values", () => {
    const forest = buildProcessTree(
      [
        makeProcess(1, 0, { cpuPercent: triplet(null) }),
        makeProcess(2, 0, { cpu: 3 }),
        makeProcess(3, 0, { cpuPercent: triplet(null) }),
        makeProcess(4, 3, { cpu: 7 }),
      ],
      "live",
    );
    const byPid = new Map(forest.map((node) => [node.process.pid, node]));
    expect(byPid.get(1)!.self.cpu).toBeNull();
    expect(byPid.get(3)!.subtree.cpu).toBe(7);
    const order = (sortDir: "asc" | "desc") =>
      flattenProcessList(forest, { ...listDefaults, sortDir }).map((row) => row.process.pid);
    expect(order("desc")).toEqual([4, 2, 1, 3]);
    expect(order("asc")).toEqual([2, 4, 1, 3]);
  });
});

describe("flattenProcessList", () => {
  const forest = buildProcessTree(processes, "live");
  const pids = (options: Partial<ProcessListOptions> = {}) =>
    flattenProcessList(forest, { ...listDefaults, ...options }).map((row) => row.process.pid);

  it("sorts flat rows by cpu, memory, uptime, pid, and displayed program name", () => {
    expect(pids()).toEqual([4, 3, 5, 2, 1]);
    expect(pids({ sortBy: "memory", sortDir: "desc" })).toEqual([4, 3, 2, 5, 1]);
    expect(pids({ sortBy: "uptime", sortDir: "desc" })).toEqual([1, 3, 2, 4, 5]);
    expect(pids({ sortBy: "uptime", sortDir: "asc" })).toEqual([4, 2, 3, 1, 5]);
    expect(pids({ sortBy: "pid", sortDir: "asc" })).toEqual([1, 2, 3, 4, 5]);
    // By the shown program, so pid 3 sorts as `proc-3` and pid 4 as `tool`.
    expect(pids({ sortBy: "name", sortDir: "asc" })).toEqual([1, 2, 3, 5, 4]);
  });

  it("filters by name, command, user, and pid", () => {
    expect(pids({ searchQuery: "SERVE" })).toEqual([4]);
    expect(pids({ searchQuery: "svc" })).toEqual([3]);
    expect(pids({ searchQuery: "worker" })).toEqual([3]);
    expect(pids({ searchQuery: "5" })).toEqual([5]);
    expect(pids({ searchQuery: "nothing-matches" })).toEqual([]);
  });
});

describe("flattenFocusedProcessTree", () => {
  const forest = buildProcessTree(processes, "live");

  it("shows only the root-to-target ancestor chain, target, and descendants", () => {
    const { rows, target, totalCount } = flattenFocusedProcessTree(forest, {
      ...focusedDefaults,
      targetKey: "2:20",
    });
    expect(target?.process.pid).toBe(2);
    expect(totalCount).toBe(4);
    expect(rows.map((row) => [row.process.pid, row.depth, row.isTarget])).toEqual([
      [1, 0, false],
      [2, 1, true],
      [4, 2, false],
      [5, 2, false],
    ]);
    // Sibling pid 3 is excluded.
    expect(rows.some((row) => row.process.pid === 3)).toBe(false);
    expect(rows[0]!.hasChildren).toBe(true);
    expect(rows[2]!.hasChildren).toBe(false);
  });

  it("excludes siblings of every ancestor when focusing on a leaf", () => {
    const { rows, target, totalCount } = flattenFocusedProcessTree(forest, {
      ...focusedDefaults,
      targetKey: "4:40",
    });
    expect(target?.process.command).toBe("/opt/tool --serve");
    expect(totalCount).toBe(3);
    expect(rows.map((row) => [row.process.pid, row.depth, row.isTarget])).toEqual([
      [1, 0, false],
      [2, 1, false],
      [4, 2, true],
    ]);
    expect(rows[2]!.hasChildren).toBe(false);
  });

  it("rolls up only focused descendants while keeping totalCount and live target stable", () => {
    const collapsedTarget = flattenFocusedProcessTree(forest, {
      ...focusedDefaults,
      targetKey: "2:20",
      collapsedKeys: new Set(["2:20"]),
    });
    expect(collapsedTarget.target?.process.pid).toBe(2);
    expect(collapsedTarget.totalCount).toBe(4);
    expect(collapsedTarget.rows.map((row) => row.process.pid)).toEqual([1, 2]);
    const two = collapsedTarget.rows[1]!;
    expect(two.expanded).toBe(false);
    expect(two.rolledUpCount).toBe(2);
    expect(two.metrics.cpu).toBe(65);
    expect(two.metrics.rss).toBe(750);

    // Collapsing root pid 1 must NOT include unrelated sibling pid 3 (cpu 20, rss 300).
    const collapsedAncestor = flattenFocusedProcessTree(forest, {
      ...focusedDefaults,
      targetKey: "2:20",
      collapsedKeys: new Set(["1:10"]),
    });
    expect(collapsedAncestor.target?.process.pid).toBe(2);
    expect(collapsedAncestor.totalCount).toBe(4);
    expect(collapsedAncestor.rows.map((row) => row.process.pid)).toEqual([1]);
    const root = collapsedAncestor.rows[0]!;
    expect(root.expanded).toBe(false);
    expect(root.rolledUpCount).toBe(3);
    expect(root.metrics.cpu).toBe(66);
    expect(root.metrics.rss).toBe(850);
  });

  it("returns empty when the target process has exited", () => {
    const tree = flattenFocusedProcessTree(forest, {
      ...focusedDefaults,
      targetKey: "999:9990",
    });
    expect(tree).toEqual({ rows: [], target: null, totalCount: 0 });
  });
});

describe("splitCommandDisplay", () => {
  it("shows the executable basename and its arguments", () => {
    expect(splitCommandDisplay("/usr/bin/node /srv/app.js --port 3000", "node")).toEqual({
      program: "node",
      args: "/srv/app.js --port 3000",
    });
    expect(splitCommandDisplay("python3 -m pytest", "python3")).toEqual({
      program: "python3",
      args: "-m pytest",
    });
  });

  it("falls back to the process name for an empty command line", () => {
    expect(splitCommandDisplay("   ", "kworker/0:1")).toEqual({ program: "kworker/0:1", args: "" });
  });

  it("replaces a thread comm such as MainThread with the executable", () => {
    expect(splitCommandDisplay("  /opt/app/bin/agent  serve  --watch ", "MainThread")).toEqual({
      program: "agent",
      args: "serve  --watch",
    });
  });

  it("keeps bracketed process titles together as the program label", () => {
    expect(splitCommandDisplay("[lxc monitor] /var/lib/containers app", "lxc-monitord")).toEqual({
      program: "[lxc monitor]",
      args: "/var/lib/containers app",
    });
  });

  it("preserves spaces in executable paths without absorbing relative-path or URL arguments", () => {
    expect(splitCommandDisplay("/opt/My App/bin/worker --serve", "worker")).toEqual({
      program: "worker",
      args: "--serve",
    });
    expect(
      splitCommandDisplay(
        "/Applications/My App.app/Contents/MacOS/My App --type=renderer",
        "My App",
      ),
    ).toEqual({
      program: "My App",
      args: "--type=renderer",
    });
    expect(
      splitCommandDisplay("/opt/My App/bin/very-long-executable-name --serve", "very-long-execu"),
    ).toEqual({
      program: "very-long-executable-name",
      args: "--serve",
    });
    expect(
      splitCommandDisplay("/opt/My App/bin/My Application Worker --serve", "My Application "),
    ).toEqual({
      program: "My Application Worker",
      args: "--serve",
    });
    expect(
      splitCommandDisplay("/opt/My App/bin/My Application Worker 30", "My Application "),
    ).toEqual({
      program: "My Application Worker",
      args: "30",
    });
    expect(splitCommandDisplay("/opt/My App/bin/worker", "worker")).toEqual({
      program: "worker",
      args: "",
    });
    expect(splitCommandDisplay("bin/My App 30", "My App")).toEqual({
      program: "My App",
      args: "30",
    });
    expect(splitCommandDisplay("/opt/My App - Beta/bin/worker --serve", "worker")).toEqual({
      program: "worker",
      args: "--serve",
    });
    expect(
      splitCommandDisplay(
        "/Applications/Visual Studio Code - Insiders.app/Contents/MacOS/Electron --type=renderer",
        "Electron",
      ),
    ).toEqual({
      program: "Electron",
      args: "--type=renderer",
    });
    expect(splitCommandDisplay("/opt/My App/build=release/bin/worker --serve", "worker")).toEqual({
      program: "worker",
      args: "--serve",
    });
    expect(splitCommandDisplay("/opt/worker v2/bin/worker --serve", "worker")).toEqual({
      program: "worker",
      args: "--serve",
    });
    expect(
      splitCommandDisplay("/home/ubuntu/claude workspace/bin/claude --resume", "claude"),
    ).toEqual({
      program: "claude",
      args: "--resume",
    });
    expect(splitCommandDisplay("/opt/My App Studio/bin/My App --serve", "My App")).toEqual({
      program: "My App",
      args: "--serve",
    });
    expect(splitCommandDisplay("/usr/bin/python3 scripts/train.py --epochs 10", "python3")).toEqual(
      {
        program: "python3",
        args: "scripts/train.py --epochs 10",
      },
    );
    expect(
      splitCommandDisplay("/usr/bin/node dist/server.js config/prod.json", "MainThread"),
    ).toEqual({
      program: "node",
      args: "dist/server.js config/prod.json",
    });
    expect(
      splitCommandDisplay("/usr/bin/python3 scripts/train.py --epochs 10", "MainThread"),
    ).toEqual({
      program: "python3",
      args: "scripts/train.py --epochs 10",
    });
    expect(splitCommandDisplay("/usr/bin/node https://example.com/api/v1", "MainThread")).toEqual({
      program: "node",
      args: "https://example.com/api/v1",
    });
    // Does not absorb normal arguments when the first token already fills Linux's 15-byte comm limit.
    expect(
      splitCommandDisplay("/tmp/example/bin/background-sync Worker 30", "background-sync"),
    ).toEqual({
      program: "background-sync",
      args: "Worker 30",
    });
    expect(splitCommandDisplay("/usr/bin/node --config=/etc/node", "node")).toEqual({
      program: "node",
      args: "--config=/etc/node",
    });
  });

  it("keeps multi-word fallback comm names intact when cmdline falls back to comm", () => {
    expect(splitCommandDisplay("Web Content", "Web Content")).toEqual({
      program: "Web Content",
      args: "",
    });
    expect(splitCommandDisplay("Isolated Web Co", "Isolated Web Co")).toEqual({
      program: "Isolated Web Co",
      args: "",
    });
    expect(splitCommandDisplay("kworker/0:1", "kworker/0:1")).toEqual({
      program: "kworker/0:1",
      args: "",
    });
  });
});

describe("formatting helpers", () => {
  it("formats durations and pressure levels", () => {
    expect(formatDuration(null)).toBe("–");
    expect(formatDuration(42)).toBe("42s");
    expect(formatDuration(125)).toBe("2m");
    expect(formatDuration(3 * 3_600 + 120)).toBe("3h 2m");
    expect(formatDuration(2 * 86_400 + 3_600)).toBe("2d 1h");
    expect(pressureLevel(0.5)).toBe("normal");
    expect(pressureLevel(0.75)).toBe("warning");
    expect(pressureLevel(0.9)).toBe("critical");
    // 0.896 shows as 90%, so it reads as critical like any other 90%.
    expect(pressureLevel(0.896)).toBe("critical");
    expect(pressureLevel(0.744)).toBe("normal");
  });

  it("keeps snapshot arrival time across unchanged polls and cloned objects", () => {
    const first = resolveSnapshotReceivedAt(null, { version: 1, sampledAt: 1_000 }, 10_000);
    expect(first).toEqual({ version: 1, sampledAt: 1_000, receivedAt: 10_000 });
    const unchanged1 = resolveSnapshotReceivedAt(first, { version: 1, sampledAt: 1_000 }, 12_000);
    expect(unchanged1.receivedAt).toBe(10_000);
    const second = resolveSnapshotReceivedAt(unchanged1, { version: 2, sampledAt: 4_000 }, 13_000);
    expect(second).toEqual({ version: 2, sampledAt: 4_000, receivedAt: 13_000 });
    const unchanged2 = resolveSnapshotReceivedAt(second, { version: 2, sampledAt: 4_000 }, 30_000);
    expect(unchanged2.receivedAt).toBe(13_000);
    const restarted = resolveSnapshotReceivedAt(
      unchanged2,
      { version: 1, sampledAt: 35_000 },
      36_000,
    );
    expect(restarted).toEqual({ version: 1, sampledAt: 35_000, receivedAt: 36_000 });
  });
});
