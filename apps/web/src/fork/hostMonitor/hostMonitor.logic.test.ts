import type { HostMonitorProcess } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildProcessTree,
  collectServiceCollapsibleKeys,
  type FlattenOptions,
  flattenVisibleProcesses,
  formatDuration,
  pressureLevel,
  resolveSnapshotReceivedAt,
  sparklinePath,
  splitCommandDisplay,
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

const defaults: FlattenOptions = {
  viewMode: "tree",
  sortBy: "cpu",
  sortDir: "desc",
  collapsedKeys: new Set(),
  searchQuery: "",
};

// 1 ─┬─ 2 (cpu 5) ── 4 (cpu 50)
//    └─ 3 (cpu 20)
const processes = [
  makeProcess(1, 0, { cpu: 1, rss: 100 }),
  makeProcess(2, 1, { cpu: 5, rss: 200 }),
  makeProcess(3, 1, { cpu: 20, rss: 300, name: "worker", user: "svc" }),
  makeProcess(4, 2, { cpu: 50, rss: 400, command: "/opt/tool --serve" }),
];

describe("buildProcessTree", () => {
  it("nests by parent pid and rolls subtree totals up", () => {
    const [root] = buildProcessTree(processes, "live");
    expect(root!.process.pid).toBe(1);
    expect(root!.descendantCount).toBe(3);
    expect(root!.subtree.cpu).toBe(76);
    expect(root!.subtree.rss).toBe(1000);
    const two = root!.children.find((child) => child.process.pid === 2)!;
    expect(two.subtree.cpu).toBe(55);
    expect(two.descendantCount).toBe(1);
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
      flattenVisibleProcesses(forest, { ...defaults, viewMode: "list", sortDir }).map(
        (row) => row.process.pid,
      );
    expect(order("desc")).toEqual([4, 2, 1, 3]);
    expect(order("asc")).toEqual([2, 4, 1, 3]);
  });
});

describe("flattenVisibleProcesses", () => {
  const forest = buildProcessTree(processes, "live");
  const pids = (options: Partial<FlattenOptions> = {}) =>
    flattenVisibleProcesses(forest, { ...defaults, ...options }).map((row) => row.process.pid);

  it("orders tree siblings by subtree total and shows self numbers when expanded", () => {
    const rows = flattenVisibleProcesses(forest, defaults);
    expect(rows.map((row) => [row.process.pid, row.depth])).toEqual([
      [1, 0],
      [2, 1],
      [4, 2],
      [3, 1],
    ]);
    expect(rows[0]!.metrics.cpu).toBe(1);
    expect(rows[0]!.rolledUpCount).toBe(0);
  });

  it("rolls a collapsed subtree into its row", () => {
    const rows = flattenVisibleProcesses(forest, {
      ...defaults,
      collapsedKeys: new Set(["2:20"]),
    });
    expect(rows.map((row) => row.process.pid)).toEqual([1, 2, 3]);
    const two = rows.find((row) => row.process.pid === 2)!;
    expect(two.expanded).toBe(false);
    expect(two.rolledUpCount).toBe(1);
    expect(two.metrics.cpu).toBe(55);
    expect(two.metrics.rss).toBe(600);
  });

  it("lists every process flat by its own number", () => {
    expect(pids({ viewMode: "list" })).toEqual([4, 3, 2, 1]);
    expect(pids({ viewMode: "list", sortBy: "memory", sortDir: "asc" })).toEqual([1, 2, 3, 4]);
    expect(pids({ viewMode: "list", sortBy: "pid", sortDir: "asc" })).toEqual([1, 2, 3, 4]);
    // By the shown program, so pid 3 sorts as `proc-3` and pid 4 as `tool`.
    expect(pids({ viewMode: "list", sortBy: "name", sortDir: "asc" })).toEqual([1, 2, 3, 4]);
  });

  it("searches name, command, user and pid, keeping ancestors open", () => {
    const collapsed = { collapsedKeys: collectServiceCollapsibleKeys(forest) };
    expect(pids({ ...collapsed, searchQuery: "SERVE" })).toEqual([1, 2, 4]);
    expect(pids({ ...collapsed, searchQuery: "svc" })).toEqual([1, 3]);
    expect(pids({ searchQuery: "4" })).toEqual([1, 2, 4]);
    expect(pids({ viewMode: "list", searchQuery: "worker" })).toEqual([3]);
    expect(pids({ searchQuery: "nothing-matches" })).toEqual([]);
  });

  it("collapses every row with children except the init root", () => {
    expect([...collectServiceCollapsibleKeys(forest)].toSorted()).toEqual(["2:20"]);
  });
});

describe("collectServiceCollapsibleKeys", () => {
  it("keeps systemd and systemd --user open and folds each service tree", () => {
    const forest = buildProcessTree(
      [
        makeProcess(1, 0, { name: "systemd" }),
        makeProcess(10, 1, { name: "systemd", command: "/usr/lib/systemd/systemd --user" }),
        makeProcess(11, 10, { name: "node" }),
        makeProcess(12, 11, { name: "MainThread" }),
        makeProcess(20, 1, { name: "containerd" }),
        makeProcess(21, 20, { name: "containerd-shim" }),
        makeProcess(30, 1, { name: "sshd" }),
        makeProcess(31, 30, { name: "systemd" }),
        makeProcess(32, 31, { name: "bash" }),
      ],
      "live",
    );
    expect([...collectServiceCollapsibleKeys(forest)].toSorted()).toEqual([
      "11:110",
      "20:200",
      "30:300",
      "31:310",
    ]);
    const rows = flattenVisibleProcesses(forest, {
      ...defaults,
      sortBy: "pid",
      sortDir: "asc",
      collapsedKeys: collectServiceCollapsibleKeys(forest),
    });
    expect(rows.map((row) => [row.process.pid, row.rolledUpCount])).toEqual([
      [1, 0],
      [10, 0],
      [11, 1],
      [20, 1],
      [30, 2],
    ]);
  });

  it("folds a root that is not init", () => {
    const forest = buildProcessTree(
      [makeProcess(5, 0, { name: "tmux" }), makeProcess(6, 5, { name: "zsh" })],
      "live",
    );
    expect([...collectServiceCollapsibleKeys(forest)]).toEqual(["5:50"]);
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

  it("draws sparklines only with two or more points", () => {
    expect(sparklinePath([0.5], 100, 32, 1)).toBeNull();
    expect(sparklinePath([null, 0, 1], 100, 32, 1)).toEqual({
      line: "M50.0,32.0L100.0,0.0",
      area: "M50.0,32.0L100.0,0.0L100.0,32L50.0,32Z",
    });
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
