import { describe, expect, it } from "@effect/vitest";

import {
  collectDescendants,
  ewmaStep,
  formatCommandLine,
  HALF_LIFE_30S_MS,
  HISTORY_LIMIT,
  initialHostMonitorState,
  materializeHostMonitorSnapshot,
  parsePasswd,
  parseProcAuxv,
  parseProcDiskstats,
  parseProcDiskstatsBytes,
  parseProcMeminfo,
  parseProcMeminfoBytes,
  parseProcMountinfo,
  parseProcPidStat,
  parseProcPidStatBytes,
  parseProcPidUid,
  parseProcPidUidBytes,
  parseProcStat,
  parseProcStatBytes,
  reduceHostMonitorSample,
  type HostMonitorState,
  type MutablePidStat,
  type RawHostSample,
  type RawProcess,
  type RawVitals,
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
  it("tracks observed interval weight and keeps null samples null", () => {
    const first = ewmaStep(null, 4, 3_000, HALF_LIFE_30S_MS);
    expect(first).not.toBeNull();
    expect(first!.value).toBe(4);
    expect(first!.weight).toBeCloseTo(1 - Math.pow(0.5, 3_000 / HALF_LIFE_30S_MS), 12);
    expect(ewmaStep(first, null, 3_000, HALF_LIFE_30S_MS)).toBeNull();
  });

  it("handles initial dt === 0 point gauges cleanly until a real interval elapses", () => {
    const seeded = ewmaStep(null, 42, 0, HALF_LIFE_30S_MS);
    expect(seeded).toEqual({ value: 42, weight: 0 });

    const afterInterval = ewmaStep(seeded, 100, 3_000, HALF_LIFE_30S_MS);
    expect(afterInterval!.value).toBe(100);
    expect(afterInterval!.weight).toBeCloseTo(1 - Math.pow(0.5, 3_000 / HALF_LIFE_30S_MS), 12);

    // Zero elapsed time after weight has accumulated adds zero weight.
    expect(ewmaStep(afterInterval, 999, 0, HALF_LIFE_30S_MS)).toBe(afterInterval);
  });

  it("is unbiased for any constant signal across arbitrary variable intervals", () => {
    const intervals = [0, 3_000, 30_000, 30_000, 12_000, 3_000, 3_000, 1_500, 45_000, 3_000];
    let acc = ewmaStep(null, 37.5, intervals[0]!, HALF_LIFE_30S_MS);
    expect(acc!.value).toBe(37.5);
    for (let i = 1; i < intervals.length; i += 1) {
      acc = ewmaStep(acc, 37.5, intervals[i]!, HALF_LIFE_30S_MS);
      expect(acc!.value).toBe(37.5);
    }
  });

  it("matches the exact continuous-time exponential integral across variable intervals", () => {
    // Steady-state (weight = 1): moves halfway after one half-life.
    expect(
      ewmaStep({ value: 0, weight: 1 }, 10, HALF_LIFE_30S_MS, HALF_LIFE_30S_MS)!.value,
    ).toBeCloseTo(5, 10);
    expect(
      ewmaStep({ value: 0, weight: 1 }, 10, 2 * HALF_LIFE_30S_MS, HALF_LIFE_30S_MS)!.value,
    ).toBeCloseTo(7.5, 10);

    // Finite history: 30s of 0 followed by 30s of 10 has weight 0.5 / (0.25 + 0.5) = 2/3.
    const s1 = ewmaStep(null, 0, HALF_LIFE_30S_MS, HALF_LIFE_30S_MS);
    expect(s1!.weight).toBeCloseTo(0.5, 12);
    const s2 = ewmaStep(s1, 10, HALF_LIFE_30S_MS, HALF_LIFE_30S_MS);
    expect(s2!.weight).toBeCloseTo(0.75, 12);
    expect(s2!.value).toBeCloseTo(20 / 3, 10);

    // 30s idle at 20 -> immediate wake at 12s with 80 -> active 3s with 80.
    let acc = ewmaStep(null, 20, 30_000, HALF_LIFE_30S_MS);
    acc = ewmaStep(acc, 80, 12_000, HALF_LIFE_30S_MS);
    acc = ewmaStep(acc, 80, 3_000, HALF_LIFE_30S_MS);
    // Exact integral over [0, 45s]: 20 on [0, 30s], 80 on [30s, 45s].
    const totalWeight = 1 - Math.pow(0.5, 45_000 / HALF_LIFE_30S_MS);
    const recentWeight = 1 - Math.pow(0.5, 15_000 / HALF_LIFE_30S_MS);
    const expected = (20 * (totalWeight - recentWeight) + 80 * recentWeight) / totalWeight;
    expect(acc!.weight).toBeCloseTo(totalWeight, 12);
    expect(acc!.value).toBeCloseTo(expected, 10);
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
  it("parses overall and per-core cpu counters from strings and bytes", () => {
    const text = [
      "cpu  100 0 50 800 50 0 0 0 0 0",
      "cpu0 50 0 25 400 25 0 0 0 0 0",
      "cpu1 50 0 25 400 25 0 0 0 0 0",
      "intr 1 2 3",
    ].join("\n");
    const expected = {
      overall: { idle: 850, total: 1000 },
      cores: [
        { id: 0, idle: 425, total: 500 },
        { id: 1, idle: 425, total: 500 },
      ],
    };
    expect(parseProcStat(text)).toEqual(expected);
    const bytes = Buffer.from(text, "utf8");
    expect(parseProcStatBytes(bytes, bytes.length)).toEqual(expected);
  });

  it("parses meminfo in bytes with cache as Cached plus Buffers from strings and bytes", () => {
    const fullText =
      "MemTotal: 1000 kB\nMemFree: 100 kB\nMemAvailable: 600 kB\nBuffers: 50 kB\nCached: 200 kB\nActive: 300 kB\nActive(anon): 999 kB\n";
    const expectedFull = {
      totalBytes: 1000 * 1024,
      availableBytes: 600 * 1024,
      activeBytes: 300 * 1024,
      cacheBytes: 250 * 1024,
    };
    expect(parseProcMeminfo(fullText)).toEqual(expectedFull);
    const fullBytes = Buffer.from(fullText, "utf8");
    expect(parseProcMeminfoBytes(fullBytes, fullBytes.length)).toEqual(expectedFull);

    const fallbackText = "MemTotal: 1000 kB\nMemFree: 100 kB\nBuffers: 50 kB\nCached: 200 kB\n";
    expect(parseProcMeminfo(fallbackText).availableBytes).toBe(350 * 1024);
    const fallbackBytes = Buffer.from(fallbackText, "utf8");
    expect(parseProcMeminfoBytes(fallbackBytes, fallbackBytes.length).availableBytes).toBe(
      350 * 1024,
    );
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

  it("excludes local child mounts shadowed by ancestor overmounts while keeping visible children", () => {
    const mounts = parseProcMountinfo(
      [
        "22 1 8:1 / / rw - ext4 /dev/sda1 rw",
        // Active local mount + nested child under /mnt, later covered by an NFS mount at /mnt.
        "40 22 8:17 / /mnt/data rw - ext4 /dev/sdb1 rw",
        "41 40 8:33 / /mnt/data/sub rw - ext4 /dev/sdc1 rw",
        "50 22 0:60 / /mnt rw - nfs4 server:/export rw",
        // Sibling with shared path prefix (/mnt2) is not shadowed by /mnt.
        "51 22 8:49 / /mnt2/data rw - ext4 /dev/sdd1 rw",
        // Same-path overmount on /srv/app hides children attached to the covered mount (73),
        // while keeping children mounted inside the covering mount (72).
        "70 22 8:65 / /srv/app rw - ext4 /dev/sde1 rw",
        "73 70 8:81 / /srv/app/hidden rw - ext4 /dev/sdf1 rw",
        "71 70 0:61 / /srv/app rw - fuse.sshfs dev@remote:/ rw",
        "72 71 8:97 / /srv/app/visible rw - ext4 /dev/sdg1 rw",
        // Local disk mounted under a visible tmpfs ancestor remains visible.
        "80 22 0:30 / /run rw - tmpfs tmpfs rw",
        "81 80 8:113 / /run/media/disk rw - ext4 /dev/sdh1 rw",
      ].join("\n"),
    );
    expect(mounts.map((mount) => mount.mountPoint)).toEqual([
      "/",
      "/mnt2/data",
      "/run/media/disk",
      "/srv/app/visible",
    ]);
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

  it("keeps whole disks only from strings and bytes, leaving out partitions of listed disks", () => {
    const line = (name: string, read: number, written: number) =>
      `   8       0 ${name} 10 0 ${read} 0 10 0 ${written} 0 0 0 0`;
    const diskstatsText = [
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
    ].join("\n");
    const devices = parseProcDiskstats(diskstatsText);
    const diskBytes = Buffer.from(diskstatsText, "utf8");
    expect(parseProcDiskstatsBytes(diskBytes, diskBytes.length)).toEqual(devices);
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

  it("parses pid stat from both strings and raw bytes when comm holds spaces and parentheses", () => {
    const line = pidStatLine({
      pid: 42,
      comm: "my (odd) name)",
      ppid: 7,
      utime: 10,
      stime: 5,
      start: 999,
      rss: 3,
    });
    expect(parseProcPidStat(line)).toEqual({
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

    const buf = Buffer.from(`${line}\n`, "utf8");
    const out: MutablePidStat = {
      pid: 0,
      nameStart: 0,
      nameEnd: 0,
      ppid: 0,
      isKernelThread: false,
      utime: 0,
      stime: 0,
      startTicksStart: 0,
      startTicksEnd: 0,
      rssPages: 0,
    };
    expect(parseProcPidStatBytes(buf, buf.length, out)).toBe(true);
    expect(out.pid).toBe(42);
    expect(buf.toString("utf8", out.nameStart, out.nameEnd)).toBe("my (odd) name)");
    expect(out.ppid).toBe(7);
    expect(out.isKernelThread).toBe(false);
    expect(out.utime).toBe(10);
    expect(out.stime).toBe(5);
    expect(buf.toString("ascii", out.startTicksStart, out.startTicksEnd)).toBe("999");
    expect(out.rssPages).toBe(3);

    const garbage = Buffer.from("garbage", "utf8");
    expect(parseProcPidStatBytes(garbage, garbage.length, out)).toBe(false);
  });

  it("marks kernel threads by the PF_KTHREAD flag, not by pid", () => {
    const out: MutablePidStat = {
      pid: 0,
      nameStart: 0,
      nameEnd: 0,
      ppid: 0,
      isKernelThread: false,
      utime: 0,
      stime: 0,
      startTicksStart: 0,
      startTicksEnd: 0,
      rssPages: 0,
    };
    const stat = (pid: number, ppid: number, flags: number) => {
      const line = pidStatLine({
        pid,
        comm: "x",
        ppid,
        utime: 0,
        stime: 0,
        start: 1,
        rss: 0,
        flags,
      });
      const fromText = parseProcPidStat(line)!.isKernelThread;
      const buf = Buffer.from(line, "utf8");
      expect(parseProcPidStatBytes(buf, buf.length, out)).toBe(true);
      expect(out.isKernelThread).toBe(fromText);
      return fromText;
    };
    // In a pid namespace, pid 2 and its children are ordinary processes.
    expect(stat(2, 1, 0x400100)).toBe(false);
    expect(stat(3, 2, 0x400100)).toBe(false);
    expect(stat(7, 2, 0x00208040)).toBe(true);
    // The top bit set must not flip the test through 32-bit sign handling.
    expect(stat(8, 2, 0x80200040)).toBe(true);
    expect(stat(9, 1, 0x80000040)).toBe(false);
  });

  it("parses uid from strings and bytes, and passwd", () => {
    const withUid = "Name:\tx\nUid:\t1000\t1000\t1000\t1000\n";
    const withoutUid = "Name:\tx\n";
    expect(parseProcPidUid(withUid)).toBe(1000);
    expect(parseProcPidUid(withoutUid)).toBeNull();
    const withUidBytes = Buffer.from(withUid, "utf8");
    const withoutUidBytes = Buffer.from(withoutUid, "utf8");
    expect(parseProcPidUidBytes(withUidBytes, withUidBytes.length)).toBe(1000);
    expect(parseProcPidUidBytes(withoutUidBytes, withoutUidBytes.length)).toBeNull();
    expect(parsePasswd("root:x:0:0::/root:/bin/sh\ndev:x:1000:1000::/home/dev:/bin/sh\n")).toEqual(
      new Map([
        [0, "root"],
        [1000, "dev"],
      ]),
    );
  });

  it("parses AT_PAGESZ and AT_CLKTCK from /proc/self/auxv across word sizes and endianness", () => {
    const encodeAuxv = (
      pairs: ReadonlyArray<readonly [number, number]>,
      wordBytes: 4 | 8,
      littleEndian: boolean,
    ): Uint8Array => {
      const buf = Buffer.alloc(pairs.length * wordBytes * 2);
      const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      pairs.forEach(([type, value], index) => {
        const offset = index * wordBytes * 2;
        if (wordBytes === 8) {
          view.setBigUint64(offset, BigInt(type), littleEndian);
          view.setBigUint64(offset + 8, BigInt(value), littleEndian);
        } else {
          view.setUint32(offset, type, littleEndian);
          view.setUint32(offset + 4, value, littleEndian);
        }
      });
      return buf;
    };

    const entries: ReadonlyArray<readonly [number, number]> = [
      [33, 0x1000],
      [6, 65_536],
      [17, 100],
      [0, 0],
      // Entries after AT_NULL must be ignored.
      [6, 4096],
    ];
    for (const wordBytes of [4, 8] as const) {
      for (const littleEndian of [true, false]) {
        expect(
          parseProcAuxv(encodeAuxv(entries, wordBytes, littleEndian), { wordBytes, littleEndian }),
        ).toEqual({ pageSize: 65_536, clockTicks: 100 });
      }
    }
    expect(parseProcAuxv(new Uint8Array([1, 2, 3]), { wordBytes: 8, littleEndian: true })).toEqual({
      pageSize: null,
      clockTicks: null,
    });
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

function rawVitals(overrides: Partial<RawVitals> = {}): RawVitals {
  return {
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
    disk: new Map([["sda", { readBytes: 0, writeBytes: 0 }]]),
    ...overrides,
  };
}

function rawSample(
  overrides: {
    vitalsMonoMs?: number | null;
    processesMonoMs?: number | null;
    vitals?: Partial<RawVitals> | null;
    mounts?: RawHostSample["mounts"];
    processes?: ReadonlyArray<RawProcess> | null;
    hasMetadata?: boolean;
    metadataOnly?: boolean;
  } = {},
): RawHostSample {
  const vitals = overrides.vitals === null ? null : rawVitals(overrides.vitals);
  const processes = overrides.processes === undefined ? [] : overrides.processes;
  return {
    vitalsMonoMs: overrides.vitalsMonoMs !== undefined ? overrides.vitalsMonoMs : vitals ? 0 : null,
    processesMonoMs:
      overrides.processesMonoMs !== undefined
        ? overrides.processesMonoMs
        : processes && !overrides.metadataOnly
          ? 0
          : null,
    vitals,
    mounts: overrides.mounts === undefined ? [] : overrides.mounts,
    processes,
    hasMetadata: overrides.hasMetadata ?? true,
    ...(overrides.metadataOnly ? { metadataOnly: true } : {}),
  };
}

/** Reduces `sample` as read at monotonic time `monoMs`. */
function reduceAt(prev: HostMonitorState, sample: RawHostSample, monoMs: number) {
  return reduceHostMonitorSample(
    prev,
    {
      ...sample,
      vitalsMonoMs: sample.vitals !== null ? monoMs : null,
      processesMonoMs: sample.processes !== null && !sample.metadataOnly ? monoMs : null,
    },
    { nowEpochMs: 1_700_000_000_000 + monoMs, sampleIntervalMs: 3_000, serverPid: 10 },
  );
}

describe("reduceHostMonitorSample", () => {
  it("warms up on the first sample, then materializes rates and normalized averages lazily", () => {
    const first = reduceAt(
      initialHostMonitorState,
      rawSample({ processes: [rawProcess({ pid: 20, cpuSeconds: 1 })] }),
      0,
    );
    expect(materializeHostMonitorSnapshot(first)).toBeNull();
    expect(first.history).toHaveLength(0);

    const second = reduceAt(
      first,
      rawSample({
        vitals: {
          cpu: {
            overall: { idle: 50, total: 200 },
            cores: [
              { id: 0, idle: 0, total: 100 },
              { id: 1, idle: 50, total: 100 },
            ],
          },
          disk: new Map([["sda", { readBytes: 3_000, writeBytes: 6_000 }]]),
        },
        processes: [rawProcess({ pid: 20, cpuSeconds: 2.5 })],
      }),
      3_000,
    );
    const snapshot = materializeHostMonitorSnapshot(second)!;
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
        vitals: {
          cpu: {
            overall: { idle: 150, total: 400 },
            cores: [
              { id: 0, idle: 50, total: 200 },
              { id: 1, idle: 100, total: 200 },
            ],
          },
          disk: new Map([["sda", { readBytes: 3_000, writeBytes: 6_000 }]]),
        },
        processes: [rawProcess({ pid: 20, cpuSeconds: 2.5 })],
      }),
      6_000,
    );
    const process = materializeHostMonitorSnapshot(third)!.processes[0]!;
    expect(process.cpuPercent.live).toBe(0);
    expect(process.cpuPercent.ewma30s).toBeGreaterThan(0);
    expect(process.cpuPercent.ewma30s).toBeLessThan(50);
    // With normalized weights over two equal 3s intervals, 30s decays slightly faster than 5m.
    expect(process.cpuPercent.ewma5m!).toBeGreaterThan(process.cpuPercent.ewma30s!);
  });

  it("tracks vitals and processes on independent clocks across idle, wake, and active transitions", () => {
    // Tick 1 & 2 (startup full ticks): process runs steady at 40% CPU (0.4 s/s).
    let state = reduceAt(
      initialHostMonitorState,
      rawSample({
        vitals: { cpu: { overall: { idle: 0, total: 0 }, cores: [] } },
        processes: [rawProcess({ pid: 20, cpuSeconds: 0, rssBytes: 2_000 })],
      }),
      0,
    );
    state = reduceAt(
      state,
      rawSample({
        vitals: { cpu: { overall: { idle: 150, total: 300 }, cores: [] } },
        processes: [rawProcess({ pid: 20, cpuSeconds: 1.2, rssBytes: 2_000 })],
      }),
      3_000,
    );

    // 4 vitalsOnly ticks (t=6s, 9s, 12s, 15s) advance vitals & history without touching processes.
    for (let step = 2; step <= 5; step += 1) {
      const monoMs = step * 3_000;
      state = reduceAt(
        state,
        rawSample({
          vitals: { cpu: { overall: { idle: step * 150, total: step * 300 }, cores: [] } },
          processes: null,
        }),
        monoMs,
      );
    }
    expect(state.lastVitalsMonoMs).toBe(15_000);
    expect(state.lastProcessesMonoMs).toBe(3_000);
    expect(state.history).toHaveLength(5);

    // Immediate wake (processesOnly) at t=15s (dtProcess = 12s): still steady at 40% CPU (+4.8s).
    state = reduceAt(
      state,
      rawSample({
        vitals: null,
        processes: [rawProcess({ pid: 20, cpuSeconds: 6.0, rssBytes: 2_000 })],
      }),
      15_000,
    );
    expect(state.lastVitalsMonoMs).toBe(15_000);
    expect(state.lastProcessesMonoMs).toBe(15_000);
    expect(state.history).toHaveLength(5);

    // Active full tick at t=18s (dtProcess = 3s, dtVitals = 3s): still steady at 40% CPU (+1.2s).
    state = reduceAt(
      state,
      rawSample({
        vitals: { cpu: { overall: { idle: 6 * 150, total: 6 * 300 }, cores: [] } },
        processes: [rawProcess({ pid: 20, cpuSeconds: 7.2, rssBytes: 2_000 })],
      }),
      18_000,
    );

    const snapshot = materializeHostMonitorSnapshot(state)!;
    // Constant 50% host CPU and constant 40% process CPU remain unbiased across all transitions.
    expect(snapshot.cpuTotal).toEqual({ live: 0.5, ewma30s: 0.5, ewma5m: 0.5 });
    expect(snapshot.processes[0]!.cpuPercent).toEqual({ live: 40, ewma30s: 40, ewma5m: 40 });
    expect(snapshot.processes[0]!.rssBytes).toEqual({ live: 2_000, ewma30s: 2_000, ewma5m: 2_000 });
  });

  it("gives newly spawned processes exact normalized weights instead of overweighting their first sample", () => {
    let state = reduceAt(initialHostMonitorState, rawSample({ processes: [] }), 0);
    // Process first sighted after a 30s idle gap with initial rssBytes = 1000.
    state = reduceAt(
      state,
      rawSample({ processes: [rawProcess({ pid: 99, cpuSeconds: 0, rssBytes: 1_000 })] }),
      30_000,
    );
    // Initial rssBytes sighting must have weight 0 (no 30s phantom EWMA history).
    const firstEntry = state.processes.get("99:100")!;
    expect(firstEntry.rssBytes.ewma30s).toEqual({ value: 1_000, weight: 0 });
    expect(firstEntry.rssBytes.ewma5m).toEqual({ value: 1_000, weight: 0 });

    // First rate observation over 3s: 100% CPU, rssBytes jumps to 5000.
    state = reduceAt(
      state,
      rawSample({ processes: [rawProcess({ pid: 99, cpuSeconds: 3, rssBytes: 5_000 })] }),
      33_000,
    );
    // Because initial rssBytes had weight 0, the first timed interval sets rssBytes EWMA to 5000.
    expect(materializeHostMonitorSnapshot(state)!.processes[0]!.rssBytes).toEqual({
      live: 5_000,
      ewma30s: 5_000,
      ewma5m: 5_000,
    });

    // Second rate observation over 3s: 0% CPU.
    state = reduceAt(
      state,
      rawSample({ processes: [rawProcess({ pid: 99, cpuSeconds: 3, rssBytes: 5_000 })] }),
      36_000,
    );
    const proc = materializeHostMonitorSnapshot(state)!.processes[0]!;
    const decay = Math.pow(0.5, 3_000 / HALF_LIFE_30S_MS);
    const expected30s = (100 * decay) / (1 + decay);
    expect(proc.cpuPercent.ewma30s).toBeCloseTo(expected30s, 1);
  });

  it("uses separate vitalsMonoMs and processesMonoMs so slow mount probes never skew process CPU", () => {
    const first = reduceHostMonitorSample(
      initialHostMonitorState,
      rawSample({
        vitalsMonoMs: 0,
        processesMonoMs: 0,
        vitals: { cpu: { overall: { idle: 0, total: 0 }, cores: [] } },
        processes: [rawProcess({ pid: 20, cpuSeconds: 0 })],
      }),
      { nowEpochMs: 1_700_000_000_000, sampleIntervalMs: 3_000, serverPid: 10 },
    );
    // Vitals were read at t=3000, then a slow mount probe took 2000ms before reading processes at t=5000.
    // The process ran at steady 50% CPU over the 5s between t=0 and t=5000 (+2.5 cpuSeconds).
    const second = reduceHostMonitorSample(
      first,
      rawSample({
        vitalsMonoMs: 3_000,
        processesMonoMs: 5_000,
        vitals: {
          cpu: { overall: { idle: 150, total: 300 }, cores: [] },
          disk: new Map([["sda", { readBytes: 3_000, writeBytes: 6_000 }]]),
        },
        processes: [rawProcess({ pid: 20, cpuSeconds: 2.5 })],
      }),
      { nowEpochMs: 1_700_000_005_000, sampleIntervalMs: 3_000, serverPid: 10 },
    );
    expect(second.lastVitalsMonoMs).toBe(3_000);
    expect(second.lastProcessesMonoMs).toBe(5_000);
    const snapshot = materializeHostMonitorSnapshot(second)!;
    // Disk rate uses dtVitals = 3s, while process CPU uses dtProcess = 5s (50%, not inflated 83.3%).
    expect(snapshot.diskReadBytesPerSec.live).toBe(1_000);
    expect(snapshot.processes[0]!.cpuPercent.live).toBe(50);
  });

  it("hydrates metadataOnly samples without advancing process CPU counters or EWMA", () => {
    let state = reduceAt(
      initialHostMonitorState,
      rawSample({
        mounts: null,
        hasMetadata: false,
        processes: [
          rawProcess({ pid: 20, cpuSeconds: 0, uid: null, user: null, command: "worker" }),
        ],
      }),
      0,
    );
    state = reduceAt(
      state,
      rawSample({
        mounts: null,
        hasMetadata: false,
        processes: [
          rawProcess({ pid: 20, cpuSeconds: 1.5, uid: null, user: null, command: "worker" }),
        ],
      }),
      3_000,
    );
    expect(state.processesHaveMetadata).toBe(false);
    expect(state.lastProcessesMonoMs).toBe(3_000);
    const beforeProc = state.processes.get("20:100")!;

    // Hydrate metadata 500ms later: cpuSeconds/cpuPercent/rssBytes/lastProcessesMonoMs stay untouched.
    const hydrated = reduceHostMonitorSample(
      state,
      rawSample({
        vitals: null,
        vitalsMonoMs: null,
        processesMonoMs: null,
        mounts: [
          { mountPoint: "/", device: "/dev/sda1", totalBytes: 100, freeBytes: 50, usedBytes: 50 },
        ],
        processes: [
          rawProcess({
            pid: 20,
            cpuSeconds: 999,
            uid: 1000,
            user: "dev",
            name: "worker",
            command: "worker --live",
            uptimeSeconds: 42,
          }),
        ],
        hasMetadata: true,
        metadataOnly: true,
      }),
      { nowEpochMs: 1_700_000_003_500, sampleIntervalMs: 3_000, serverPid: 10 },
    );
    expect(hydrated.processesHaveMetadata).toBe(true);
    expect(hydrated.lastProcessesMonoMs).toBe(3_000);
    expect(hydrated.processSampleCount).toBe(2);
    expect(hydrated.processes.get("20:100")!.cpuPercent).toEqual(beforeProc.cpuPercent);
    expect(hydrated.processes.get("20:100")!.rssBytes).toEqual(beforeProc.rssBytes);
    expect(hydrated.processes.get("20:100")!.cpuSeconds).toBe(beforeProc.cpuSeconds);
    const snapshot = materializeHostMonitorSnapshot(hydrated)!;
    expect(snapshot.mounts).toHaveLength(1);
    expect(snapshot.processes[0]).toMatchObject({
      uid: 1000,
      user: "dev",
      command: "worker --live",
      uptimeSeconds: 42,
      cpuPercent: { live: 50, ewma30s: 50, ewma5m: 50 },
    });
  });

  it("drops rates across counter resets and forgets exited processes", () => {
    const first = reduceAt(
      initialHostMonitorState,
      rawSample({
        vitals: {
          cpu: { overall: { idle: 500, total: 1_000 }, cores: [] },
          disk: new Map([["sda", { readBytes: 10_000, writeBytes: 10_000 }]]),
        },
        processes: [rawProcess({ pid: 20, cpuSeconds: 50 }), rawProcess({ pid: 21 })],
      }),
      0,
    );
    const second = reduceAt(
      first,
      rawSample({
        vitals: {
          cpu: { overall: { idle: 10, total: 20 }, cores: [] },
          disk: new Map([["sda", { readBytes: 0, writeBytes: 0 }]]),
        },
        processes: [rawProcess({ pid: 20, cpuSeconds: 1 })],
      }),
      3_000,
    );
    const snapshot = materializeHostMonitorSnapshot(second)!;
    expect(snapshot.cpuTotal.live).toBeNull();
    expect(snapshot.diskReadBytesPerSec.live).toBeNull();
    expect(snapshot.processes[0]!.cpuPercent.live).toBeNull();
    expect([...second.processes.keys()]).toEqual(["20:100"]);
  });

  it("diffs disk counters per device across disk additions and removals", () => {
    const first = reduceAt(
      initialHostMonitorState,
      rawSample({
        vitals: {
          disk: new Map([
            ["sda", { readBytes: 1_000, writeBytes: 2_000 }],
            ["sdb", { readBytes: 90_000, writeBytes: 90_000 }],
          ]),
        },
      }),
      0,
    );
    // `sdb` disappears and `sdc` appears with a large lifetime counter; only `sda` contributes.
    const second = reduceAt(
      first,
      rawSample({
        vitals: {
          disk: new Map([
            ["sda", { readBytes: 4_000, writeBytes: 8_000 }],
            ["sdc", { readBytes: 500_000, writeBytes: 500_000 }],
          ]),
        },
      }),
      3_000,
    );
    const snapshot = materializeHostMonitorSnapshot(second)!;
    expect(snapshot.diskReadBytesPerSec.live).toBe(1_000);
    expect(snapshot.diskWriteBytesPerSec.live).toBe(2_000);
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
    expect(materializeHostMonitorSnapshot(second)!.processes[0]!.cpuPercent.live).toBeNull();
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
      materializeHostMonitorSnapshot(second)!
        .processes.filter((process) => process.isT3Process)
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
    const snapshot = materializeHostMonitorSnapshot(state)!;
    expect(state.history).toHaveLength(HISTORY_LIMIT);
    expect(snapshot.history.at(-1)!.sampledAt).toBe(snapshot.sampledAt);
  });
});
