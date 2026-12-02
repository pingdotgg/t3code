import { describe, expect, it } from "@effect/vitest";

import {
  collectDescendants,
  ewmaStep,
  HALF_LIFE_30S_MS,
  HISTORY_LIMIT,
  initialHostMonitorState,
  parsePasswd,
  parseProcDiskstats,
  parseProcMeminfo,
  parseProcMountinfo,
  parseProcPidStat,
  parseProcPidUid,
  formatCommandLine,
  parseProcStat,
  reduceHostMonitorSample,
  type RawHostSample,
  type HostMonitorState,
  type RawProcess,
} from "./hostMonitor.logic.ts";

function pidStatLine(options: {
  pid: number;
  comm: string;
  ppid: number;
  utime: number;
  stime: number;
  start: number;
  rss: number;
  flags?: number;
}) {
  const fields = Array.from({ length: 50 }, () => "0");
  fields[0] = "S";
  fields[1] = String(options.ppid);
  fields[6] = String(options.flags ?? 0x400100);
  fields[11] = String(options.utime);
  fields[12] = String(options.stime);
  fields[19] = String(options.start);
  fields[21] = String(options.rss);
  return `${options.pid} (${options.comm}) ${fields.join(" ")}`;
}

describe("ewmaStep", () => {
  it("seeds on the first value and keeps null samples null", () => {
    expect(ewmaStep(null, 4, 3_000, HALF_LIFE_30S_MS)).toBe(4);
    expect(ewmaStep(4, null, 3_000, HALF_LIFE_30S_MS)).toBeNull();
  });

  it("moves half way after one half-life of real elapsed time", () => {
    expect(ewmaStep(0, 10, HALF_LIFE_30S_MS, HALF_LIFE_30S_MS)).toBeCloseTo(5, 10);
    expect(ewmaStep(0, 10, 2 * HALF_LIFE_30S_MS, HALF_LIFE_30S_MS)).toBeCloseTo(7.5, 10);
    expect(ewmaStep(3, 10, 0, HALF_LIFE_30S_MS)).toBe(10);
  });
});

describe("formatCommandLine", () => {
  it("shows the whole command line with its arguments", () => {
    const argv = ["python3", "train.py", "--epochs", "10", ""];
    expect(formatCommandLine(argv.join("\0"), "python3")).toBe("python3 train.py --epochs 10");
    expect(formatCommandLine("node\0server.js\0", "node")).toBe("node server.js");
    expect(formatCommandLine("postgres: writer process   ", "postgres")).toBe(
      "postgres: writer process",
    );
  });

  it("falls back to comm when the command line is empty", () => {
    expect(formatCommandLine("", "zombie")).toBe("zombie");
    expect(formatCommandLine("\0\0", "zombie")).toBe("zombie");
  });

  it("cuts a long command line to 512 characters without splitting a surrogate pair", () => {
    const long = formatCommandLine(`node\0${"a".repeat(1_000)}`, "node");
    expect(long).toHaveLength(512);
    expect(long.endsWith("…")).toBe(true);
    const emoji = formatCommandLine(`${"a".repeat(510)}😀${"b".repeat(10)}`, "x");
    expect(emoji).toBe(`${"a".repeat(510)}…`);
  });
});

describe("/proc parsers", () => {
  it("parses overall and per-core cpu counters", () => {
    const stat = parseProcStat(
      [
        "cpu  100 0 50 800 50 0 0 0 0 0",
        "cpu0 50 0 25 400 25 0 0 0 0 0",
        "cpu1 50 0 25 400 25 0 0 0 0 0",
        "intr 1 2 3",
      ].join("\n"),
    );
    expect(stat.overall).toEqual({ idle: 850, total: 1000 });
    expect(stat.cores).toEqual([
      { id: 0, idle: 425, total: 500 },
      { id: 1, idle: 425, total: 500 },
    ]);
  });

  it("parses meminfo in bytes with cache as Cached plus Buffers", () => {
    expect(
      parseProcMeminfo(
        "MemTotal: 1000 kB\nMemFree: 100 kB\nMemAvailable: 600 kB\nBuffers: 50 kB\nCached: 200 kB\nActive: 300 kB\n",
      ),
    ).toEqual({
      totalBytes: 1000 * 1024,
      availableBytes: 600 * 1024,
      activeBytes: 300 * 1024,
      cacheBytes: 250 * 1024,
    });
    expect(
      parseProcMeminfo("MemTotal: 1000 kB\nMemFree: 100 kB\nBuffers: 50 kB\nCached: 200 kB\n")
        .availableBytes,
    ).toBe(350 * 1024);
  });

  it("keeps local filesystem mounts, shortest path first", () => {
    const mounts = parseProcMountinfo(
      [
        "23 22 8:1 /data /srv/bind rw shared:1 - ext4 /dev/sda1 rw",
        "22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
        "24 22 0:5 / /proc rw - proc proc rw",
        "25 22 0:30 / /run rw - tmpfs tmpfs rw",
        "26 22 259:2 / /mnt/my\\040disk rw - xfs /dev/nvme0n1p2 rw",
        "27 22 0:40 / /var/lib/docker/overlay2/x/merged rw - overlay overlay rw",
        "28 22 7:0 / /snap/core/1 ro - squashfs /dev/loop0 ro",
        "29 22 0:50 / /mnt/nfs rw - nfs4 server:/export rw",
        "30 22 0:51 / /mnt/smb rw - cifs //server/share rw",
        "31 22 0:52 / /mnt/remote rw - fuse.sshfs dev@remote:/ rw",
        "32 22 0:53 / /mnt/fuse rw - fuse fuse rw",
        "33 22 8:15 / /boot/efi rw - vfat /dev/sda15 rw",
      ].join("\n"),
    );
    expect(mounts).toEqual([
      { mountPoint: "/", device: "/dev/sda1", fsType: "ext4", majorMinor: "8:1" },
      { mountPoint: "/boot/efi", device: "/dev/sda15", fsType: "vfat", majorMinor: "8:15" },
      { mountPoint: "/srv/bind", device: "/dev/sda1", fsType: "ext4", majorMinor: "8:1" },
      { mountPoint: "/mnt/my disk", device: "/dev/nvme0n1p2", fsType: "xfs", majorMinor: "259:2" },
    ]);
  });

  it("leaves out a local mount hidden under a remote mount on the same path", () => {
    const mounts = parseProcMountinfo(
      [
        "22 1 8:1 / / rw - ext4 /dev/sda1 rw",
        "40 22 8:17 / /mnt/data rw - ext4 /dev/sdb1 rw",
        "41 40 0:60 / /mnt/data rw - nfs4 server:/export rw",
        "42 22 8:33 / /mnt/backup rw - ext4 /dev/sdc1 rw",
        "43 42 0:61 / /mnt/backup rw - fuse.sshfs dev@remote:/ rw",
      ].join("\n"),
    );
    expect(mounts.map((mount) => mount.mountPoint)).toEqual(["/"]);
  });

  it("keeps a container's OverlayFS root next to its file bind mounts", () => {
    const mounts = parseProcMountinfo(
      [
        "600 500 0:52 / / rw,relatime - overlay overlay rw,lowerdir=/l,upperdir=/u,workdir=/w",
        "610 600 8:1 /var/lib/docker/containers/c/resolv.conf /etc/resolv.conf rw - ext4 /dev/sda1 rw",
        "611 600 8:1 /var/lib/docker/containers/c/hostname /etc/hostname rw - ext4 /dev/sda1 rw",
        "612 600 8:1 /var/lib/docker/containers/c/hosts /etc/hosts rw - ext4 /dev/sda1 rw",
      ].join("\n"),
    );
    // The sampler then drops the file mounts, which are not directories.
    expect(mounts.map((mount) => [mount.mountPoint, mount.fsType])).toEqual([
      ["/", "overlay"],
      ["/etc/hosts", "ext4"],
      ["/etc/hostname", "ext4"],
      ["/etc/resolv.conf", "ext4"],
    ]);
  });

  it("keeps whole disks only, leaving out partitions of listed disks", () => {
    const line = (name: string, read: number, written: number) =>
      `   8       0 ${name} 10 0 ${read} 0 10 0 ${written} 0 0 0 0`;
    const devices = parseProcDiskstats(
      [
        line("sda", 100, 200),
        line("sda1", 90, 190),
        line("nvme0n1", 10, 20),
        line("nvme0n1p1", 10, 20),
        line("pmem0", 4, 4),
        line("pmem0p1", 4, 4),
        line("mmcblk0", 2, 2),
        line("mmcblk0p1", 2, 2),
        // A disk name ending in a digit takes a `p` before its partition number,
        // so `nbd10` is a disk of its own, not a partition of `nbd1`.
        line("nbd1", 1, 1),
        line("nbd10", 1, 1),
        line("nbd1p1", 1, 1),
        // A partition whose disk is not listed is the only counter for that disk.
        line("xvda1", 1, 1),
        line("loop0", 1_000, 1_000),
        line("dm-0", 1_000, 1_000),
        line("md0", 1_000, 1_000),
        line("sr0", 1_000, 1_000),
        line("zram0", 1_000, 1_000),
        line("ram0", 1_000, 1_000),
        line("bcache0", 1_000, 1_000),
      ].join("\n"),
    );
    expect([...devices.keys()].toSorted()).toEqual([
      "mmcblk0",
      "nbd1",
      "nbd10",
      "nvme0n1",
      "pmem0",
      "sda",
      "xvda1",
    ]);
    expect(devices.get("sda")).toEqual({ readBytes: 100 * 512, writeBytes: 200 * 512 });
    expect(devices.get("nvme0n1")).toEqual({ readBytes: 10 * 512, writeBytes: 20 * 512 });
  });

  it("parses pid stat when comm holds spaces and parentheses", () => {
    expect(
      parseProcPidStat(
        pidStatLine({
          pid: 42,
          comm: "my (odd) name)",
          ppid: 7,
          utime: 10,
          stime: 5,
          start: 999,
          rss: 3,
        }),
      ),
    ).toEqual({
      pid: 42,
      name: "my (odd) name)",
      ppid: 7,
      isKernelThread: false,
      utime: 10,
      stime: 5,
      startTimeTicks: "999",
      rssPages: 3,
    });
    expect(parseProcPidStat("garbage")).toBeNull();
  });

  it("marks kernel threads by the PF_KTHREAD flag, not by pid", () => {
    const stat = (pid: number, ppid: number, flags: number) =>
      parseProcPidStat(
        pidStatLine({ pid, comm: "x", ppid, utime: 0, stime: 0, start: 1, rss: 0, flags }),
      )!.isKernelThread;
    // In a pid namespace, pid 2 and its children are ordinary processes.
    expect(stat(2, 1, 0x400100)).toBe(false);
    expect(stat(3, 2, 0x400100)).toBe(false);
    expect(stat(7, 2, 0x00208040)).toBe(true);
    // The top bit set must not flip the test through 32-bit sign handling.
    expect(stat(8, 2, 0x80200040)).toBe(true);
    expect(stat(9, 1, 0x80000040)).toBe(false);
  });

  it("parses uid and passwd", () => {
    expect(parseProcPidUid("Name:\tx\nUid:\t1000\t1000\t1000\t1000\n")).toBe(1000);
    expect(parseProcPidUid("Name:\tx\n")).toBeNull();
    expect(parsePasswd("root:x:0:0::/root:/bin/sh\ndev:x:1000:1000::/home/dev:/bin/sh\n")).toEqual(
      new Map([
        [0, "root"],
        [1000, "dev"],
      ]),
    );
  });
});

function rawProcess(overrides: Partial<RawProcess> & { pid: number }): RawProcess {
  return {
    ppid: 1,
    startTimeTicks: "100",
    uid: 1000,
    user: "dev",
    name: `proc-${overrides.pid}`,
    command: `proc-${overrides.pid}`,
    uptimeSeconds: 10,
    cpuSeconds: 0,
    rssBytes: 1_000,
    ...overrides,
  };
}

function rawSample(overrides: Partial<RawHostSample> = {}): RawHostSample {
  return {
    monoMs: 0,
    hostname: "host",
    platform: "linux",
    cpuCount: 2,
    cpu: {
      overall: { idle: 0, total: 0 },
      cores: [
        { id: 0, idle: 0, total: 0 },
        { id: 1, idle: 0, total: 0 },
      ],
    },
    memoryTotalBytes: 1_000,
    memoryAvailableBytes: 400,
    memoryActiveBytes: 300,
    memoryCacheBytes: 200,
    mounts: [],
    disk: new Map([["sda", { readBytes: 0, writeBytes: 0 }]]),
    processes: [],
    ...overrides,
  };
}

/** Reduces `sample` as read at monotonic time `monoMs`. */
function reduceAt(prev: HostMonitorState, sample: RawHostSample, monoMs: number) {
  return reduceHostMonitorSample(
    prev,
    { ...sample, monoMs },
    { nowEpochMs: 1_700_000_000_000 + monoMs, sampleIntervalMs: 3_000, serverPid: 10 },
  );
}

describe("reduceHostMonitorSample", () => {
  it("warms up on the first sample, then reports rates and averages", () => {
    const first = reduceAt(
      initialHostMonitorState,
      rawSample({ processes: [rawProcess({ pid: 20, cpuSeconds: 1 })] }),
      0,
    );
    expect(first.snapshot).toBeNull();
    expect(first.history).toHaveLength(0);

    const second = reduceAt(
      first,
      rawSample({
        cpu: {
          overall: { idle: 50, total: 200 },
          cores: [
            { id: 0, idle: 0, total: 100 },
            { id: 1, idle: 50, total: 100 },
          ],
        },
        disk: new Map([["sda", { readBytes: 3_000, writeBytes: 6_000 }]]),
        processes: [rawProcess({ pid: 20, cpuSeconds: 2.5 })],
      }),
      3_000,
    );
    const snapshot = second.snapshot!;
    expect(snapshot.version).toBe(2);
    expect(snapshot.cpuTotal.live).toBeCloseTo(0.75);
    expect(snapshot.cpuCores.map((core) => core.utilization.live)).toEqual([1, 0.5]);
    expect(snapshot.diskReadBytesPerSec.live).toBe(1_000);
    expect(snapshot.diskWriteBytesPerSec.live).toBe(2_000);
    expect(snapshot.memoryUsedBytes.live).toBe(600);
    expect(snapshot.processes[0]!.cpuPercent.live).toBe(50);
    expect(snapshot.history).toHaveLength(1);

    const third = reduceAt(
      second,
      rawSample({
        cpu: {
          overall: { idle: 150, total: 400 },
          cores: [
            { id: 0, idle: 50, total: 200 },
            { id: 1, idle: 100, total: 200 },
          ],
        },
        disk: new Map([["sda", { readBytes: 3_000, writeBytes: 6_000 }]]),
        processes: [rawProcess({ pid: 20, cpuSeconds: 2.5 })],
      }),
      6_000,
    );
    const process = third.snapshot!.processes[0]!;
    expect(process.cpuPercent.live).toBe(0);
    expect(process.cpuPercent.ewma30s).toBeGreaterThan(0);
    expect(process.cpuPercent.ewma30s).toBeLessThan(50);
    expect(process.cpuPercent.ewma5m!).toBeGreaterThan(process.cpuPercent.ewma30s!);
  });

  it("drops rates across counter resets and forgets exited processes", () => {
    const first = reduceAt(
      initialHostMonitorState,
      rawSample({
        cpu: { overall: { idle: 500, total: 1_000 }, cores: [] },
        disk: new Map([["sda", { readBytes: 10_000, writeBytes: 10_000 }]]),
        processes: [rawProcess({ pid: 20, cpuSeconds: 50 }), rawProcess({ pid: 21 })],
      }),
      0,
    );
    const second = reduceAt(
      first,
      rawSample({
        cpu: { overall: { idle: 10, total: 20 }, cores: [] },
        disk: new Map([["sda", { readBytes: 0, writeBytes: 0 }]]),
        processes: [rawProcess({ pid: 20, cpuSeconds: 1 })],
      }),
      3_000,
    );
    expect(second.snapshot!.cpuTotal.live).toBeNull();
    expect(second.snapshot!.diskReadBytesPerSec.live).toBeNull();
    expect(second.snapshot!.processes[0]!.cpuPercent.live).toBeNull();
    expect([...second.processes.keys()]).toEqual(["20:100"]);
  });

  it("diffs disk counters per device across disk additions and removals", () => {
    const first = reduceAt(
      initialHostMonitorState,
      rawSample({
        disk: new Map([
          ["sda", { readBytes: 1_000, writeBytes: 2_000 }],
          ["sdb", { readBytes: 90_000, writeBytes: 90_000 }],
        ]),
      }),
      0,
    );
    // `sdb` disappears and `sdc` appears with a large lifetime counter; only `sda` contributes.
    const second = reduceAt(
      first,
      rawSample({
        disk: new Map([
          ["sda", { readBytes: 4_000, writeBytes: 8_000 }],
          ["sdc", { readBytes: 500_000, writeBytes: 500_000 }],
        ]),
      }),
      3_000,
    );
    expect(second.snapshot!.diskReadBytesPerSec.live).toBe(1_000);
    expect(second.snapshot!.diskWriteBytesPerSec.live).toBe(2_000);
  });

  it("treats a reused pid as a new process", () => {
    const first = reduceAt(
      initialHostMonitorState,
      rawSample({ processes: [rawProcess({ pid: 20, startTimeTicks: "1", cpuSeconds: 0 })] }),
      0,
    );
    const second = reduceAt(
      first,
      rawSample({ processes: [rawProcess({ pid: 20, startTimeTicks: "2", cpuSeconds: 30 })] }),
      3_000,
    );
    expect(second.snapshot!.processes[0]!.cpuPercent.live).toBeNull();
  });

  it("tags the server and its descendants", () => {
    const processes = [
      rawProcess({ pid: 1, ppid: 0, uid: 0 }),
      rawProcess({ pid: 10, ppid: 1 }),
      rawProcess({ pid: 11, ppid: 10 }),
      rawProcess({ pid: 12, ppid: 11 }),
      rawProcess({ pid: 13, ppid: 1, uid: 0 }),
    ];
    const first = reduceAt(initialHostMonitorState, rawSample({ processes }), 0);
    const second = reduceAt(first, rawSample({ processes }), 3_000);
    expect(
      second
        .snapshot!.processes.filter((process) => process.isT3Process)
        .map((process) => process.pid),
    ).toEqual([10, 11, 12]);
  });

  it("survives pid cycles when collecting descendants", () => {
    expect(
      [
        ...collectDescendants(
          [
            { pid: 10, ppid: 12 },
            { pid: 11, ppid: 10 },
            { pid: 12, ppid: 11 },
          ],
          10,
        ),
      ].toSorted(),
    ).toEqual([10, 11, 12]);
  });

  it("keeps a rolling history", () => {
    let state = initialHostMonitorState;
    for (let index = 0; index < HISTORY_LIMIT + 10; index += 1) {
      state = reduceAt(state, rawSample(), index * 3_000);
    }
    expect(state.history).toHaveLength(HISTORY_LIMIT);
    expect(state.snapshot!.history.at(-1)!.sampledAt).toBe(state.snapshot!.sampledAt);
  });
});
