// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { TestClock } from "effect/testing";
import { vi } from "vite-plus/test";

import { makeLinuxSampler } from "./hostMonitor.linux.ts";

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
      `612 600 8:1 /home/dev/project/sub ${root}/mnt/workspace/sub rw - ext4 /dev/sda1 rw`,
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
            // Advance TestClock by 2000ms while mount statfs is blocked.
            yield* TestClock.adjust("2000 millis");
            releaseMount();
            const sample = yield* Fiber.join(sampleFiber);

            expect(sample.vitalsMonoMs).toBe(0);
            expect(sample.processesMonoMs).toBe(2_000);
          } finally {
            releaseMount();
            spy.mockRestore();
          }
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
