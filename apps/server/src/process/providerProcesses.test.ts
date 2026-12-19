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
const ownedProcess = Effect.fnUntraced(function* (env?: NodeJS.ProcessEnv) {
  const ready = yield* Deferred.make<void>();
  const exited = yield* Deferred.make<void>();
  const child = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const child = NodeChildProcess.spawn(
        process.execPath,
        ["-e", 'process.stdin.resume(); process.send("ready");'],
        { stdio: ["pipe", "ignore", "ignore", "ipc"], ...(env === undefined ? {} : { env }) },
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
      const deadOwner = yield* ownedProcess();
      const liveOwner = yield* ownedProcess();
      const reusedOwner = yield* ownedProcess();
      const liveProvider = yield* ownedProcess();
      const reusedProvider = yield* ownedProcess();
      const orphan = yield* ownedProcess();
      const orphanOfReusedOwner = yield* ownedProcess();
      const unrecorded = yield* ownedProcess();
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

  it.live("keeps and reports a record whose process identity cannot be read", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const directory = NodePath.join(config.stateDir, "provider-processes");
      NodeFS.mkdirSync(directory, { recursive: true });
      const deadOwner = yield* ownedProcess();
      const hidden = yield* ownedProcess();
      const instanceId = NodeCrypto.randomUUID();
      const recordPath = NodePath.join(directory, `${instanceId}.json`);
      NodeFS.writeFileSync(
        recordPath,
        JSON.stringify({
          version: 1,
          instanceId,
          hostname: NodeOS.hostname(),
          stateDir: config.stateDir,
          owner: { pid: deadOwner.pid, startTime: deadOwner.startTime },
          processes: [{ pid: hidden.pid, startTime: hidden.startTime, pgid: 0 }],
        }),
      );
      yield* deadOwner.stop;
      // /proc/<pid>/stat of the live child fails with EACCES (as an I/O error would): unknown, not gone.
      const denied = (pid: number) => {
        if (pid === hidden.pid)
          throw Object.assign(new Error("permission denied"), { code: "EACCES" });
        return NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
      };
      const context = yield* Layer.build(ProviderProcesses.layerWithStatReader(denied));
      const { liveProcesses } = Context.get(context, ProviderProcesses.ProviderProcesses);
      assert(liveProcesses !== undefined);
      // Startup neither killed it nor cleared its record.
      expect(hidden.running()).toBe(true);
      expect(NodeFS.existsSync(recordPath)).toBe(true);
      // The barriers see it as unknown, which holds every thread.
      expect(liveProcesses().unreadable).toEqual([`${instanceId}.json#${hidden.pid}`]);
      yield* hidden.stop;
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-unknown-identity-" }).pipe(
          Layer.provideMerge(ProcessLauncher.layerServer),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

  it.live("keeps a record whose identity turns unreadable after the signal", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const directory = NodePath.join(config.stateDir, "provider-processes");
      NodeFS.mkdirSync(directory, { recursive: true });
      const deadOwner = yield* ownedProcess();
      const survivor = yield* ownedProcess();
      const instanceId = NodeCrypto.randomUUID();
      const recordPath = NodePath.join(directory, `${instanceId}.json`);
      NodeFS.writeFileSync(
        recordPath,
        JSON.stringify({
          version: 1,
          instanceId,
          hostname: NodeOS.hostname(),
          stateDir: config.stateDir,
          owner: { pid: deadOwner.pid, startTime: deadOwner.startTime },
          processes: [{ pid: survivor.pid, startTime: survivor.startTime, pgid: 0 }],
        }),
      );
      yield* deadOwner.stop;
      // The signal is stubbed: it is attempted but stops nothing, and from then on the survivor's
      // stat reads fail with EACCES. Only the test's own children are involved.
      const signalled: Array<number> = [];
      const flaky = (pid: number) => {
        if (pid === survivor.pid && signalled.includes(pid))
          throw Object.assign(new Error("permission denied"), { code: "EACCES" });
        return NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
      };
      yield* Layer.build(
        ProviderProcesses.layerWithStatReader(flaky, (pid) => void signalled.push(pid)),
      );
      expect(signalled).toEqual([survivor.pid]);
      expect(survivor.running()).toBe(true);
      expect(NodeFS.existsSync(recordPath)).toBe(true);
      yield* survivor.stop;
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-unreadable-after-signal-" }).pipe(
          Layer.provideMerge(ProcessLauncher.layerServer),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

  it.live("reads a malformed stat as unknown, not as another process", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const directory = NodePath.join(config.stateDir, "provider-processes");
      NodeFS.mkdirSync(directory, { recursive: true });
      const deadOwner = yield* ownedProcess();
      const child = yield* ownedProcess();
      const instanceId = NodeCrypto.randomUUID();
      NodeFS.writeFileSync(
        NodePath.join(directory, `${instanceId}.json`),
        JSON.stringify({
          version: 1,
          instanceId,
          hostname: NodeOS.hostname(),
          stateDir: config.stateDir,
          owner: { pid: deadOwner.pid, startTime: deadOwner.startTime },
          processes: [{ pid: child.pid, startTime: child.startTime, pgid: 0 }],
        }),
      );
      yield* deadOwner.stop;
      // Long enough to have a field 22, but its start time is not a number.
      const malformed = (pid: number) =>
        pid === child.pid
          ? `${pid} (node) S ${Array.from({ length: 18 }, () => "1").join(" ")} not-a-number 0 0`
          : NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
      const context = yield* Layer.build(ProviderProcesses.layerWithStatReader(malformed));
      const { liveProcesses } = Context.get(context, ProviderProcesses.ProviderProcesses);
      assert(liveProcesses !== undefined);
      expect(child.running()).toBe(true);
      expect(liveProcesses().unreadable).toEqual([`${instanceId}.json#${child.pid}`]);
      yield* child.stop;
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-malformed-stat-" }).pipe(
          Layer.provideMerge(ProcessLauncher.layerServer),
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
      const registry = Context.get(context, ProviderProcesses.ProviderProcesses);
      const { register, liveProcesses, kill } = registry;
      assert(register !== undefined && liveProcesses !== undefined && kill !== undefined);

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

      // A record names its session, and reports the process only while that process lives.
      const owner = { providerSessionId: "provider-session:recorded", threadId: "thread:recorded" };
      const forgetOwned = register(hosted.pid, owner);
      const ownedLive = () =>
        liveProcesses().processes.filter(
          (recorded) => recorded.providerSessionId === owner.providerSessionId,
        );
      expect(ownedLive().map((recorded) => [recorded.pid, recorded.threadId])).toEqual([
        [hosted.pid, owner.threadId],
      ]);
      kill(ownedLive()[0]!);
      yield* hosted.exitCode.pipe(Effect.ignore);
      expect(ownedLive()).toEqual([]);
      forgetOwned();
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
  it.live(
    "reports a legacy record's survivor by its environment, and an unreadable record as unknown",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const directory = NodePath.join(config.stateDir, "provider-processes");
        const context = yield* Layer.build(ProviderProcesses.layer);
        const { liveProcesses } = Context.get(context, ProviderProcesses.ProviderProcesses);
        assert(liveProcesses !== undefined);
        expect(liveProcesses()).toEqual({ processes: [], unreadable: [] });

        // Written after startup, as by a server that died and left a CLI startup could not kill;
        // the old schema names neither session nor thread.
        const survivor = yield* ownedProcess({ ...process.env, T3CODE_THREAD_ID: "thread:legacy" });
        const instanceId = NodeCrypto.randomUUID();
        NodeFS.writeFileSync(
          NodePath.join(directory, `${instanceId}.json`),
          JSON.stringify({
            version: 1,
            instanceId,
            hostname: NodeOS.hostname(),
            stateDir: config.stateDir,
            owner: { pid: survivor.pid, startTime: "gone-server:1" },
            processes: [{ pid: survivor.pid, startTime: survivor.startTime, pgid: 0 }],
          }),
        );
        expect(liveProcesses().processes).toEqual([
          {
            pid: survivor.pid,
            startTime: survivor.startTime,
            pgid: 0,
            threadId: "thread:legacy",
            fromPreviousServer: true,
          },
        ]);
        yield* survivor.stop;
        expect(liveProcesses().processes).toEqual([]);

        // An empty or missing thread variable is unknown, never a thread of its own.
        const { T3CODE_THREAD_ID: _ignored, ...withoutThread } = process.env;
        for (const env of [{ ...withoutThread, T3CODE_THREAD_ID: "" }, withoutThread]) {
          const unknown = yield* ownedProcess(env);
          const id = NodeCrypto.randomUUID();
          NodeFS.writeFileSync(
            NodePath.join(directory, `${id}.json`),
            JSON.stringify({
              version: 1,
              instanceId: id,
              hostname: NodeOS.hostname(),
              stateDir: config.stateDir,
              owner: { pid: unknown.pid, startTime: "gone-server:1" },
              processes: [{ pid: unknown.pid, startTime: unknown.startTime, pgid: 0 }],
            }),
          );
          const [found] = liveProcesses().processes;
          expect(found?.pid).toBe(unknown.pid);
          expect(found?.threadId).toBeUndefined();
          expect(found?.fromPreviousServer).toBe(true);
          yield* unknown.stop;
          expect(liveProcesses().processes).toEqual([]);
        }

        NodeFS.writeFileSync(NodePath.join(directory, "torn.json"), "{");
        expect(liveProcesses().unreadable).toEqual(["torn.json"]);
        expect(ProviderProcesses.readRecordFile(NodePath.join(directory, "torn.json"))._tag).toBe(
          "Unreadable",
        );
        // A record removed as it is read is gone, not unknown.
        expect(
          ProviderProcesses.readRecordFile(NodePath.join(directory, "removed.json"))._tag,
        ).toBe("Gone");
      }).pipe(
        Effect.scoped,
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-legacy-records-" }).pipe(
            Layer.provideMerge(ProcessLauncher.layerServer),
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      ),
  );
});
