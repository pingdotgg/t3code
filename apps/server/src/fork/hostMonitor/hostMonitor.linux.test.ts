import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { makeLinuxSampler } from "./hostMonitor.linux.ts";

const PF_KTHREAD = 0x00200000;

function statLine(pid: number, comm: string, ppid: number, start: number, flags = 0x400100) {
  const fields = Array.from({ length: 50 }, () => "0");
  fields[0] = "S";
  fields[1] = String(ppid);
  fields[6] = String(flags);
  fields[11] = "200";
  fields[12] = "100";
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
        const sample = yield* yield* makeLinuxSampler({
          procRoot,
          clockTicks: 100,
          pageSize: 4096,
          users: new Map([[1000, "dev"]]),
        });
        expect(sample.cpu.overall).toEqual({ idle: 850, total: 1000 });
        expect(sample.cpuCount).toBe(1);
        expect(sample.memoryTotalBytes).toBe(1000 * 1024);
        expect(sample.memoryAvailableBytes).toBe(400 * 1024);
        expect(sample.memoryCacheBytes).toBe(100 * 1024);
        expect(sample.disk).toEqual(
          new Map([["sda", { readBytes: 4 * 512, writeBytes: 8 * 512 }]]),
        );
        expect(sample.mounts.map((mount) => [mount.mountPoint, mount.device])).toEqual([
          ["/", "overlay"],
          [`${procRoot}/mnt/workspace`, "/dev/sda1"],
        ]);
        const byPid = new Map(sample.processes.map((process) => [process.pid, process]));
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
});
