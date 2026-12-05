import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, assert, describe, expect, it } from "@effect/vitest";
import type * as NodeOS from "node:os";
import * as AgentScope from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as Config from "../config.ts";
import * as HostResources from "./HostResources.ts";
import * as NativeTelemetryClient from "./NativeTelemetryClient.ts";

// An 8-CPU host; every cpus() call advances each CPU by 100 ms at `host.busy` utilization.
const host = vi.hoisted(() => ({
  busy: 0,
  reads: 0,
  load: 0,
  disk: { bavail: 512 * 1024 * 1024, blocks: 1024 * 1024 * 1024, bsize: 512 },
  worktreesDisk: null as { bavail: number; blocks: number; bsize: number } | null,
  disksByPath: {} as Record<string, { bavail: number; blocks: number; bsize: number }>,
  hungStatfsPaths: new Set<string>(),
  realPaths: {} as Record<string, string>,
  hangRealPath: false,
  realpathCalls: 0,
  hangStatfs: false,
  statfsCalls: 0,
}));
vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  realpath: (path: string) => {
    host.realpathCalls++;
    if (host.hangRealPath) return new Promise(() => {});
    const resolved = host.realPaths[path];
    return resolved !== undefined
      ? Promise.resolve(resolved)
      : Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
  },
  statfs: (path: string) => {
    host.statfsCalls++;
    if (host.hangStatfs || host.hungStatfsPaths.has(path)) return new Promise(() => {});
    const exact = host.disksByPath[path];
    if (exact) return Promise.resolve({ ...exact });
    const disk = path.endsWith("/worktrees") && host.worktreesDisk ? host.worktreesDisk : host.disk;
    return Promise.resolve({ ...disk });
  },
}));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeOS>();
  return {
    ...actual,
    totalmem: () => 4 * 1024 ** 3,
    loadavg: () => [host.load, host.load, host.load],
    availableParallelism: () => 8,
    cpus: () => {
      const elapsed = 100 * host.reads++;
      const times = {
        user: elapsed * host.busy,
        nice: 0,
        sys: 0,
        idle: elapsed * (1 - host.busy),
        irq: 0,
      };
      return Array.from({ length: 8 }, () => ({ model: "test", speed: 1, times }));
    },
  };
});
const setup = (busy = 0) => {
  host.busy = busy;
  host.reads = 0;
  host.load = 0;
  host.disk = { bavail: 512 * 1024 * 1024, blocks: 1024 * 1024 * 1024, bsize: 512 };
  host.worktreesDisk = null;
  host.disksByPath = {};
  host.hungStatfsPaths = new Set();
  host.realPaths = {};
  host.hangRealPath = false;
  host.realpathCalls = 0;
  host.hangStatfs = false;
  host.statfsCalls = 0;
};

afterEach(() => {
  host.hungStatfsPaths = new Set();
  host.hangRealPath = false;
  host.hangStatfs = false;
});

const layerConfig = Config.layerTest(process.cwd(), { prefix: "host-resources-" }).pipe(
  Layer.provide(NodeServices.layer),
);

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const cgroup = "/sys/fs/cgroup/t3.slice/server.scope";
const unlimitedCgroup = {
  "/proc/self/cgroup": ["0::/t3.slice/server.scope\n"],
  "/proc/meminfo": [`MemTotal: ${4 * 1024 * 1024} kB\nMemAvailable: ${2 * 1024 * 1024} kB\n`],
  [`${cgroup}/cpu.max`]: ["max 100000\n"],
  [`${cgroup}/cpu.stat`]: ["usage_usec 5000000\n"],
  [`${cgroup}/memory.max`]: ["max\n"],
  [`${cgroup}/memory.current`]: [`${600 * MiB}\n`],
  [`${cgroup}/memory.stat`]: [`anon ${450 * MiB}\ninactive_file ${100 * MiB}\n`],
};

// Each path serves its values in order and repeats the last one.
const linuxHost = (files: Record<string, ReadonlyArray<string>>) => {
  const reads = new Map<string, number>();
  return HostResources.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        FileSystem.layerNoop({
          readFileString: (path) => {
            const values = files[path];
            if (!values) {
              return Effect.fail(
                PlatformError.systemError({
                  _tag: "NotFound",
                  module: "FileSystem",
                  method: "readFileString",
                  pathOrDescriptor: path,
                }),
              );
            }
            const index = reads.get(path) ?? 0;
            reads.set(path, index + 1);
            return Effect.succeed(values[Math.min(index, values.length - 1)]!);
          },
        }),
        Layer.succeed(HostProcess.Platform, "linux"),
        NativeTelemetryClient.layerTest(),
        layerConfig,
        Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.die("HostResources spawned on linux")),
        ),
      ),
    ),
  );
};

const read = Effect.gen(function* () {
  const host = yield* HostResources.HostResources;
  const fiber = yield* Effect.forkChild(host.read);
  yield* TestClock.adjust("200 millis");
  return yield* Fiber.join(fiber);
});

describe("HostResources.layer", () => {
  it.effect("reports the CPU quota and usage of the server's cgroup", () =>
    Effect.gen(function* () {
      setup();
      const snapshot = yield* read;

      // One CPU of quota, 150 ms of it used during the 200 ms sample.
      assert.strictEqual(snapshot.cpuCount, 1);
      assert.strictEqual(snapshot.cpuUtilization, 0.75);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          [`${cgroup}/cpu.max`]: ["100000 100000\n"],
          [`${cgroup}/cpu.stat`]: [
            "usage_usec 5000000\nuser_usec 4000000\nsystem_usec 1000000\n",
            "usage_usec 5150000\nuser_usec 4100000\nsystem_usec 1050000\n",
          ],
        }),
      ),
    ),
  );

  it.effect("reports memory against the server cgroup's memory.max", () =>
    Effect.gen(function* () {
      setup();
      const snapshot = yield* read;

      assert.strictEqual(snapshot.totalMemoryBytes, GiB);
      // 600 MiB charged, of which 100 MiB is reclaimable page cache.
      assert.strictEqual(snapshot.availableMemoryBytes, GiB - 500 * MiB);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          [`${cgroup}/memory.max`]: [`${GiB}\n`],
        }),
      ),
    ),
  );

  it.effect("counts a busy host against an idle, quota-limited server cgroup", () =>
    Effect.gen(function* () {
      // Agents in sibling cgroups keep the host 90% busy; the server's own cgroup is idle.
      setup(0.9);
      const snapshot = yield* read;

      assert.strictEqual(snapshot.cpuCount, 2);
      // Only 0.8 of 8 host CPUs are free, which is 60% of the 2-CPU quota in use.
      assert.closeTo(snapshot.cpuUtilization ?? Number.NaN, 0.6, 1e-9);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          [`${cgroup}/cpu.max`]: ["200000 100000\n"],
        }),
      ),
    ),
  );

  it.effect("samples the CPUs the server is pinned to by id, not by os.cpus() index", () =>
    Effect.gen(function* () {
      setup();
      const snapshot = yield* read;

      assert.strictEqual(snapshot.cpuCount, 1);
      assert.strictEqual(snapshot.cpuUtilization, 1);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          "/proc/self/status": ["Name:\tnode\nCpus_allowed_list:\t4\n"],
          // CPU 1 is offline; the server's CPU 4 is saturated, everything else is idle.
          "/proc/stat": [0, 100].map((elapsed) =>
            [0, 2, 3, 4, 5, 6, 7]
              .map((id) =>
                id === 4
                  ? `cpu${id} ${elapsed} 0 0 0 0 0 0 0`
                  : `cpu${id} 0 0 0 ${elapsed} 0 0 0 0`,
              )
              .join("\n"),
          ),
        }),
      ),
    ),
  );

  it.effect("keeps host memory when the cgroup's memory.current is unreadable", () =>
    Effect.gen(function* () {
      setup();
      const snapshot = yield* read;

      assert.strictEqual(snapshot.totalMemoryBytes, 4 * GiB);
      assert.strictEqual(snapshot.availableMemoryBytes, 2 * GiB);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          [`${cgroup}/memory.max`]: [`${GiB}\n`],
          [`${cgroup}/memory.current`]: [""],
        }),
      ),
    ),
  );

  it.effect("keeps host values when the cgroup has no limits", () =>
    Effect.gen(function* () {
      setup(0.25);
      const snapshot = yield* read;

      assert.strictEqual(snapshot.cpuCount, 8);
      assert.closeTo(snapshot.cpuUtilization ?? Number.NaN, 0.25, 1e-9);
      assert.strictEqual(snapshot.availableMemoryBytes, 2 * GiB);
    }).pipe(Effect.provide(linuxHost(unlimitedCgroup))),
  );

  it.effect("falls back to host load when the cgroup's cpu.stat is unreadable", () =>
    Effect.gen(function* () {
      setup(0.9);
      const snapshot = yield* read;

      assert.strictEqual(snapshot.cpuCount, 2);
      assert.closeTo(snapshot.cpuUtilization ?? Number.NaN, 0.6, 1e-9);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          [`${cgroup}/cpu.max`]: ["200000 100000\n"],
          [`${cgroup}/cpu.stat`]: [""],
        }),
      ),
    ),
  );

  it.effect("reports deduplicated local storage disks sorted with T3 storage first", () =>
    Effect.gen(function* () {
      setup();
      const config = yield* Config.ServerConfig;
      const workDisk = { bavail: 750 * 1024 * 1024, blocks: 1500 * 1024 * 1024, bsize: 1024 };
      host.disksByPath = {
        "/": { bavail: 20 * 1024 * 1024, blocks: 100 * 1024 * 1024, bsize: 1024 },
        "/work": workDisk,
        [config.baseDir]: workDisk,
        "/mnt/archive": { bavail: 1000 * 1024 * 1024, blocks: 2000 * 1024 * 1024, bsize: 1024 },
      };
      const mountInfo = [
        "34 48 0:30 / /run rw,nosuid,nodev - tmpfs tmpfs rw",
        "48 1 252:0 / / rw,relatime - ext4 /dev/mapper/vg-root rw",
        "54 48 259:2 / /boot rw,relatime - ext4 /dev/nvme0n1p2 rw",
        "57 54 259:1 / /boot/efi rw,relatime - vfat /dev/nvme0n1p1 rw",
        "67 48 252:4 / /work rw,noatime - xfs /dev/mapper/vg-work rw",
        `395 48 252:4 /.t3 ${config.baseDir} rw,noatime - xfs /dev/mapper/vg-work rw`,
        "410 48 259:3 / /mnt/archive rw,noatime - ext4 /dev/nvme1n1p1 rw",
      ].join("\n");

      const snapshot = yield* read.pipe(
        Effect.provide(linuxHost({ ...unlimitedCgroup, "/proc/self/mountinfo": [mountInfo] })),
      );

      expect(snapshot.disks).toEqual([
        {
          mount: "/work",
          freeBytes: 750 * GiB,
          totalBytes: 1500 * GiB,
          isT3Storage: true,
        },
        {
          mount: "/mnt/archive",
          freeBytes: 1000 * GiB,
          totalBytes: 2000 * GiB,
        },
        {
          mount: "/",
          freeBytes: 20 * GiB,
          totalBytes: 100 * GiB,
        },
      ]);
    }).pipe(Effect.provide(layerConfig)),
  );

  it.effect("resolves symlinked T3 storage paths before matching mounts", () =>
    Effect.gen(function* () {
      setup();
      const config = yield* Config.ServerConfig;
      const workDisk = { bavail: 750 * 1024 * 1024, blocks: 1500 * 1024 * 1024, bsize: 1024 };
      host.disksByPath = {
        "/": { bavail: 20 * 1024 * 1024, blocks: 100 * 1024 * 1024, bsize: 1024 },
        "/work": workDisk,
        [config.baseDir]: workDisk,
      };
      const mountInfo = [
        "48 1 252:0 / / rw,relatime - ext4 /dev/mapper/vg-root rw",
        "67 48 252:4 / /work rw,noatime - xfs /dev/mapper/vg-work rw",
      ].join("\n");

      // Only baseDir exists and symlinks onto /work; worktreesDir is uncreated and walks up to baseDir.
      host.realPaths = { [config.baseDir]: "/work/.t3" };
      const snapshot = yield* read.pipe(
        Effect.provide(linuxHost({ ...unlimitedCgroup, "/proc/self/mountinfo": [mountInfo] })),
      );

      expect(snapshot.disks).toEqual([
        {
          mount: "/work",
          freeBytes: 750 * GiB,
          totalBytes: 1500 * GiB,
          isT3Storage: true,
        },
        {
          mount: "/",
          freeBytes: 20 * GiB,
          totalBytes: 100 * GiB,
        },
      ]);
    }).pipe(Effect.provide(layerConfig)),
  );

  it.effect("bounds total in-flight native FS probes when realpath and statfs stall", () =>
    Effect.gen(function* () {
      setup();
      host.hangRealPath = true;
      host.hangStatfs = true;
      const hostResources = yield* HostResources.HostResources;
      const first = yield* Effect.forkChild(hostResources.read);
      yield* TestClock.adjust("2 seconds");
      const snapshot = yield* Fiber.join(first);
      expect(snapshot.cpuCount).toBe(8);
      // Shared budget caps combined stalled realpath + statfs calls at 2 so libuv workers stay free.
      expect(host.realpathCalls + host.statfsCalls).toBe(2);
      expect(host.realpathCalls).toBe(1);
      expect(host.statfsCalls).toBe(1);
      // Expire the 5 s sample cache and sample again: no additional native probes start while stalled.
      yield* TestClock.adjust("6 seconds");
      const second = yield* Effect.forkChild(hostResources.read);
      yield* TestClock.adjust("200 millis");
      yield* Fiber.join(second);
      expect(host.realpathCalls + host.statfsCalls).toBe(2);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          "/proc/self/mountinfo": ["48 1 252:0 / / rw,relatime - ext4 /dev/mapper/vg-root rw"],
        }),
      ),
    ),
  );

  it.effect("keeps both T3 disk paths readable even when optional discovered mounts stall", () =>
    Effect.gen(function* () {
      setup();
      // baseDir is roomy while worktreesDir is severely low, and two optional discovered mounts hang.
      host.worktreesDisk = { bavail: 4 * 1024 * 1024, blocks: 2048 * 1024 * 1024, bsize: 512 };
      host.hungStatfsPaths = new Set(["/mnt/stalled-1", "/mnt/stalled-2"]);
      const hostResources = yield* HostResources.HostResources;
      const sampleFiber = yield* Effect.forkChild(hostResources.read);
      yield* TestClock.adjust("2 seconds");
      const snapshot = yield* Fiber.join(sampleFiber);
      expect(snapshot.diskFreeBytes).toBe(2 * GiB);
      expect(snapshot.disks).toEqual([
        { mount: "/", freeBytes: 256 * GiB, totalBytes: 512 * GiB, isT3Storage: true },
      ]);
      // Even after the 5 s cache expires while the optional probe remains hung, the T3 disk stays reported.
      yield* TestClock.adjust("6 seconds");
      const secondFiber = yield* Effect.forkChild(hostResources.read);
      yield* TestClock.adjust("200 millis");
      const secondSnapshot = yield* Fiber.join(secondFiber);
      expect(secondSnapshot.disks).toEqual([
        { mount: "/", freeBytes: 256 * GiB, totalBytes: 512 * GiB, isT3Storage: true },
      ]);
      // Both primary T3 paths keep their own slots, so worktreesDir's severe pressure is never skipped.
      const pressure = yield* hostResources.readPressure;
      expect(pressure).toMatchObject({ disk: "severe", diskFreeBytes: 2 * GiB });
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          "/proc/self/mountinfo": [
            [
              "48 1 252:0 / / rw,relatime - ext4 /dev/mapper/vg-root rw",
              "50 48 259:1 / /mnt/stalled-1 rw,relatime - ext4 /dev/nvme1n1p1 rw",
              "51 48 259:2 / /mnt/stalled-2 rw,relatime - ext4 /dev/nvme2n1p1 rw",
            ].join("\n"),
          ],
        }),
      ),
    ),
  );

  it.effect("runs Windows PowerShell by absolute system path when discovering fixed drives", () =>
    Effect.gen(function* () {
      setup();
      const commands: Array<string> = [];
      const winLayer = HostResources.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            FileSystem.layerNoop({}),
            Layer.succeed(HostProcess.Platform, "win32"),
            Layer.succeed(HostProcess.Environment, { SystemRoot: "D:\\WinSys" }),
            NativeTelemetryClient.layerTest(),
            layerConfig,
            Layer.succeed(
              ChildProcessSpawner.ChildProcessSpawner,
              ChildProcessSpawner.make((command) => {
                if (command._tag === "StandardCommand") commands.push(command.command);
                return Effect.fail(
                  PlatformError.systemError({
                    _tag: "NotFound",
                    module: "ChildProcess",
                    method: "spawn",
                  }),
                );
              }),
            ),
          ),
        ),
      );
      // Probe failure falls back cleanly while still invoking the absolute System32 PowerShell binary.
      yield* read.pipe(Effect.provide(winLayer));
      expect(commands).toEqual([
        String.raw`D:\WinSys\System32\WindowsPowerShell\v1.0\powershell.exe`,
      ]);
    }),
  );
});

describe("host mount parsers", () => {
  it("parses Linux mountinfo, filtering pseudo/boot/loop mounts and deduplicating bind, btrfs, and ZFS mounts", () => {
    const mountInfo = [
      "34 48 0:30 / /run rw,nosuid - tmpfs tmpfs rw",
      "48 1 252:0 / / rw,relatime - ext4 /dev/mapper/ubuntu--vg-root rw",
      "54 48 259:2 / /boot rw,relatime - ext4 /dev/nvme0n1p2 rw",
      "57 54 259:1 / /boot/efi rw,relatime - vfat /dev/nvme0n1p1 rw",
      "60 48 7:0 / /snap/core/1 ro,nodev - squashfs /dev/loop0 ro",
      "61 48 7:1 / /mnt/iso ro,nodev - ext4 /dev/loop1 ro",
      "62 48 8:16 / /mnt/readonly ro,relatime - ext4 /dev/sdb1 ro",
      "67 48 252:4 / /work rw,noatime - xfs /dev/mapper/ubuntu--vg-work rw",
      "395 48 252:4 /.t3 /home/theo/.t3 rw,noatime - xfs /dev/mapper/ubuntu--vg-work rw",
      "406 48 252:4 /Code /home/theo/Code rw,noatime - xfs /dev/mapper/ubuntu--vg-work rw",
      "410 48 0:45 / /mnt/My\\040Drive rw,relatime - exfat /dev/sdc1 rw",
      "420 48 0:51 /@ /mnt/btrfs rw,relatime - btrfs /dev/nvme1n1p1 rw",
      "421 48 0:52 /@home /mnt/btrfs/home rw,relatime - btrfs /dev/nvme1n1p1 rw",
      "430 48 0:60 / /tank/projects rw,noatime - zfs tank/projects rw",
      "431 48 0:61 / /tank/media rw,noatime - zfs tank/media rw",
      "440 48 0:70 / /mnt/c rw,noatime - 9p drvfs rw,aname=drvfs;path=C:\\;symlinkroot=/mnt/",
      "441 48 0:70 /Users /mnt/win-users rw,noatime - 9p drvfs rw,aname=drvfs;path=C:\\;symlinkroot=/mnt/",
    ].join("\n");

    expect(
      HostResources.parseLinuxMounts(mountInfo, ["/home/theo/.t3", "/home/theo/.t3/worktrees"]),
    ).toEqual([
      { mount: "/", isT3Storage: false },
      { mount: "/work", isT3Storage: true },
      { mount: "/mnt/My Drive", isT3Storage: false },
      { mount: "/mnt/btrfs", isT3Storage: false },
      { mount: "/tank/media", isT3Storage: false },
      { mount: "/mnt/c", isT3Storage: false },
    ]);
  });

  it("discards stacked mounts and nested mounts beneath them before matching or reporting", () => {
    const mountInfo = [
      "48 1 252:0 / / rw,relatime - ext4 /dev/mapper/vg-root rw",
      "50 48 259:1 / /mnt/data rw,relatime - ext4 /dev/nvme0n1p1 rw",
      "55 50 259:3 / /mnt/data/sub rw,relatime - ext4 /dev/nvme2n1p1 rw",
      "51 48 259:1 / /mnt/underneath rw,relatime - ext4 /dev/nvme0n1p1 rw",
      "60 50 259:2 / /mnt/data rw,relatime - xfs /dev/nvme1n1p1 rw",
      "65 60 259:4 / /mnt/data/visible-sub rw,relatime - ext4 /dev/nvme3n1p1 rw",
    ].join("\n");

    expect(HostResources.parseLinuxMounts(mountInfo, ["/mnt/data/sub/.t3"])).toEqual([
      { mount: "/", isT3Storage: false },
      { mount: "/mnt/underneath", isT3Storage: false },
      { mount: "/mnt/data", isT3Storage: true },
      { mount: "/mnt/data/visible-sub", isT3Storage: false },
    ]);
  });

  it("keeps container overlay rootfs on Linux", () => {
    const mountInfo = "1 0 0:50 / / rw,relatime - overlay overlay rw,lowerdir=/a,upperdir=/b";
    expect(HostResources.parseLinuxMounts(mountInfo, ["/root/.t3"])).toEqual([
      { mount: "/", isT3Storage: true },
    ]);
  });

  it("parses macOS mount output, ignoring nobrowse, read-only disk images, and network mounts", () => {
    const mountOutput = [
      "/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)",
      "devfs on /dev (devfs, local, nobrowse)",
      "/dev/disk3s6 on /System/Volumes/VM (apfs, local, noexec, journaled, noatime, nobrowse)",
      "/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse, protect, root data)",
      "/dev/disk3s7 on /Volumes/SharedPool (apfs, local, journaled)",
      "map auto_home on /System/Volumes/Data/home (autofs, automounted, nobrowse)",
      "/dev/disk5s1 on /Volumes/Samsung T7 (apfs, local, nodev, nosuid, journaled)",
      "/dev/disk6s1 on /Volumes/Backup (2026) (exfat, local, nodev, nosuid)",
      "/dev/disk7s1 on /Volumes/Firefox (apfs, local, nodev, nosuid, read-only, noowners)",
      "/dev/disk8s1 on /Library/Developer/CoreSimulator/Volumes/iOS_22A (apfs, local, read-only, nobrowse)",
      "//user@nas/share on /Volumes/NAS (smbfs, nodev, nosuid, mounted by user)",
    ].join("\n");

    expect(
      HostResources.parseDarwinMounts(mountOutput, [
        "/System/Volumes/Data/Users/theo/.t3",
        "/Volumes/Samsung T7/worktrees",
      ]),
    ).toEqual([
      { mount: "/", isT3Storage: true },
      { mount: "/Volumes/Samsung T7", label: "Samsung T7", isT3Storage: true },
      { mount: "/Volumes/Backup (2026)", label: "Backup (2026)", isT3Storage: false },
    ]);
  });

  it("parses Windows DriveInfo TSV output and matches drive letters case-insensitively", () => {
    const output = "C:\\\tWindows\r\nD:\\\t  \r\nE:\\\tWork SSD\r\n";
    expect(
      HostResources.parseWindowsDrives(output, ["c:\\Users\\theo\\.t3", "e:\\worktrees"]),
    ).toEqual([
      { mount: "C:\\", label: "Windows", isT3Storage: true },
      { mount: "D:\\", isT3Storage: false },
      { mount: "E:\\", label: "Work SSD", isT3Storage: true },
    ]);
  });
});

const quiet: HostResources.PressureSample = {
  memorySome: 0,
  memoryFull: 0,
  agentsMemoryFull: 0,
  memoryAvailableShare: 0.6,
  darwinMemoryLevel: null,
  cpuSome: 0,
  ioFull: 0,
  loadPerCpu: null,
  cpuIdle: null,
  diskFreeBytes: 500 * GiB,
  diskTotalBytes: 1000 * GiB,
};
const unread: HostResources.PressureSample = {
  memorySome: null,
  memoryFull: null,
  agentsMemoryFull: null,
  memoryAvailableShare: null,
  darwinMemoryLevel: null,
  cpuSome: null,
  ioFull: null,
  loadPerCpu: null,
  cpuIdle: null,
  diskFreeBytes: null,
  diskTotalBytes: null,
};
const levels = (overrides: Partial<HostResources.PressureLevels>) => ({
  ...HostResources.CALM,
  ...overrides,
});

describe("pressure levels", () => {
  it("reads PSI averages", () => {
    const text =
      "some avg10=12.50 avg60=3.10 avg300=0.80 total=1\nfull avg10=4.00 avg60=1.00 avg300=0.10 total=1\n";
    expect(HostResources.psiAverage(text, "some", "avg10")).toBe(12.5);
    expect(HostResources.psiAverage(text, "full", "avg60")).toBe(1);
    expect(HostResources.psiAverage("", "full", "avg10")).toBeNull();
  });

  it("keeps small agents listed while rounding large ones coarsely", () => {
    expect(HostResources.roundCoarsely(27_648_000)).toBe(28 * MiB);
    expect(HostResources.roundCoarsely(3_200 * MiB + 1)).toBe(3_328 * MiB);
    expect(HostResources.roundCoarsely(0)).toBe(0);
  });

  it("keeps a listed agent's small CPU use above zero cores", () => {
    const agents = [
      { threadId: null, agent: "codex", memoryBytes: 900 * MiB, cpuCores: 3.2 },
      { threadId: null, agent: "preview-browser", memoryBytes: 400 * MiB, cpuCores: 0.2 },
    ];
    expect(HostResources.heaviestAgents(agents, "cpu").map((agent) => agent.cpuCores)).toEqual([
      3, 0.5,
    ]);
  });

  it("ranks agents by exact size, so close ones cannot push out the largest", () => {
    // All four round to 3,328 MiB; the largest comes last.
    const agents = [3_201, 3_202, 3_203, 3_204].map((size) => ({
      threadId: null,
      agent: `agent-${size}`,
      memoryBytes: size * MiB,
      cpuCores: 5_000 - size,
    }));
    expect(HostResources.heaviestAgents(agents, "memory").map((agent) => agent.agent)).toEqual([
      "agent-3204",
      "agent-3203",
      "agent-3202",
    ]);
    expect(HostResources.heaviestAgents(agents, "cpu").map((agent) => agent.agent)).toEqual([
      "agent-3201",
      "agent-3202",
      "agent-3203",
    ]);
  });

  it.each([
    { name: "a quiet host", previous: {}, sample: quiet, expected: {} },
    {
      name: "throttled agents, as in the 4 h freeze",
      previous: {},
      sample: { ...quiet, memorySome: 30, memoryFull: 3, agentsMemoryFull: 85 },
      expected: { memory: "severe" },
    },
    {
      name: "brief memory stalls",
      previous: {},
      sample: { ...quiet, memorySome: 12, memoryAvailableShare: 0.05 },
      expected: { memory: "elevated" },
    },
    {
      name: "severe memory pressure easing but not gone",
      previous: { memory: "severe" },
      sample: { ...quiet, memoryFull: 5, memoryAvailableShare: 0.05 },
      expected: { memory: "severe" },
    },
    {
      name: "severe memory pressure easing to stalls",
      previous: { memory: "severe" },
      sample: { ...quiet, memoryFull: 1, memoryAvailableShare: 0.05 },
      expected: { memory: "elevated" },
    },
    {
      name: "elevated memory pressure fading below its entry threshold",
      previous: { memory: "elevated" },
      sample: { ...quiet, memorySome: 5, memoryAvailableShare: 0.05 },
      expected: { memory: "elevated" },
    },
    {
      name: "elevated memory pressure gone",
      previous: { memory: "elevated" },
      sample: { ...quiet, memorySome: 1, memoryAvailableShare: 0.05 },
      expected: {},
    },
    {
      name: "macOS critical memory pressure",
      previous: {},
      sample: { ...unread, darwinMemoryLevel: 4 },
      expected: { memory: "severe" },
    },
    {
      name: "a busy CPU whose work rarely waits",
      previous: {},
      sample: { ...quiet, cpuSome: 10 },
      expected: {},
    },
    {
      name: "work waiting for a CPU most of the last minute",
      previous: {},
      sample: { ...quiet, cpuSome: 70 },
      expected: { cpu: "severe" },
    },
    {
      name: "a load average three times the CPUs, without PSI",
      previous: {},
      sample: { ...unread, loadPerCpu: 3.2, cpuIdle: 0.02 },
      expected: { cpu: "severe" },
    },
    {
      name: "a load average three times the CPUs while they sit mostly idle",
      previous: {},
      sample: { ...unread, loadPerCpu: 3.2, cpuIdle: 0.85 },
      expected: {},
    },
    {
      name: "an overload easing while the CPUs stay busy",
      previous: { cpu: "severe" },
      sample: { ...unread, loadPerCpu: 1.3, cpuIdle: 0.2 },
      expected: { cpu: "severe" },
    },
    {
      name: "an overload whose CPUs went mostly idle, as on macOS under memory pressure",
      previous: { cpu: "severe" },
      sample: { ...unread, loadPerCpu: 1.2, cpuIdle: 0.85 },
      expected: {},
    },
    {
      name: "storage stalling every task",
      previous: {},
      sample: { ...quiet, ioFull: 12 },
      expected: { io: "elevated" },
    },
    {
      name: "a disk under 20 GiB free",
      previous: {},
      sample: { ...quiet, diskFreeBytes: 15 * GiB },
      expected: { disk: "elevated" },
    },
    {
      name: "a disk under 5 GiB free",
      previous: {},
      sample: { ...quiet, diskFreeBytes: 4 * GiB },
      expected: { disk: "severe" },
    },
    {
      name: "a nearly full disk just back above its threshold",
      previous: { disk: "severe" },
      sample: { ...quiet, diskFreeBytes: 6 * GiB },
      expected: { disk: "severe" },
    },
    {
      name: "a small disk judged by its share free",
      previous: {},
      sample: { ...quiet, diskFreeBytes: 12 * GiB, diskTotalBytes: 100 * GiB },
      expected: { disk: "elevated" },
    },
    {
      name: "a sample where nothing could be read",
      previous: { memory: "severe", cpu: "elevated", io: "elevated", disk: "severe" },
      sample: unread,
      expected: { memory: "severe", cpu: "elevated", io: "elevated", disk: "severe" },
    },
  ] as const)("reads $name", ({ previous, sample, expected }) => {
    expect(HostResources.nextPressureLevels(levels(previous), sample)).toEqual(levels(expected));
  });

  it("does not say memory is slowing agents while only a job outside T3 stalls at its own limit", () => {
    // Host-wide `full` tracks one cgroup throttled at its own limit while the agents never wait.
    const sample = { ...quiet, memorySome: 35, memoryFull: 33, agentsMemoryFull: 0 };
    expect(HostResources.nextPressureLevels(levels({}), sample).memory).not.toBe("severe");
  });

  it("does not call the CPU overloaded while only a job outside T3 waits on its own cpu.max", () => {
    // Host CPU PSI counts tasks held back by one cgroup's quota while most cores sit idle.
    const capped = { ...quiet, cpuSome: 59.5, cpuIdle: 0.78 };
    expect(HostResources.nextPressureLevels(levels({}), capped).cpu).toBe("none");
    expect(HostResources.nextPressureLevels(levels({ cpu: "severe" }), capped).cpu).toBe("none");
  });

  it("stops blaming memory once the agents recover while a job outside T3 keeps stalling", () => {
    const outside = { ...quiet, memorySome: 35, memoryFull: 33, memoryAvailableShare: 0.18 };
    let current = HostResources.nextPressureLevels(levels({}), {
      ...outside,
      agentsMemoryFull: 25,
    });
    expect(current.memory).toBe("severe");
    for (let sample = 0; sample < 3; sample++) {
      current = HostResources.nextPressureLevels(current, outside);
    }
    expect(current.memory).toBe("none");
  });
});

describe("HostResources pressure on Linux", () => {
  const scope = "/agents/owned/t3code-claude-0123abcd.scope";
  const pressured = (overrides: Record<string, ReadonlyArray<string>>) =>
    linuxHost({
      "/proc/pressure/memory": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
      "/proc/pressure/cpu": ["some avg10=90.00 avg60=75.00\nfull avg10=0.00 avg60=0.00\n"],
      "/proc/pressure/io": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
      "/sys/fs/cgroup/agents/memory.pressure": ["some avg10=0.00\nfull avg10=0.00\n"],
      [`/sys/fs/cgroup${scope}/memory.current`]: [`${900 * MiB}\n`],
      [`/sys/fs/cgroup${scope}/cpu.stat`]: ["usage_usec 0\n", "usage_usec 15000000\n"],
      ...overrides,
    }).pipe(
      Layer.provide(
        Layer.succeed(AgentScope.AgentScope, {
          ...AgentScope.AgentScope.defaultValue(),
          controlGroups: Effect.succeed({
            slice: "/agents",
            scopes: [{ path: scope, threadId: "thread-1", agent: "claude" }],
          }),
        }),
      ),
    );

  // A level CPU PSI would raise is checked against CPU time, read twice 200 ms apart at first.
  const readPressure = Effect.gen(function* () {
    const fiber = yield* Effect.forkChild((yield* HostResources.HostResources).readPressure);
    yield* TestClock.adjust("200 millis");
    return yield* Fiber.join(fiber);
  });

  it.effect("names the agents using the most CPU while work waits for one", () =>
    Effect.gen(function* () {
      setup(0.98);
      const hostResources = yield* HostResources.HostResources;
      const samples = yield* Stream.take(hostResources.pressure, 2).pipe(
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* TestClock.adjust("6 seconds");
      const [first, second] = yield* Fiber.join(samples);
      expect(first).toMatchObject({ cpu: "severe", memory: "none", disk: "none" });
      // One reading cannot tell CPU use; the next one, 15 s of CPU in 5 s, can.
      expect(first?.heaviestAgents).toEqual([]);
      expect(second?.heaviestAgents).toEqual([
        { threadId: "thread-1", agent: "claude", memoryBytes: 960 * MiB, cpuCores: 3 },
      ]);
    }).pipe(Effect.provide(pressured({}))),
  );

  it.effect("stamps when each severe episode began, so a new one is told apart", () =>
    Effect.gen(function* () {
      setup(0.98);
      const starts: Array<number | undefined> = [];
      for (let sample = 0; sample < 4; sample++) {
        yield* TestClock.adjust("5 seconds");
        starts.push((yield* readPressure).severeSince?.cpu);
      }
      expect(starts).toEqual([5_200, 5_200, undefined, 20_800]);
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/pressure/cpu": [
            "some avg10=90.00 avg60=75.00\nfull avg10=0.00 avg60=0.00\n",
            "some avg10=90.00 avg60=75.00\nfull avg10=0.00 avg60=0.00\n",
            "some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n",
            "some avg10=90.00 avg60=75.00\nfull avg10=0.00 avg60=0.00\n",
          ],
        }),
      ),
    ),
  );

  it.effect("starts a new episode after a gap nobody sampled", () =>
    Effect.gen(function* () {
      setup(0.98);
      yield* TestClock.adjust("5 seconds");
      const first = (yield* readPressure).severeSince?.cpu;
      yield* TestClock.adjust("1 minute");
      const afterGap = (yield* readPressure).severeSince?.cpu;
      expect([first, afterGap]).toEqual([5_200, 65_400]);
    }).pipe(Effect.provide(pressured({}))),
  );

  it.effect("ignores CPU pressure from a cgroup outside T3 while the CPUs sit mostly idle", () =>
    Effect.gen(function* () {
      setup(0.25);
      expect((yield* readPressure).cpu).toBe("none");
      yield* TestClock.adjust("5 seconds");
      expect((yield* readPressure).cpu).toBe("none");
    }).pipe(Effect.provide(pressured(unlimitedCgroup))),
  );

  // A 2-CPU limit on an 8-CPU host: /proc/stat is the host's and stays mostly idle.
  it.effect.each([
    { capped: "the server's own cgroup", at: cgroup },
    { capped: "a cgroup above the server's unlimited one", at: "/sys/fs/cgroup/t3.slice" },
  ])("keeps the CPU warning while $capped is the one at its cpu.max", ({ at }) =>
    Effect.gen(function* () {
      setup(0.25);
      expect((yield* readPressure).cpu).toBe("severe");
      yield* TestClock.adjust("5 seconds");
      expect((yield* readPressure).cpu).toBe("severe");
    }).pipe(
      Effect.provide(
        pressured({
          ...unlimitedCgroup,
          [`${at}/cpu.max`]: ["200000 100000\n"],
          // Both CPUs of quota used: 0.4 s in the first 200 ms, 10 s in the next 5 s.
          [`${at}/cpu.stat`]: ["usage_usec 0\n", "usage_usec 400000\n", "usage_usec 10400000\n"],
        }),
      ),
    ),
  );

  it.effect("reports a nearly full disk with its free space", () =>
    Effect.gen(function* () {
      setup();
      host.disk = { bavail: 3 * 1024 * 1024 * 2, blocks: 1024 * 1024 * 1024, bsize: 512 };
      const pressure = yield* (yield* HostResources.HostResources).readPressure;
      expect(pressure).toMatchObject({ disk: "severe", diskFreeBytes: 3 * GiB });
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
        }),
      ),
    ),
  );

  it.effect("warns about a small volume that is nearly full beside a large roomy one", () =>
    Effect.gen(function* () {
      setup();
      // 1 GiB of 10 GiB is only elevated; 2 GiB of 1 TiB is severe.
      host.disk = { bavail: 2 * 1024 * 1024, blocks: 20 * 1024 * 1024, bsize: 512 };
      host.worktreesDisk = { bavail: 4 * 1024 * 1024, blocks: 2048 * 1024 * 1024, bsize: 512 };
      const pressure = yield* (yield* HostResources.HostResources).readPressure;
      expect(pressure).toMatchObject({ disk: "severe", diskFreeBytes: 2 * GiB });
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
        }),
      ),
    ),
  );

  it.effect("keeps one statfs in flight per directory while a mount hangs", () =>
    Effect.gen(function* () {
      setup();
      host.hangStatfs = true;
      const hostResources = yield* HostResources.HostResources;
      for (let sample = 0; sample < 3; sample++) {
        const fiber = yield* Effect.forkChild(hostResources.readPressure);
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(fiber);
      }
      // The data and worktree directories, once each.
      expect(host.statfsCalls).toBe(2);
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
        }),
      ),
    ),
  );

  it.effect("keeps agent-slice memory pressure while host memory PSI is unreadable", () =>
    Effect.gen(function* () {
      setup();
      const hostResources = yield* HostResources.HostResources;
      let pressure = yield* hostResources.readPressure;
      for (let sample = 0; sample < 7; sample++) pressure = yield* hostResources.readPressure;
      expect(pressure.memory).toBe("severe");
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/pressure/memory": [""],
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/sys/fs/cgroup/agents/memory.pressure": ["some avg10=90.00\nfull avg10=85.00\n"],
        }),
      ),
    ),
  );
});

const answersOnce = (level: number) => {
  let answered = false;
  return Effect.sync(() => {
    if (answered) return null;
    answered = true;
    return level;
  });
};

const layerDarwin = (memoryPressureLevel: Effect.Effect<number | null>) =>
  HostResources.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NativeTelemetryClient.layerTest({ memoryPressureLevel }),
        Layer.succeed(HostProcess.Platform, "darwin"),
        FileSystem.layerNoop({}),
        layerConfig,
        // Under pressure a new process may never start, so sampling must not spawn one.
        Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.die("sampling spawned a process")),
        ),
      ),
    ),
  );

describe("HostResources pressure on macOS", () => {
  it.effect("reads the level from the running sidecar instead of spawning sysctl", () =>
    Effect.gen(function* () {
      setup();
      const hostResources = yield* HostResources.HostResources;
      const [first] = yield* Stream.take(hostResources.pressure, 1).pipe(Stream.runCollect);
      expect(first?.memory).toBe("severe");
      const later = yield* Stream.take(hostResources.pressure, 2).pipe(
        Stream.runCollect,
        Effect.forkScoped,
      );
      // The sidecar stops answering: the warning must not outlive the pressure.
      yield* TestClock.adjust("30 seconds");
      expect((yield* Fiber.join(later)).map((pressure) => pressure.memory)).toEqual([
        "severe",
        "none",
      ]);
    }).pipe(Effect.provide(layerDarwin(answersOnce(4)))),
  );

  it.effect("reads a high load average as overload only while the CPUs are busy", () =>
    Effect.gen(function* () {
      setup(0.15);
      host.load = 32;
      const hostResources = yield* HostResources.HostResources;
      yield* hostResources.readPressure;
      expect((yield* hostResources.readPressure).cpu).toBe("none");
      host.busy = 0.98;
      yield* hostResources.readPressure;
      expect((yield* hostResources.readPressure).cpu).toBe("severe");
    }).pipe(Effect.provide(layerDarwin(Effect.succeed(1)))),
  );
});
