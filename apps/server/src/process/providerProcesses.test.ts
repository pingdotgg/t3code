// oxlint-disable effecttsgo/node-builtin-import -- real processes stand in for servers and CLIs.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ProcessLauncher from "./ProcessLauncher.ts";
import * as ProviderProcesses from "./providerProcesses.ts";

// Real child processes stand in for servers and CLIs; only PIDs captured at spawn are signalled.
const ownedProcess = Effect.gen(function* () {
  const ready = yield* Deferred.make<void>();
  const exited = yield* Deferred.make<void>();
  const child = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const child = NodeChildProcess.spawn(
        process.execPath,
        ["-e", 'process.stdin.resume(); process.send("ready");'],
        { stdio: ["pipe", "ignore", "ignore", "ipc"] },
      );
      child.once("message", () => Deferred.doneUnsafe(ready, Effect.void));
      child.once("error", (error) => Deferred.doneUnsafe(ready, Effect.die(error)));
      child.once("exit", () => Deferred.doneUnsafe(exited, Effect.void));
      return child;
    }),
    (child) =>
      Effect.sync(() => child.kill("SIGKILL")).pipe(Effect.andThen(Deferred.await(exited))),
  );
  yield* Deferred.await(ready);
  const pid = child.pid;
  assert(pid !== undefined);
  const controller = AcpSessionRuntime.makePosixProcessTreeController("linux");
  const identity = controller.identity(pid);
  assert(identity !== undefined);
  const boot = NodeFS.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  return {
    pid,
    startTime: `${boot}:${identity.startTime}`,
    pgid: 0,
    running: () => {
      const observed = controller.identity(pid);
      return observed !== undefined && !AcpSessionRuntime.posixProcessIsZombie(observed);
    },
    stop: Effect.sync(() => child.kill("SIGKILL")).pipe(Effect.andThen(Deferred.await(exited))),
  };
});

describe.runIf(HostProcess.Platform.defaultValue() === "linux")("ProviderProcesses", () => {
  it.live("reaps only recorded CLIs of dead servers before startup completes", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const directory = NodePath.join(config.stateDir, "provider-processes");
      NodeFS.mkdirSync(directory, { recursive: true });
      type Identity = { readonly pid: number; readonly startTime: string };
      const record = (owner: Identity, processes: ReadonlyArray<Identity>) => {
        const instanceId = NodeCrypto.randomUUID();
        NodeFS.writeFileSync(
          NodePath.join(directory, `${instanceId}.json`),
          JSON.stringify({
            version: 1,
            instanceId,
            hostname: NodeOS.hostname(),
            stateDir: config.stateDir,
            owner: { pid: owner.pid, startTime: owner.startTime },
            processes: processes.map(({ pid, startTime }) => ({ pid, startTime, pgid: 0 })),
          }),
        );
      };
      const reused = (identity: Identity) => ({
        ...identity,
        startTime: identity.startTime.replace(/:\d+$/, ":1"),
      });
      const deadOwner = yield* ownedProcess;
      const liveOwner = yield* ownedProcess;
      const reusedOwner = yield* ownedProcess;
      const liveProvider = yield* ownedProcess;
      const reusedProvider = yield* ownedProcess;
      const orphan = yield* ownedProcess;
      const orphanOfReusedOwner = yield* ownedProcess;
      const unrecorded = yield* ownedProcess;
      record(liveOwner, [liveProvider]);
      record(deadOwner, [reused(reusedProvider)]);
      record(deadOwner, [orphan]);
      record(reused(reusedOwner), [orphanOfReusedOwner]);
      yield* deadOwner.stop;

      const context = yield* Layer.build(ProviderProcesses.layer);
      expect(Context.get(context, ProviderProcesses.ProviderProcesses).hasOtherLiveOwner).toBe(
        true,
      );

      expect({
        orphan: orphan.running(),
        orphanOfReusedOwner: orphanOfReusedOwner.running(),
        liveProvider: liveProvider.running(),
        reusedProvider: reusedProvider.running(),
        reusedOwner: reusedOwner.running(),
        unrecorded: unrecorded.running(),
      }).toEqual({
        orphan: false,
        orphanOfReusedOwner: false,
        liveProvider: true,
        reusedProvider: true,
        reusedOwner: true,
        unrecorded: true,
      });
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-restart-ownership-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

  it.live("registers providers spawned through the server's ProcessLauncher", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const directory = NodePath.join(config.stateDir, "provider-processes");
      const recordedPids = () =>
        NodeFS.readdirSync(directory)
          .filter((file) => file.endsWith(".json"))
          .flatMap(
            (file) =>
              (
                JSON.parse(NodeFS.readFileSync(NodePath.join(directory, file), "utf8")) as {
                  readonly processes: ReadonlyArray<{ readonly pid: number }>;
                }
              ).processes,
          )
          .map((entry) => entry.pid);

      const context = yield* Layer.build(ProviderProcesses.layer);
      const register = Context.get(context, ProviderProcesses.ProviderProcesses).register;
      assert(register !== undefined);

      const hosted = yield* spawner.spawn(
        ChildProcess.make(process.execPath, ["-e", "process.stdin.resume()"], {
          stdin: { stream: "pipe", endOnDone: false },
        }),
      );
      const launcherPid = yield* (yield* ProcessLauncher.ProcessLauncher).currentPid;
      expect(
        AcpSessionRuntime.makePosixProcessTreeController("linux").identity(hosted.pid)?.ppid,
      ).toBe(launcherPid);

      const forget = register(hosted.pid);
      expect(recordedPids()).toContain(hosted.pid);
      forget();
      expect(recordedPids()).not.toContain(hosted.pid);
      expect(() => register(process.pid)).toThrow("Cannot identify spawned provider");
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-register-launcher-" }).pipe(
          Layer.provideMerge(ProcessLauncher.layerServer),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );
});

// A fake process table stands in for macOS, so these run on every host and signal nothing real.
const LSTART = "Wed Dec 16 12:00:00 2026";
const LATER = "Wed Dec 16 12:00:01 2026";
const START = `darwin:${Date.UTC(2026, 11, 16, 12, 0, 0) / 1000}`;
type Row = { readonly ppid?: number; readonly stat?: string; readonly lstart?: string };

const fakeDarwin = (rows: ReadonlyArray<readonly [number, Row]>) => {
  const table = new Map<number, Row>([[process.pid, {}], ...rows]);
  const killed: Array<number> = [];
  const calls: Array<{ file: string; args: ReadonlyArray<string>; options: unknown }> = [];
  const failing = new Set<number>();
  const system: typeof ProviderProcesses.DarwinSystem.Service = {
    execFileSync: (file, args, options) => {
      calls.push({ file, args, options });
      const pid = Number(args.at(-1));
      const row = table.get(pid);
      // ps exits 1 for its own errors too, not only for an unknown pid.
      if (row === undefined || failing.has(pid)) {
        throw Object.assign(new Error("ps failed"), { status: 1 });
      }
      return `${pid} ${row.ppid ?? 1} ${pid} ${row.stat ?? "S"}  ${row.lstart ?? LSTART}    \n`;
    },
    kill: (pid, signal) => {
      if (!table.has(pid)) throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
      if (signal === 0) return;
      killed.push(pid);
      table.delete(pid);
    },
  };
  return { killed, calls, failing, system };
};

const writeRecords = (
  records: ReadonlyArray<{
    readonly owner: readonly [number, string];
    readonly processes: ReadonlyArray<readonly [number, string]>;
  }>,
) =>
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const directory = NodePath.join(stateDir, "provider-processes");
    NodeFS.mkdirSync(directory, { recursive: true });
    return records.map(({ owner, processes }) => {
      const instanceId = NodeCrypto.randomUUID();
      const path = NodePath.join(directory, `${instanceId}.json`);
      NodeFS.writeFileSync(
        path,
        JSON.stringify({
          version: 1,
          instanceId,
          hostname: NodeOS.hostname(),
          stateDir,
          owner: { pid: owner[0], startTime: owner[1] },
          processes: processes.map(([pid, startTime]) => ({ pid, startTime, pgid: pid })),
        }),
      );
      return path;
    });
  });

const darwinTest = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.scoped,
    Effect.provideService(HostProcess.Platform, "darwin"),
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-darwin-ownership-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );

describe("ProviderProcesses on darwin", () => {
  it.live("records a provider with the start time ps reports", () =>
    darwinTest(
      Effect.gen(function* () {
        const ps = fakeDarwin([
          [4001, { ppid: process.pid }],
          [4002, { ppid: process.pid }],
        ]);
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const context = yield* Layer.build(ProviderProcesses.layer).pipe(
          Effect.provideService(ProviderProcesses.DarwinSystem, ps.system),
        );
        const register = Context.get(context, ProviderProcesses.ProviderProcesses).register;
        assert(register !== undefined);
        // A live provider ps cannot answer for still launches, untracked.
        ps.failing.add(4002);
        register(4002)();
        register(4001);
        const directory = NodePath.join(stateDir, "provider-processes");
        const processes = NodeFS.readdirSync(directory).flatMap(
          (file) =>
            JSON.parse(NodeFS.readFileSync(NodePath.join(directory, file), "utf8")).processes,
        );
        expect(processes).toEqual([{ pid: 4001, startTime: START, pgid: 4001 }]);
        expect(ps.calls.at(-1)).toMatchObject({
          file: "/bin/ps",
          args: ["-o", "pid=,ppid=,pgid=,stat=,lstart=", "-p", "4001"],
          options: { env: { LC_ALL: "C", TZ: "UTC0" } },
        });
      }),
    ),
  );

  it.live("kills only live recorded processes whose start time still matches", () =>
    darwinTest(
      Effect.gen(function* () {
        const ps = fakeDarwin([
          [4001, {}],
          [4002, { lstart: LATER }],
          [4003, { stat: "Z" }],
          [4004, {}],
          [4005, { lstart: LATER }],
          [4006, {}],
          [4007, {}],
        ]);
        const paths = yield* writeRecords([
          { owner: [3000, START], processes: [[4001, START]] },
          { owner: [3000, START], processes: [[4002, START]] },
          { owner: [3000, START], processes: [[4003, START]] },
          { owner: [4004, START], processes: [[4006, START]] },
          // The owner's pid now belongs to another process, so its provider is orphaned.
          { owner: [4005, START], processes: [[4007, START]] },
        ]);
        const context = yield* Layer.build(ProviderProcesses.layer).pipe(
          Effect.provideService(ProviderProcesses.DarwinSystem, ps.system),
        );
        expect(Context.get(context, ProviderProcesses.ProviderProcesses).hasOtherLiveOwner).toBe(
          true,
        );
        expect(ps.killed.toSorted()).toEqual([4001, 4007]);
        expect(paths.map((path) => NodeFS.existsSync(path))).toEqual([
          false,
          false,
          false,
          true,
          false,
        ]);
      }),
    ),
  );

  it.live("keeps the record and signals nothing when ps cannot tell", () =>
    darwinTest(
      Effect.gen(function* () {
        const ps = fakeDarwin([
          [4001, {}],
          [4004, {}],
        ]);
        ps.failing.add(4004);
        const paths = yield* writeRecords([{ owner: [4004, START], processes: [[4001, START]] }]);
        yield* Layer.build(ProviderProcesses.layer).pipe(
          Effect.provideService(ProviderProcesses.DarwinSystem, ps.system),
        );
        expect(ps.killed).toEqual([]);
        expect(NodeFS.existsSync(paths[0]!)).toBe(true);
      }),
    ),
  );

  it.live("starts without tracking when ps cannot identify this server", () =>
    darwinTest(
      Effect.gen(function* () {
        const ps = fakeDarwin([[4001, {}]]);
        ps.failing.add(process.pid);
        const paths = yield* writeRecords([{ owner: [3000, START], processes: [[4001, START]] }]);
        const context = yield* Layer.build(ProviderProcesses.layer).pipe(
          Effect.provideService(ProviderProcesses.DarwinSystem, ps.system),
        );
        expect(Context.get(context, ProviderProcesses.ProviderProcesses).register).toBeUndefined();
        expect(ps.killed).toEqual([]);
        expect(NodeFS.existsSync(paths[0]!)).toBe(true);
      }),
    ),
  );
});
