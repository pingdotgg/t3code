// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { TestClock } from "effect/testing";
import { vi } from "vite-plus/test";

import { makeLinuxSampler, resolveLinuxHostInfo } from "./hostMonitor.linux.ts";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual };
});

const PF_KTHREAD = 0x00200000;

function statLine(
  pid: number,
  comm: string,
  ppid: number,
  start: number,
  flags = 0x400100,
  utime = 200,
  stime = 100,
) {
  const fields = Array.from({ length: 50 }, () => "0");
  fields[0] = "S";
  fields[1] = String(ppid);
  fields[6] = String(flags);
  fields[11] = String(utime);
  fields[12] = String(stime);
  fields[19] = String(start);
  fields[21] = "10";
  return `${pid} (${comm}) ${fields.join(" ")}\n`;
}

const fakeProc = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-host-monitor-" });
  const files: Record<string, string> = {
    stat: "cpu  100 0 50 800 50 0 0 0 0 0\ncpu0 100 0 50 800 50 0 0 0 0 0\n",
    meminfo:
      "MemTotal: 1000 kB\nMemAvailable: 400 kB\nBuffers: 10 kB\nCached: 90 kB\nActive: 200 kB\n",
    uptime: "1000.00 2000.00\n",
    // A container: OverlayFS at `/`, a host disk bind-mounted as a file and as a directory,
    // and network and FUSE mounts that are never asked for their size.
    "self/mountinfo": [
      "600 500 0:52 / / rw - overlay overlay rw",
      "601 600 0:5 / /proc rw - proc proc rw",
      `610 600 8:1 /c/hosts ${root}/mnt/hosts rw - ext4 /dev/sda1 rw`,
      `611 600 8:1 /home/dev/project ${root}/mnt/workspace rw - ext4 /dev/sda1 rw`,
      `612 611 8:1 /home/dev/project/sub ${root}/mnt/workspace/sub rw - ext4 /dev/sda1 rw`,
      `620 600 0:60 / ${root}/mnt/nfs rw - nfs4 server:/export rw`,
      `621 600 0:61 / ${root}/mnt/sshfs rw - fuse.sshfs dev@remote:/ rw`,
      "",
    ].join("\n"),
    "mnt/hosts": "127.0.0.1 localhost\n",
    "mnt/workspace/sub/README": "",
    "mnt/nfs/README": "",
    "mnt/sshfs/README": "",
    diskstats: "   8       0 sda 10 0 4 0 10 0 8 0 0 0 0\n",
    "1/stat": statLine(1, "init", 0, 1),
    "1/status": "Uid:\t0\t0\t0\t0\n",
    // Inside a pid namespace, pid 2 is an ordinary process.
    "2/stat": statLine(2, "worker", 1, 2),
    "3/stat": statLine(3, "kworker/0:0", 0, 1, 0x04208040),
    "4/stat": statLine(4, "kthread child", 2, 1, PF_KTHREAD),
    "50/stat": statLine(50, "node app", 1, 50_000),
    "50/status": "Uid:\t1000\t1000\t1000\t1000\n",
    "50/cmdline": "python3\0-m\0pytest\0-k\0slow tests\0",
    "60/stat": statLine(60, "zombie", 50, 60_000),
  };
  for (const [path, text] of Object.entries(files)) {
    const slash = path.lastIndexOf("/");
    if (slash !== -1) {
      yield* fs.makeDirectory(`${root}/${path.slice(0, slash)}`, { recursive: true });
    }
    yield* fs.writeFileString(`${root}/${path}`, text);
  }
  return root;
}).pipe(Effect.orDie);

describe("makeLinuxSampler", () => {
  it.effect("reads host counters and user processes from a /proc tree", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const procRoot = yield* fakeProc;
        const sampler = makeLinuxSampler({
          procRoot,
          clockTicks: 100,
          pageSize: 4096,
          users: new Map([[1000, "dev"]]),
        });
        const sample = yield* sampler("full");
        expect(sample.vitals).not.toBeNull();
        expect(sample.vitals!.cpu.overall).toEqual({ idle: 850, total: 1000 });
        expect(sample.vitals!.cpuCount).toBe(1);
        expect(sample.vitals!.memoryTotalBytes).toBe(1000 * 1024);
        expect(sample.vitals!.memoryAvailableBytes).toBe(400 * 1024);
        expect(sample.vitals!.memoryCacheBytes).toBe(100 * 1024);
        expect(sample.vitals!.disk).toEqual(
          new Map([["sda", { readBytes: 4 * 512, writeBytes: 8 * 512 }]]),
        );
        expect(sample.mounts!.map((mount) => [mount.mountPoint, mount.device])).toEqual([
          ["/", "overlay"],
          [`${procRoot}/mnt/workspace`, "/dev/sda1"],
        ]);
        const byPid = new Map(sample.processes!.map((process) => [process.pid, process]));
        expect([...byPid.keys()].toSorted((left, right) => left - right)).toEqual([1, 2, 50, 60]);
        expect(byPid.get(50)).toMatchObject({
          ppid: 1,
          name: "node app",
          uid: 1000,
          user: "dev",
          command: "python3 -m pytest -k slow tests",
          startTimeTicks: "50000",
          uptimeSeconds: 500,
          cpuSeconds: 3,
          rssBytes: 10 * 4096,
        });
        expect(byPid.get(60)).toMatchObject({ command: "zombie", uid: null });
        expect(byPid.get(1)!.user).toBe("0");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reads live command and uid on every active scan without stale metadata caching", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const procRoot = yield* fakeProc;
        const sampler = makeLinuxSampler({
          procRoot,
          clockTicks: 100,
          pageSize: 4096,
          users: new Map([
            [1000, "dev"],
            [2000, "worker"],
          ]),
        });

        const first = yield* sampler("full");
        expect(first.hasMetadata).toBe(true);
        expect(first.processes!.find((p) => p.pid === 50)).toMatchObject({
          uid: 1000,
          user: "dev",
          command: "python3 -m pytest -k slow tests",
          cpuSeconds: 3,
        });

        // Mutate status (setuid) and cmdline (same-comm execve) without changing startTimeTicks or comm.
        yield* fs.writeFileString(
          `${procRoot}/50/stat`,
          statLine(50, "node app", 1, 50_000, 0x400100, 400, 200),
        );
        yield* fs.writeFileString(`${procRoot}/50/status`, "Uid:\t2000\t2000\t2000\t2000\n");
        yield* fs.writeFileString(
          `${procRoot}/50/cmdline`,
          ["python3", "-m", "http.server", "8080", ""].join("\0"),
        );

        const second = yield* sampler("full");
        expect(second.processes!.find((p) => p.pid === 50)).toMatchObject({
          uid: 2000,
          user: "worker",
          command: "python3 -m http.server 8080",
          cpuSeconds: 6,
        });

        // Another live change reflected immediately on processesOnly as well.
        yield* fs.writeFileString(`${procRoot}/50/status`, "Uid:\t1000\t1000\t1000\t1000\n");
        yield* fs.writeFileString(`${procRoot}/50/cmdline`, "re-execed\0--fresh\0");
        const third = yield* sampler("processesOnly");
        expect(third.processes!.find((p) => p.pid === 50)).toMatchObject({
          uid: 1000,
          user: "dev",
          command: "re-execed --fresh",
        });

        // If a cached kernel-thread PID exits and is recreated as a user process, its new inode/ctime
        // busts the kthread skip cache and reports the new user process immediately.
        expect(third.processes!.find((p) => p.pid === 3)).toBeUndefined();
        yield* fs.remove(`${procRoot}/3`, { recursive: true });
        yield* fs.makeDirectory(`${procRoot}/3`, { recursive: true });
        yield* fs.writeFileString(`${procRoot}/3/stat`, statLine(3, "reused-user", 1, 90_000));
        yield* fs.writeFileString(`${procRoot}/3/status`, "Uid:\t1000\t1000\t1000\t1000\n");
        yield* fs.writeFileString(`${procRoot}/3/cmdline`, "reused-user\0--alive\0");
        const fourth = yield* sampler("full");
        expect(fourth.processes!.find((p) => p.pid === 3)).toMatchObject({
          pid: 3,
          uid: 1000,
          user: "dev",
          command: "reused-user --alive",
        });
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "skips mounts and process metadata in vitalsOnly/fullIdle, hydrates on metadataOnly, and batches scans",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const procRoot = yield* fakeProc;
          // Add enough extra PIDs to exercise multiple event-loop yield batches (> 64 PIDs).
          for (let pid = 100; pid < 235; pid += 1) {
            yield* fs.makeDirectory(`${procRoot}/${pid}`, { recursive: true });
            yield* fs.writeFileString(
              `${procRoot}/${pid}/stat`,
              statLine(pid, `batch-${pid}`, 1, 10_000 + pid),
            );
          }

          const sampler = makeLinuxSampler({
            procRoot,
            clockTicks: 100,
            pageSize: 4096,
            users: new Map([[1000, "dev"]]),
          });

          // vitalsOnly reads only host vitals: no processes, no mounts.
          const vitalsOnly = yield* sampler("vitalsOnly");
          expect(vitalsOnly.vitals).not.toBeNull();
          expect(vitalsOnly.vitalsMonoMs).not.toBeNull();
          expect(vitalsOnly.processesMonoMs).toBeNull();
          expect(vitalsOnly.processes).toBeNull();
          expect(vitalsOnly.mounts).toBeNull();
          expect(vitalsOnly.hasMetadata).toBe(false);

          // fullIdle reads /proc/<pid>/stat only: no mounts, no status/cmdline/uptime.
          const fullIdle = yield* sampler("fullIdle");
          expect(fullIdle.vitals).not.toBeNull();
          expect(fullIdle.vitalsMonoMs).not.toBeNull();
          expect(fullIdle.processesMonoMs).not.toBeNull();
          expect(fullIdle.mounts).toBeNull();
          expect(fullIdle.hasMetadata).toBe(false);
          expect(fullIdle.processes!.length).toBe(4 + 135);
          expect(fullIdle.processes!.find((p) => p.pid === 50)).toMatchObject({
            pid: 50,
            name: "node app",
            command: "node app",
            uid: null,
            user: null,
            uptimeSeconds: null,
            cpuSeconds: 3,
          });

          // metadataOnly hydrates live mounts and status/cmdline/uptime without setting processesMonoMs.
          const hydrated = yield* sampler("metadataOnly");
          expect(hydrated.vitals).toBeNull();
          expect(hydrated.vitalsMonoMs).toBeNull();
          expect(hydrated.processesMonoMs).toBeNull();
          expect(hydrated.hasMetadata).toBe(true);
          expect(hydrated.metadataOnly).toBe(true);
          expect(hydrated.mounts!.length).toBe(2);
          expect(hydrated.processes!.find((p) => p.pid === 50)).toMatchObject({
            uid: 1000,
            user: "dev",
            command: "python3 -m pytest -k slow tests",
            uptimeSeconds: 500,
          });

          // Clearing mountinfo is reflected immediately on processesOnly (no stale mount cache).
          yield* fs.writeFileString(`${procRoot}/self/mountinfo`, "");
          const procsOnly = yield* sampler("processesOnly");
          expect(procsOnly.vitals).toBeNull();
          expect(procsOnly.vitalsMonoMs).toBeNull();
          expect(procsOnly.processesMonoMs).not.toBeNull();
          expect(procsOnly.hasMetadata).toBe(true);
          expect(procsOnly.processes!.length).toBe(4 + 135);
          expect(procsOnly.mounts).toEqual([]);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "records processesMonoMs after mount probing so a slow mount cannot skew process CPU",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const procRoot = yield* fakeProc;
          const sampler = makeLinuxSampler({
            procRoot,
            clockTicks: 100,
            pageSize: 4096,
            users: new Map([[1000, "dev"]]),
          });

          const mountStarted = yield* Deferred.make<void>();
          let releaseMount!: () => void;
          const mountGate = new Promise<void>((resolve) => {
            releaseMount = resolve;
          });
          const realStatfs = NodeFSP.statfs;
          let delayedOnce = false;
          const spy = vi.spyOn(NodeFSP, "statfs").mockImplementation((async (
            target: Parameters<typeof realStatfs>[0],
          ) => {
            if (!delayedOnce) {
              delayedOnce = true;
              Deferred.doneUnsafe(mountStarted, Exit.void);
              await mountGate;
            }
            return realStatfs(target);
          }) as typeof realStatfs);

          try {
            const sampleFiber = yield* Effect.forkChild(sampler("full"));
            yield* Deferred.await(mountStarted);
            // Advance TestClock by 500ms (within the 1s mount timeout) while mount statfs is blocked.
            yield* TestClock.adjust("500 millis");
            releaseMount();
            const sample = yield* Fiber.join(sampleFiber);

            expect(sample.vitalsMonoMs).toBe(0);
            expect(sample.processesMonoMs).toBe(500);
          } finally {
            releaseMount();
            spy.mockRestore();
          }
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "bounds hung mount stat and statfs probes with a timeout and per-path in-flight guard",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const procRoot = yield* fakeProc;
          const workspaceMount = `${procRoot}/mnt/workspace`;
          const subMount = `${procRoot}/mnt/workspace/sub`;
          const sampler = makeLinuxSampler({
            procRoot,
            clockTicks: 100,
            pageSize: 4096,
            users: new Map([[1000, "dev"]]),
          });

          const statStarted = yield* Deferred.make<void>();
          const statSettled = yield* Deferred.make<void>();
          let releaseStat!: () => void;
          const statGate = new Promise<void>((resolve) => {
            releaseStat = resolve;
          });
          let hangWorkspaceStat = true;
          let workspaceStatCalls = 0;
          let subStatCalls = 0;
          const realStat = NodeFSP.stat;
          const statSpy = vi.spyOn(NodeFSP, "stat").mockImplementation((async (
            target: Parameters<typeof realStat>[0],
            options?: Parameters<typeof realStat>[1],
          ) => {
            if (target === subMount) subStatCalls += 1;
            if (target === workspaceMount) {
              workspaceStatCalls += 1;
              if (hangWorkspaceStat) {
                Deferred.doneUnsafe(statStarted, Exit.void);
                await statGate;
                const result = await realStat(target, options);
                Deferred.doneUnsafe(statSettled, Exit.void);
                return result;
              }
            }
            return realStat(target, options);
          }) as typeof realStat);

          const rootStatfsDone = yield* Deferred.make<void>();
          let workspaceStatfsCalls = 0;
          const realStatfs = NodeFSP.statfs;
          const statfsSpy = vi.spyOn(NodeFSP, "statfs").mockImplementation((async (
            target: Parameters<typeof realStatfs>[0],
            options?: Parameters<typeof realStatfs>[1],
          ) => {
            if (target === workspaceMount) workspaceStatfsCalls += 1;
            const result = await realStatfs(target, options);
            if (target === "/") Deferred.doneUnsafe(rootStatfsDone, Exit.void);
            return result;
          }) as typeof realStatfs);

          try {
            const firstFiber = yield* Effect.forkChild(sampler("full"));
            yield* Deferred.await(statStarted);
            yield* Deferred.await(rootStatfsDone);
            yield* TestClock.adjust("1 second");
            yield* Effect.yieldNow;
            const firstExit = firstFiber.pollUnsafe();
            expect(firstExit).toBeDefined();
            if (firstExit === undefined || !Exit.isSuccess(firstExit)) {
              return;
            }
            const first = firstExit.value;

            expect(first.vitals).not.toBeNull();
            expect(first.processes!.length).toBeGreaterThan(0);
            expect(first.mounts!.map((mount) => mount.mountPoint)).toEqual(["/"]);
            expect(workspaceStatCalls).toBe(1);
            expect(subStatCalls).toBe(0);

            // Second scan while first probe is still hung returns immediately without spawning another probe.
            const second = yield* sampler("full");
            expect(second.mounts!.map((mount) => mount.mountPoint)).toEqual(["/"]);
            expect(workspaceStatCalls).toBe(1);
            expect(subStatCalls).toBe(0);

            // Once the hung stat finally settles, it does not call statfs for the timed-out probe,
            // and the next scan probes the recovered mount normally.
            hangWorkspaceStat = false;
            releaseStat();
            yield* Deferred.await(statSettled);
            // Flush microtasks so the probe's `.finally()` clears the in-flight guard.
            yield* Effect.promise(
              () =>
                new Promise<void>((resolve) =>
                  queueMicrotask(() => queueMicrotask(() => resolve())),
                ),
            );
            expect(workspaceStatfsCalls).toBe(0);

            const third = yield* sampler("full");
            expect(third.mounts!.map((mount) => mount.mountPoint)).toEqual(["/", workspaceMount]);
            expect(workspaceStatCalls).toBe(2);
            expect(workspaceStatfsCalls).toBe(1);
          } finally {
            hangWorkspaceStat = false;
            releaseStat();
            statSpy.mockRestore();
            statfsSpy.mockRestore();
          }
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("bounds hung mount statfs probes with a timeout and per-path in-flight guard", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const procRoot = yield* fakeProc;
        const workspaceMount = `${procRoot}/mnt/workspace`;
        const sampler = makeLinuxSampler({
          procRoot,
          clockTicks: 100,
          pageSize: 4096,
          users: new Map([[1000, "dev"]]),
        });

        const statfsStarted = yield* Deferred.make<void>();
        const statfsSettled = yield* Deferred.make<void>();
        const rootStatfsDone = yield* Deferred.make<void>();
        let releaseStatfs!: () => void;
        const statfsGate = new Promise<void>((resolve) => {
          releaseStatfs = resolve;
        });
        let hangStatfs = true;
        let workspaceStatfsCalls = 0;
        const realStatfs = NodeFSP.statfs;
        const statfsSpy = vi.spyOn(NodeFSP, "statfs").mockImplementation((async (
          target: Parameters<typeof realStatfs>[0],
          options?: Parameters<typeof realStatfs>[1],
        ) => {
          if (target === workspaceMount) {
            workspaceStatfsCalls += 1;
            if (hangStatfs) {
              Deferred.doneUnsafe(statfsStarted, Exit.void);
              await statfsGate;
              const result = await realStatfs(target, options);
              Deferred.doneUnsafe(statfsSettled, Exit.void);
              return result;
            }
          }
          const result = await realStatfs(target, options);
          if (target === "/") Deferred.doneUnsafe(rootStatfsDone, Exit.void);
          return result;
        }) as typeof realStatfs);

        try {
          const firstFiber = yield* Effect.forkChild(sampler("full"));
          yield* Deferred.await(statfsStarted);
          yield* Deferred.await(rootStatfsDone);
          yield* TestClock.adjust("1 second");
          yield* Effect.yieldNow;
          const first = yield* Fiber.join(firstFiber);

          expect(first.mounts!.map((mount) => mount.mountPoint)).toEqual(["/"]);
          expect(workspaceStatfsCalls).toBe(1);

          // Second scan while statfs is still hung does not launch another statfs for that path.
          const second = yield* sampler("full");
          expect(second.mounts!.map((mount) => mount.mountPoint)).toEqual(["/"]);
          expect(workspaceStatfsCalls).toBe(1);

          hangStatfs = false;
          releaseStatfs();
          yield* Deferred.await(statfsSettled);
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve) => queueMicrotask(() => queueMicrotask(() => resolve()))),
          );

          const third = yield* sampler("full");
          expect(third.mounts!.map((mount) => mount.mountPoint)).toEqual(["/", workspaceMount]);
          expect(workspaceStatfsCalls).toBe(2);
        } finally {
          hangStatfs = false;
          releaseStatfs();
          statfsSpy.mockRestore();
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "resolves non-4KiB page size from /proc/self/auxv when getconf fails so active and idle RSS match",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const procRoot = yield* fakeProc;
          const wordBytes = 8;
          const littleEndian = NodeOS.endianness() === "LE";
          const auxv = Buffer.alloc(wordBytes * 6);
          const view = new DataView(auxv.buffer, auxv.byteOffset, auxv.byteLength);
          const writePair = (index: number, type: number, value: number) => {
            const offset = index * wordBytes * 2;
            view.setBigUint64(offset, BigInt(type), littleEndian);
            view.setBigUint64(offset + 8, BigInt(value), littleEndian);
          };
          writePair(0, 6, 65_536); // AT_PAGESZ = 64 KiB
          writePair(1, 17, 100); // AT_CLKTCK = 100
          writePair(2, 0, 0); // AT_NULL
          yield* fs.writeFile(`${procRoot}/self/auxv`, auxv);

          const failingSpawner = Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.fail(
                PlatformError.systemError({
                  _tag: "NotFound",
                  module: "ChildProcess",
                  method: "spawn",
                  pathOrDescriptor: "getconf",
                }),
              ),
            ),
          );
          const info = yield* resolveLinuxHostInfo(procRoot).pipe(
            Effect.provide(failingSpawner),
            Effect.provideService(HostProcess.Architecture, "arm64"),
          );
          expect(info.pageSize).toBe(65_536);
          expect(info.clockTicks).toBe(100);

          const sampler = makeLinuxSampler(info);
          const fullSample = yield* sampler("full");
          const idleSample = yield* sampler("fullIdle");
          expect(fullSample.processes!.find((p) => p.pid === 50)?.rssBytes).toBe(10 * 65_536);
          expect(idleSample.processes!.find((p) => p.pid === 50)?.rssBytes).toBe(10 * 65_536);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("guards against PID reuse between /proc/<pid>/stat and status/cmdline reads", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const procRoot = yield* fakeProc;
        const sampler = makeLinuxSampler({
          procRoot,
          clockTicks: 100,
          pageSize: 4096,
          users: new Map([
            [1000, "dev"],
            [2000, "worker"],
          ]),
        });

        const targetStatusPath = `${procRoot}/50/status`;
        let reusedOnce = false;
        const realOpenSync = NodeFS.openSync;
        const openSpy = vi.spyOn(NodeFS, "openSync").mockImplementation(((
          path: Parameters<typeof realOpenSync>[0],
          flags: Parameters<typeof realOpenSync>[1],
          mode?: Parameters<typeof realOpenSync>[2],
        ) => {
          if (!reusedOnce && path === targetStatusPath) {
            reusedOnce = true;
            // Simulate PID 50 exiting and being reused by a new process right after /proc/50/stat was read.
            // Renaming the old directory keeps its inode allocated so the recreated directory gets a new inode.
            NodeFS.renameSync(`${procRoot}/50`, `${procRoot}/50.old`);
            NodeFS.mkdirSync(`${procRoot}/50`);
            NodeFS.writeFileSync(
              `${procRoot}/50/stat`,
              statLine(50, "replacement", 1, 90_000, 0x400100, 10, 10),
            );
            NodeFS.writeFileSync(`${procRoot}/50/status`, "Uid:\t2000\t2000\t2000\t2000\n");
            NodeFS.writeFileSync(`${procRoot}/50/cmdline`, "replacement\0--fresh\0");
          }
          return realOpenSync(path, flags, mode);
        }) as typeof realOpenSync);

        try {
          const sample = yield* sampler("full");
          const proc50 = sample.processes!.find((p) => p.pid === 50);
          expect(proc50).toBeDefined();
          // Must never pair old process stat (startTimeTicks 50000, cpuSeconds 3) with replacement metadata.
          expect(proc50).toMatchObject({
            pid: 50,
            name: "replacement",
            startTimeTicks: "90000",
            cpuSeconds: 0.2,
            uid: 2000,
            user: "worker",
            command: "replacement --fresh",
          });
        } finally {
          openSpy.mockRestore();
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "detects same-tick PID reuse via directory inode and drops processes that exit mid-read",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const procRoot = yield* fakeProc;
          const sampler = makeLinuxSampler({
            procRoot,
            clockTicks: 100,
            pageSize: 4096,
            users: new Map([
              [1000, "dev"],
              [2000, "worker"],
            ]),
          });

          const status50 = `${procRoot}/50/status`;
          const status60 = `${procRoot}/60/status`;
          let reused50 = false;
          let removed60 = false;
          const realOpenSync = NodeFS.openSync;
          const openSpy = vi.spyOn(NodeFS, "openSync").mockImplementation(((
            path: Parameters<typeof realOpenSync>[0],
            flags: Parameters<typeof realOpenSync>[1],
            mode?: Parameters<typeof realOpenSync>[2],
          ) => {
            if (!reused50 && path === status50) {
              reused50 = true;
              // Same startTimeTicks (50000) within a single clock tick, distinguished by new /proc/<pid> inode.
              NodeFS.renameSync(`${procRoot}/50`, `${procRoot}/50.old`);
              NodeFS.mkdirSync(`${procRoot}/50`);
              NodeFS.writeFileSync(
                `${procRoot}/50/stat`,
                statLine(50, "same-tick", 1, 50_000, 0x400100, 5, 5),
              );
              NodeFS.writeFileSync(`${procRoot}/50/status`, "Uid:\t2000\t2000\t2000\t2000\n");
              NodeFS.writeFileSync(`${procRoot}/50/cmdline`, "same-tick\0--new\0");
            }
            if (!removed60 && path === status60) {
              removed60 = true;
              // Process 60 exits after /proc/60/stat was read and is not reused.
              NodeFS.rmSync(`${procRoot}/60`, { recursive: true, force: true });
            }
            return realOpenSync(path, flags, mode);
          }) as typeof realOpenSync);

          try {
            const sample = yield* sampler("full");
            expect(sample.processes!.find((p) => p.pid === 50)).toMatchObject({
              pid: 50,
              name: "same-tick",
              startTimeTicks: "50000",
              cpuSeconds: 0.1,
              uid: 2000,
              user: "worker",
              command: "same-tick --new",
            });
            expect(sample.processes!.find((p) => p.pid === 60)).toBeUndefined();
          } finally {
            openSpy.mockRestore();
          }
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "caps global in-flight mount probes below libuv pool size, shares one scan deadline, and preserves healthy mounts",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const procRoot = yield* fakeProc;
          const blockedPaths: string[] = [];
          const mountLines = ["600 500 0:52 / / rw - overlay overlay rw"];
          for (let i = 0; i < 6; i += 1) {
            const path = `${procRoot}/mnt/blocked-${i}`;
            blockedPaths.push(path);
            yield* fs.makeDirectory(path, { recursive: true });
            mountLines.push(`${700 + i} 600 8:${10 + i} / ${path} rw - ext4 /dev/blocked${i} rw`);
          }
          yield* fs.writeFileString(`${procRoot}/self/mountinfo`, `${mountLines.join("\n")}\n`);

          const sampler = makeLinuxSampler({
            procRoot,
            clockTicks: 100,
            pageSize: 4096,
            users: new Map([[1000, "dev"]]),
          });

          const blockedSet = new Set(blockedPaths);
          const twoStarted = yield* Deferred.make<void>();
          let releaseBlocked!: () => void;
          const blockedGate = new Promise<void>((resolve) => {
            releaseBlocked = resolve;
          });
          let activeBlocked = 0;
          let maxConcurrentBlocked = 0;
          let totalBlockedStarts = 0;
          const realStatfs = NodeFSP.statfs;
          const statfsSpy = vi.spyOn(NodeFSP, "statfs").mockImplementation((async (
            target: Parameters<typeof realStatfs>[0],
            options?: Parameters<typeof realStatfs>[1],
          ) => {
            if (typeof target === "string" && blockedSet.has(target)) {
              activeBlocked += 1;
              totalBlockedStarts += 1;
              maxConcurrentBlocked = Math.max(maxConcurrentBlocked, activeBlocked);
              if (totalBlockedStarts >= 2) {
                Deferred.doneUnsafe(twoStarted, Exit.void);
              }
              try {
                await blockedGate;
                return await realStatfs(target, options);
              } finally {
                activeBlocked -= 1;
              }
            }
            return realStatfs(target, options);
          }) as typeof realStatfs);

          vi.stubEnv("UV_THREADPOOL_SIZE", "");
          try {
            // Scan 1: `/` succeeds quickly, then blocked devices hit the global in-flight cap (2 on
            // the default 4-thread pool) and share one 1s scan deadline across all 6 blocked devices.
            const firstFiber = yield* Effect.forkChild(sampler("full"));
            yield* Deferred.await(twoStarted);
            yield* TestClock.adjust("1 second");
            yield* Effect.yieldNow;
            const first = yield* Fiber.join(firstFiber);

            expect(first.mounts!.map((mount) => mount.mountPoint)).toEqual(["/"]);
            expect(maxConcurrentBlocked).toBe(2);
            expect(totalBlockedStarts).toBe(2);

            // Scan 2 while both libuv probe slots are still held by hung devices: returns immediately
            // without spawning new probes and preserves previously known healthy `/`.
            const second = yield* sampler("full");
            expect(second.mounts!.map((mount) => mount.mountPoint)).toEqual(["/"]);
            expect(totalBlockedStarts).toBe(2);
          } finally {
            vi.unstubAllEnvs();
            releaseBlocked();
            statfsSpy.mockRestore();
          }
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "preserves healthy mounts across a main-thread stall exceeding the 1s mount timeout",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const procRoot = yield* fakeProc;
          const sampler = makeLinuxSampler({
            procRoot,
            clockTicks: 100,
            pageSize: 4096,
            users: new Map([[1000, "dev"]]),
          });

          let stalled = false;
          const realStat = NodeFSP.stat;
          const statSpy = vi.spyOn(NodeFSP, "stat").mockImplementation(((
            target: Parameters<typeof realStat>[0],
            options?: Parameters<typeof realStat>[1],
          ) => {
            if (!stalled) {
              stalled = true;
              setImmediate(() => {
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_100);
              });
            }
            return realStat(target, options);
          }) as typeof realStat);

          try {
            const duringStall = yield* sampler("full");
            const nextScan = yield* sampler("full");
            expect(duringStall.mounts!.map((m) => m.mountPoint)).toEqual([
              "/",
              `${procRoot}/mnt/workspace`,
            ]);
            expect(nextScan.mounts!.map((m) => m.mountPoint)).toEqual([
              "/",
              `${procRoot}/mnt/workspace`,
            ]);
          } finally {
            statSpy.mockRestore();
          }
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "reuses in-flight healthy mount probes when the next scan starts right after an interruption",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const procRoot = yield* fakeProc;
          const sampler = makeLinuxSampler({
            procRoot,
            clockTicks: 100,
            pageSize: 4096,
            users: new Map([[1000, "dev"]]),
          });

          const statCalled = yield* Deferred.make<void>();
          const realStat = NodeFSP.stat;
          const statSpy = vi.spyOn(NodeFSP, "stat").mockImplementation(((
            target: Parameters<typeof realStat>[0],
            options?: Parameters<typeof realStat>[1],
          ) => {
            Deferred.doneUnsafe(statCalled, Exit.void);
            return realStat(target, options);
          }) as typeof realStat);

          try {
            const fiber = yield* Effect.forkChild(sampler("full"));
            yield* Deferred.await(statCalled);
            yield* Fiber.interrupt(fiber);
            statSpy.mockRestore();

            const next = yield* sampler("full");
            expect(next.mounts!.map((m) => m.mountPoint)).toEqual([
              "/",
              `${procRoot}/mnt/workspace`,
            ]);
          } finally {
            statSpy.mockRestore();
          }
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "does not cache a replacement user process as a kernel thread when PID reuse happens after stat",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const procRoot = yield* fakeProc;
          const sampler = makeLinuxSampler({
            procRoot,
            clockTicks: 100,
            pageSize: 4096,
            users: new Map([[1000, "dev"]]),
          });

          const kthreadStatPath = `${procRoot}/4/stat`;
          let targetFd: number | undefined;
          let replaced = false;
          const realOpenSync = NodeFS.openSync;
          const realCloseSync = NodeFS.closeSync;
          const openSpy = vi.spyOn(NodeFS, "openSync").mockImplementation(((
            path: Parameters<typeof realOpenSync>[0],
            flags: Parameters<typeof realOpenSync>[1],
            mode?: Parameters<typeof realOpenSync>[2],
          ) => {
            const fd = realOpenSync(path, flags, mode);
            if (!replaced && path === kthreadStatPath) {
              targetFd = fd;
            }
            return fd;
          }) as typeof realOpenSync);
          const closeSpy = vi.spyOn(NodeFS, "closeSync").mockImplementation((fd: number) => {
            realCloseSync(fd);
            if (!replaced && fd === targetFd) {
              replaced = true;
              NodeFS.renameSync(`${procRoot}/4`, `${procRoot}/4.kthread.old`);
              NodeFS.mkdirSync(`${procRoot}/4`);
              NodeFS.writeFileSync(
                `${procRoot}/4/stat`,
                statLine(4, "reused-after-kthread", 1, 95_000),
              );
              NodeFS.writeFileSync(`${procRoot}/4/status`, "Uid:\t1000\t1000\t1000\t1000\n");
              NodeFS.writeFileSync(`${procRoot}/4/cmdline`, "reused-after-kthread\0--live\0");
            }
          });

          try {
            yield* sampler("full");
            expect(replaced).toBe(true);
            const nextActive = yield* sampler("full");
            const nextIdle = yield* sampler("fullIdle");
            expect(nextActive.processes!.find((p) => p.pid === 4)).toMatchObject({
              pid: 4,
              name: "reused-after-kthread",
              uid: 1000,
              user: "dev",
              command: "reused-after-kthread --live",
            });
            expect(nextIdle.processes!.find((p) => p.pid === 4)).toMatchObject({
              pid: 4,
              name: "reused-after-kthread",
            });
          } finally {
            openSpy.mockRestore();
            closeSpy.mockRestore();
          }
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("detects mid-read PID reuse even when the PID identity cache is warm", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const procRoot = yield* fakeProc;
        const sampler = makeLinuxSampler({
          procRoot,
          clockTicks: 100,
          pageSize: 4096,
          users: new Map([
            [1000, "dev"],
            [2000, "worker"],
          ]),
        });

        // Warm the PID identity cache on PID 50.
        const warm = yield* sampler("full");
        expect(warm.processes!.find((p) => p.pid === 50)?.uid).toBe(1000);

        const targetStatusPath = `${procRoot}/50/status`;
        let reusedOnce = false;
        const realOpenSync = NodeFS.openSync;
        const openSpy = vi.spyOn(NodeFS, "openSync").mockImplementation(((
          path: Parameters<typeof realOpenSync>[0],
          flags: Parameters<typeof realOpenSync>[1],
          mode?: Parameters<typeof realOpenSync>[2],
        ) => {
          if (!reusedOnce && path === targetStatusPath) {
            reusedOnce = true;
            NodeFS.renameSync(`${procRoot}/50`, `${procRoot}/50.warm.old`);
            NodeFS.mkdirSync(`${procRoot}/50`);
            // Same startTimeTicks (50000) to prove directory inode verification catches same-tick reuse.
            NodeFS.writeFileSync(
              `${procRoot}/50/stat`,
              statLine(50, "warm-replacement", 1, 50_000, 0x400100, 10, 10),
            );
            NodeFS.writeFileSync(`${procRoot}/50/status`, "Uid:\t2000\t2000\t2000\t2000\n");
            NodeFS.writeFileSync(`${procRoot}/50/cmdline`, "warm-replacement\0--ok\0");
          }
          return realOpenSync(path, flags, mode);
        }) as typeof realOpenSync);

        try {
          const second = yield* sampler("full");
          expect(second.processes!.find((p) => p.pid === 50)).toMatchObject({
            pid: 50,
            name: "warm-replacement",
            startTimeTicks: "50000",
            cpuSeconds: 0.2,
            uid: 2000,
            user: "worker",
            command: "warm-replacement --ok",
          });
        } finally {
          openSpy.mockRestore();
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});
