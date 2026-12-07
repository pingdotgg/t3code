import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import type * as NodeOS from "node:os";
import * as AgentScope from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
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
  deferredStatfs: new Map<string, () => void>(),
  onStatfsStart: null as ((path: string) => void) | null,
  realPaths: {} as Record<string, string | null>,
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
    if (Object.hasOwn(host.realPaths, path)) {
      const resolved = host.realPaths[path];
      return resolved === null
        ? Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))
        : Promise.resolve(resolved);
    }
    return Promise.resolve(path);
  },
  statfs: (path: string) => {
    host.statfsCalls++;
    host.onStatfsStart?.(path);
    if (host.hangStatfs || host.hungStatfsPaths.has(path)) return new Promise(() => {});
    const exact = host.disksByPath[path];
    const resolved = exact
      ? { ...exact }
      : { ...(path.endsWith("/worktrees") && host.worktreesDisk ? host.worktreesDisk : host.disk) };
    if (host.deferredStatfs.has(path)) {
      return new Promise<typeof resolved>((resolve) => {
        host.deferredStatfs.set(path, () => resolve(resolved));
      });
    }
    return Promise.resolve(resolved);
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
  host.deferredStatfs = new Map();
  host.onStatfsStart = null;
  host.realPaths = {};
  host.hangRealPath = false;
  host.realpathCalls = 0;
  host.hangStatfs = false;
  host.statfsCalls = 0;
};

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
          readDirectory: (path) =>
            Effect.succeed([
              ...new Set(
                Object.keys(files)
                  .filter((file) => file.startsWith(`${path}/`))
                  .map((file) => file.slice(path.length + 1).split("/")[0]!),
              ),
            ]),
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

  it.effect("keeps host values when the cgroup has no limits", () =>
    Effect.gen(function* () {
      setup(0.25);
      const snapshot = yield* read;

      assert.strictEqual(snapshot.cpuCount, 8);
      assert.closeTo(snapshot.cpuUtilization ?? Number.NaN, 0.25, 1e-9);
      assert.strictEqual(snapshot.availableMemoryBytes, 2 * GiB);
    }).pipe(Effect.provide(linuxHost(unlimitedCgroup))),
  );

  it.effect("reports deduplicated local storage disks sorted with symlinked T3 storage first", () =>
    Effect.gen(function* () {
      setup();
      const config = yield* Config.ServerConfig;
      const workDisk = { bavail: 750 * 1024 * 1024, blocks: 1500 * 1024 * 1024, bsize: 1024 };
      host.disksByPath = {
        "/": { bavail: 20 * 1024 * 1024, blocks: 100 * 1024 * 1024, bsize: 1024 },
        "/work": workDisk,
        [config.baseDir]: workDisk,
        "/run/media/theo/Backup": {
          bavail: 1000 * 1024 * 1024,
          blocks: 2000 * 1024 * 1024,
          bsize: 1024,
        },
      };
      host.realPaths = {
        [config.baseDir]: "/work/.t3",
        [config.worktreesDir]: "/work/.t3/worktrees",
      };
      const mountInfo = [
        "34 48 0:30 / /run rw,nosuid,nodev - tmpfs tmpfs rw",
        "48 1 252:0 / / rw,relatime - ext4 /dev/mapper/vg-root rw",
        "54 48 259:2 / /boot rw,relatime - ext4 /dev/nvme0n1p2 rw",
        "67 48 252:4 / /work rw,noatime - xfs /dev/mapper/vg-work rw",
        "410 48 259:3 / /run/media/theo/Backup rw,noatime - exfat /dev/nvme1n1p1 rw",
      ].join("\n");

      const snapshot = yield* read.pipe(
        Effect.provide(linuxHost({ ...unlimitedCgroup, "/proc/self/mountinfo": [mountInfo] })),
      );

      expect(snapshot.disks).toEqual([
        { mount: "/work", freeBytes: 750 * GiB, totalBytes: 1500 * GiB, isT3Storage: true },
        { mount: "/run/media/theo/Backup", freeBytes: 1000 * GiB, totalBytes: 2000 * GiB },
        { mount: "/", freeBytes: 20 * GiB, totalBytes: 100 * GiB },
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
      yield* TestClock.adjust("200 millis");
      yield* TestClock.adjust("3 seconds");
      const snapshot = yield* Fiber.join(first);
      expect(snapshot.cpuCount).toBe(8);
      // Primary T3 paths (2) + optional discovery (1) stay strictly below libuv's 4-worker default.
      expect(host.statfsCalls).toBe(3);
      expect(host.realpathCalls + host.statfsCalls).toBeLessThanOrEqual(3);
      yield* TestClock.adjust("6 seconds");
      const second = yield* Effect.forkChild(hostResources.read);
      yield* TestClock.adjust("200 millis");
      yield* Fiber.join(second);
      expect(host.statfsCalls).toBe(3);
      expect(host.realpathCalls + host.statfsCalls).toBeLessThanOrEqual(3);
    }).pipe(
      Effect.ensuring(Effect.sync(setup)),
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          "/proc/self/mountinfo": ["48 1 252:0 / / rw,relatime - ext4 /dev/mapper/vg-root rw"],
        }),
      ),
    ),
  );

  it.effect("keeps T3 pressure readable while discovery mounts are pending or stalled", () =>
    Effect.gen(function* () {
      setup();
      host.worktreesDisk = { bavail: 4 * 1024 * 1024, blocks: 2048 * 1024 * 1024, bsize: 512 };
      host.deferredStatfs.set("/", () => {});
      host.hungStatfsPaths = new Set(["/mnt/stalled-1", "/mnt/stalled-2"]);
      const rootStarted = yield* Deferred.make<void>();
      const stalledStarted = yield* Deferred.make<void>();
      host.onStatfsStart = (path) => {
        if (path === "/") Deferred.doneUnsafe(rootStarted, Exit.void);
        if (path === "/mnt/stalled-1") Deferred.doneUnsafe(stalledStarted, Exit.void);
      };
      const hostResources = yield* HostResources.HostResources;
      const sampleFiber = yield* Effect.forkChild(hostResources.read);
      yield* TestClock.adjust("200 millis");
      yield* Deferred.await(rootStarted);
      // Even while discovery is actively probing `/`, primary slots stay reserved for `readPressure`.
      const overlappingPressure = yield* hostResources.readPressure;
      expect(overlappingPressure).toMatchObject({ disk: "severe", diskFreeBytes: 2 * GiB });
      host.deferredStatfs.get("/")?.();
      yield* Deferred.await(stalledStarted);
      yield* TestClock.adjust("2 seconds");
      const snapshot = yield* Fiber.join(sampleFiber);
      expect(snapshot.diskFreeBytes).toBe(2 * GiB);
      expect(snapshot.disks).toEqual([
        { mount: "/", freeBytes: 256 * GiB, totalBytes: 512 * GiB, isT3Storage: true },
      ]);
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

  it.effect("bounds total optional disk probing to one shared deadline across slow mounts", () =>
    Effect.gen(function* () {
      setup();
      const slowMounts = Array.from({ length: 8 }, (_, index) => `/mnt/slow-${index + 1}`);
      for (const mount of slowMounts) host.deferredStatfs.set(mount, () => {});
      const started1 = yield* Deferred.make<void>();
      const started2 = yield* Deferred.make<void>();
      const started3 = yield* Deferred.make<void>();
      host.onStatfsStart = (path) => {
        if (path === "/mnt/slow-1") Deferred.doneUnsafe(started1, Exit.void);
        if (path === "/mnt/slow-2") Deferred.doneUnsafe(started2, Exit.void);
        if (path === "/mnt/slow-3") Deferred.doneUnsafe(started3, Exit.void);
      };
      const hostResources = yield* HostResources.HostResources;
      const fiber = yield* Effect.forkChild(hostResources.read);
      yield* TestClock.adjust("200 millis");
      yield* Deferred.await(started1);
      yield* TestClock.adjust("700 millis");
      host.deferredStatfs.get("/mnt/slow-1")?.();
      yield* Deferred.await(started2);
      yield* TestClock.adjust("700 millis");
      host.deferredStatfs.get("/mnt/slow-2")?.();
      yield* Deferred.await(started3);
      yield* TestClock.adjust("100 millis");
      const snapshot = yield* Fiber.join(fiber);
      host.deferredStatfs.get("/mnt/slow-3")?.();
      expect(snapshot.cpuCount).toBe(8);
      expect(snapshot.disks?.map((disk) => disk.mount)).toEqual([
        "/",
        "/mnt/slow-1",
        "/mnt/slow-2",
      ]);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          "/proc/self/mountinfo": [
            [
              "48 1 252:0 / / rw,relatime - ext4 /dev/mapper/vg-root rw",
              ...Array.from(
                { length: 8 },
                (_, index) =>
                  `${50 + index} 48 259:${index + 1} / /mnt/slow-${index + 1} rw,relatime - ext4 /dev/nvme${index + 1}n1p1 rw`,
              ),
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
      yield* read.pipe(Effect.provide(winLayer));
      expect(commands).toEqual([
        String.raw`D:\WinSys\System32\WindowsPowerShell\v1.0\powershell.exe`,
      ]);
    }),
  );
});

describe("host mount parsers", () => {
  it("parses Linux mountinfo, filtering pseudo/boot/loop mounts and deduplicating bind, btrfs, and WSL mounts", () => {
    const mountInfo = [
      "34 48 0:30 / /run rw,nosuid - tmpfs tmpfs rw",
      "48 1 252:0 / / rw,relatime - ext4 /dev/mapper/ubuntu--vg-root rw",
      "54 48 259:2 / /boot rw,relatime - ext4 /dev/nvme0n1p2 rw",
      "60 48 7:0 / /snap/core/1 ro,nodev - squashfs /dev/loop0 ro",
      "62 48 8:16 / /mnt/readonly ro,relatime - ext4 /dev/sdb1 ro",
      "67 48 252:4 / /work rw,noatime - xfs /dev/mapper/ubuntu--vg-work rw",
      "395 48 252:4 /.t3 /home/theo/.t3 rw,noatime - xfs /dev/mapper/ubuntu--vg-work rw",
      "410 48 0:45 / /run/media/theo/My\\040Drive rw,relatime - exfat /dev/sdc1 rw",
      "420 48 0:51 /@ /mnt/btrfs rw,relatime - btrfs /dev/nvme1n1p1 rw",
      "421 48 0:52 /@home /mnt/btrfs/home rw,relatime - btrfs /dev/nvme1n1p1 rw",
      "430 48 0:60 / /tank/projects rw,noatime - zfs tank/projects rw",
      "440 48 0:70 / /mnt/c rw,noatime - 9p drvfs rw,aname=drvfs;path=C:\\;symlinkroot=/mnt/",
      "441 48 0:70 /Users /mnt/win-users rw,noatime - 9p drvfs rw,aname=drvfs;path=C:\\;symlinkroot=/mnt/",
    ].join("\n");

    expect(
      HostResources.parseLinuxMounts(mountInfo, ["/home/theo/.t3", "/home/theo/.t3/worktrees"]),
    ).toEqual([
      { mount: "/", isT3Storage: false },
      { mount: "/work", isT3Storage: true },
      { mount: "/run/media/theo/My Drive", isT3Storage: false },
      { mount: "/mnt/btrfs", isT3Storage: false },
      { mount: "/mnt/c", isT3Storage: false },
    ]);
  });

  it("parses macOS mount output, collapsing APFS containers and ignoring nobrowse/network mounts", () => {
    const mountOutput = [
      "/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)",
      "devfs on /dev (devfs, local, nobrowse)",
      "/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse, protect, root data)",
      "/dev/disk3s7 on /Volumes/SharedPool (apfs, local, journaled)",
      "/dev/disk5s1 on /Volumes/Samsung T7 (apfs, local, nodev, nosuid, journaled)",
      "/dev/disk7s1 on /Volumes/Firefox (apfs, local, nodev, nosuid, read-only, noowners)",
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
  diskBusy: null,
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
  diskBusy: null,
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
  it("reads how busy the disks were", () => {
    const stats = (nvme: number, sda: number) =>
      ` 259       0 nvme0n1 5 0 9 1 7 0 3 2 0 ${nvme} 4 0 0 0 0 0 0\n` +
      `   8       0 sda 5 0 9 1 7 0 3 2 0 ${sda} 4 0 0 0 0 0 0\n`;
    const before = HostResources.diskBusyTicks(stats(1000, 500));
    expect(before).toEqual(
      new Map([
        ["nvme0n1", 1000],
        ["sda", 500],
      ]),
    );
    expect(
      HostResources.diskBusyPercent([{ at: 0, ticks: before }], {
        at: 2000,
        ticks: HostResources.diskBusyTicks(stats(1030, 2500)),
      }),
    ).toBe(100);
    expect(
      HostResources.diskBusyPercent([{ at: 0, ticks: before }], {
        at: 2000,
        ticks: HostResources.diskBusyTicks(stats(1030, 510)),
      }),
    ).toBe(2);
    expect(HostResources.diskBusyTicks("")).toEqual(new Map());
    expect(
      HostResources.diskBusyPercent([{ at: 0, ticks: before }], { at: 2000, ticks: new Map() }),
    ).toBeNull();
  });

  it("adds up disks that stalled at different times", () => {
    const stats = (a: number, b: number) =>
      `   8       0 sda 5 0 9 1 7 0 3 2 0 ${a} 4 0 0 0 0 0 0\n` +
      `   8      16 sdb 5 0 9 1 7 0 3 2 0 ${b} 4 0 0 0 0 0 0\n`;
    const diskBusy = HostResources.diskBusyPercent(
      [{ at: 0, ticks: HostResources.diskBusyTicks(stats(0, 0)) }],
      { at: 60_000, ticks: HostResources.diskBusyTicks(stats(12_000, 12_000)) },
    );
    expect(diskBusy).toBe(40);
    expect(
      HostResources.nextPressureLevels(HostResources.CALM, { ...quiet, ioFull: 40, diskBusy }).io,
    ).toBe("severe");
  });

  it("measures a newly attached disk from its own oldest usable retained baseline", () => {
    const onlyA = (a: number) => `   8       0 sda 5 0 9 1 7 0 3 2 0 ${a} 4 0 0 0 0 0 0\n`;
    const both = (a: number, b: number) =>
      `${onlyA(a)}   8      16 sdb 5 0 9 1 7 0 3 2 0 ${b} 4 0 0 0 0 0 0\n`;
    const diskBusy = HostResources.diskBusyPercent(
      [
        { at: 0, ticks: HostResources.diskBusyTicks(onlyA(1000)) },
        { at: 5_000, ticks: HostResources.diskBusyTicks(both(1000, 0)) },
      ],
      { at: 10_000, ticks: HostResources.diskBusyTicks(both(1000, 5_000)) },
    );
    expect(diskBusy).toBe(100);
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
      name: "macOS critical memory pressure",
      previous: {},
      sample: { ...unread, darwinMemoryLevel: 4 },
      expected: { memory: "severe" },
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
      name: "storage stalling every task",
      previous: {},
      sample: { ...quiet, ioFull: 12 },
      expected: { io: "elevated" },
    },
    {
      name: "io PSI from waits that touch no disk, such as an idle io_uring terminal",
      previous: {},
      sample: { ...quiet, ioFull: 77, diskBusy: 1.5 },
      expected: {},
    },
    {
      name: "io PSI that was elevated, now with an idle disk",
      previous: { io: "elevated" },
      sample: { ...quiet, ioFull: 77, diskBusy: 1 },
      expected: {},
    },
    {
      name: "a disk under 5 GiB free",
      previous: {},
      sample: { ...quiet, diskFreeBytes: 4 * GiB },
      expected: { disk: "severe" },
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

  const ioStalled = "some avg10=80.00 avg60=77.00\nfull avg10=78.00 avg60=75.00\n";
  const calmCpu = "some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n";
  const diskstats = (ioTicks: number, device = "nvme1n1") =>
    ` 259       1 ${device} 5 0 9 1 7 0 3 2 0 ${ioTicks} 4 0 0 0 0 0 0\n`;
  const firstIo = Effect.gen(function* () {
    const hostResources = yield* HostResources.HostResources;
    const fiber = yield* Effect.forkChild(hostResources.readPressure);
    yield* TestClock.adjust("200 millis");
    return (yield* Fiber.join(fiber)).io;
  });

  it.effect("ignores io PSI while no disk is busy", () =>
    Effect.gen(function* () {
      setup();
      // 3 ms with I/O in flight over 200 ms, as with Ghostty waiting in io_uring.
      expect(yield* firstIo).toBe("none");
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/pressure/cpu": [calmCpu],
          "/proc/pressure/io": [ioStalled],
          "/proc/diskstats": [diskstats(1000), diskstats(1003)],
        }),
      ),
    ),
  );

  const networkMounts = [
    { fsType: "nfs4", mountLine: "nas:/work /mnt/work nfs4 rw,hard 0 0" },
    {
      fsType: "fuse.glusterfs",
      mountLine: "storage:/vol /mnt/vol fuse.glusterfs rw,default_permissions 0 0",
    },
  ] as const;

  const withNetworkMount = (
    mountLine: string,
    taskStates: ReadonlyArray<"D" | "S">,
    diskReadings: ReadonlyArray<string> = [diskstats(1000), diskstats(1000)],
  ) =>
    pressured({
      "/proc/pressure/cpu": [calmCpu],
      "/proc/pressure/io": [ioStalled],
      "/proc/diskstats": diskReadings,
      "/proc/mounts": [`/dev/nvme1n1p2 / ext4 rw 0 0\n${mountLine}\n`],
      "/proc/4242/task/4242/stat": ["4242 (ghostty) S 1 4242 4242 0 -1\n"],
      "/proc/4242/task/4250/stat": taskStates.map(
        (taskState) => `4250 (node (worker)) ${taskState} 1 4242 4242 0 -1\n`,
      ),
    });

  it.effect.each(networkMounts)("keeps io pressure from a task stuck on $fsType", ({ mountLine }) =>
    Effect.gen(function* () {
      setup();
      expect(yield* firstIo).toBe("severe");
    }).pipe(Effect.provide(withNetworkMount(mountLine, ["D"]))),
  );

  it.effect.each(networkMounts)(
    "ignores io PSI from idle waits with an unused $fsType mount",
    ({ mountLine }) =>
      Effect.gen(function* () {
        setup();
        expect(yield* firstIo).toBe("none");
      }).pipe(Effect.provide(withNetworkMount(mountLine, ["S"]))),
  );

  it.effect.each(networkMounts)(
    "retains recent $fsType stall exemption after disk activity drops below PSI",
    ({ mountLine }) =>
      Effect.gen(function* () {
        setup();
        // First sample: 95% disk busy (>= 75% PSI) with a D-state task records the stall.
        expect(yield* firstIo).toBe("severe");
        // Five seconds later: ~3.65% disk busy and task in S still honors the recent-stall window.
        yield* TestClock.adjust("5 seconds");
        const next = yield* (yield* HostResources.HostResources).readPressure;
        expect(next.io).toBe("severe");
      }).pipe(
        Effect.provide(withNetworkMount(mountLine, ["D", "S"], [diskstats(1000), diskstats(1190)])),
      ),
  );

  it.effect("reports io pressure while a disk is busy", () =>
    Effect.gen(function* () {
      setup();
      expect(yield* firstIo).toBe("severe");
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/pressure/cpu": [calmCpu],
          "/proc/pressure/io": [ioStalled],
          "/proc/diskstats": [diskstats(1000), diskstats(1190)],
        }),
      ),
    ),
  );

  it.effect("reports io pressure from a busy disk that appears after the initial baseline", () =>
    Effect.gen(function* () {
      setup();
      expect(yield* firstIo).toBe("none");
      yield* TestClock.adjust("5 seconds");
      const hostResources = yield* HostResources.HostResources;
      expect((yield* hostResources.readPressure).io).toBe("none");
      yield* TestClock.adjust("5 seconds");
      expect((yield* hostResources.readPressure).io).toBe("severe");
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/pressure/cpu": [calmCpu],
          "/proc/pressure/io": [ioStalled],
          "/proc/diskstats": [
            diskstats(1000),
            diskstats(1000),
            `${diskstats(1000)}${diskstats(0, "nvme2n1")}`,
            `${diskstats(1000)}${diskstats(5000, "nvme2n1")}`,
          ],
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
});
