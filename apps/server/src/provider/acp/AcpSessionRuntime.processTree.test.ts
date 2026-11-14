import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as AcpSessionRuntime from "@t2code/provider-acp/server/AcpSessionRuntime";
import { AgentScope } from "@t2code/shared/AgentScope";
import * as HostProcess from "@t2code/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";

describe("AcpSessionRuntime process scope", () => {
  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "reports an agent's SIGKILL to its scope, but not the one that closes the session",
    () =>
      Effect.gen(function* () {
        const open = Effect.fnUntraced(function* (script: string) {
          const stopped = yield* Deferred.make<boolean | undefined>();
          const scope = yield* Scope.make();
          yield* AcpSessionRuntime.make({
            cwd: process.cwd(),
            clientInfo: { name: "t3-test", version: "0.0.0" },
            spawn: { command: "/bin/sh", args: ["-c", script], shell: false },
          }).pipe(
            Effect.provideService(Scope.Scope, scope),
            Effect.provideService(
              SecureRandom.SecureRandom,
              SecureRandom.make((size) => new Uint8Array(size).fill(8)),
            ),
            Effect.provideService(AgentScope, {
              ...AgentScope.defaultValue(),
              wrap: ({ command, args }) =>
                Effect.succeed({ command, args, unit: "t3code-acp.scope" }),
              stop: (_unit, options) =>
                Deferred.succeed(stopped, options?.sigkill).pipe(Effect.asVoid),
            }),
          );
          return { stopped: Deferred.await(stopped), close: Scope.close(scope, Exit.void) };
        });

        const killed = yield* open("kill -KILL $$");
        expect(yield* killed.stopped).toBe(true);
        yield* killed.close;

        const closed = yield* open("exec sleep 60");
        yield* closed.close;
        expect(yield* closed.stopped).toBe(false);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("admits a live child after a free PID was previously reserved by a dead entry", () => {
    const staleChild: AcpSessionRuntime.AcpOwnedPosixProcess = {
      ...identity(200, 100, 200, 200, "stale-child"),
      parentExecutable: `/proc/100/exe`,
      parentStartTime: "100",
    };
    const liveChild = identity(200, 100, 200, 200, "live-child");
    const root = identity(100, process.pid, 100, 100);
    const ownedRoot: AcpSessionRuntime.AcpOwnedPosixProcess = {
      ...root,
      parentExecutable: `/proc/${process.pid}/exe`,
      parentStartTime: "server",
    };
    const ledger = new Map<string, AcpSessionRuntime.AcpOwnedPosixProcess>([
      [`100:${root.startTime}`, ownedRoot],
      [`200:${staleChild.startTime}`, staleChild],
    ]);
    const controller = makeController({
      processes: [server(), root],
    }).controller;

    AcpSessionRuntime.capturePosixOwnershipLedger({
      controller,
      ledger,
      rootPid: 100,
      table: [root],
    });
    expect([...ledger.values()].some((entry) => entry.pid === 200)).toBe(false);

    AcpSessionRuntime.capturePosixOwnershipLedger({
      controller: makeController({ processes: [server(), root, liveChild] }).controller,
      ledger,
      rootPid: 100,
      table: [root, liveChild],
    });

    const admitted = [...ledger.values()].find((entry) => entry.pid === 200);
    expect(admitted?.startTime).toBe("live-child");
  });

  it.live("signals children forked under a still-live parent during the same pass", () =>
    Effect.gen(function* () {
      let forked = false;
      const fixture = makeController({
        processes: [
          server(),
          identity(100, process.pid, 100, 100),
          identity(110, 100, 110, 110),
          identity(111, 110, 111, 111),
        ],
        onProcess: (processes, pid) => {
          if (pid === 111 && !forked) {
            forked = true;
            processes.set(112, identity(112, 110, 112, 112));
          }
          processes.delete(pid);
        },
      });

      yield* AcpSessionRuntime.terminatePosixOwnedProcessTree({
        controller: fixture.controller,
        grace: 0,
        rootPid: 100,
      });

      expect(forked).toBe(true);
      expect(fixture.processes.has(112)).toBe(false);
      expect(fixture.signals.some((entry) => entry.startsWith("process:112:"))).toBe(true);
    }),
  );

  it.live("detects an owned child first observed in the final survivor snapshot", () =>
    Effect.gen(function* () {
      const lateChild = identity(111, 110, 111, 111);
      const fixture = makeController({
        processes: [server(), identity(100, process.pid, 100, 100), identity(110, 100, 110, 110)],
        onProcess: (processes, pid) => {
          if (pid !== 110) processes.delete(pid);
        },
      });
      let snapshotCalls = 0;
      const controller: AcpSessionRuntime.AcpPosixProcessTreeController = {
        ...fixture.controller,
        snapshot: () => {
          snapshotCalls += 1;
          if (snapshotCalls === 6) fixture.processes.set(lateChild.pid, lateChild);
          return fixture.controller.snapshot();
        },
      };

      const error = yield* Effect.flip(
        AcpSessionRuntime.terminatePosixOwnedProcessTree({
          controller,
          discoveryPasses: 2,
          grace: 0,
          rootPid: 100,
        }),
      );

      expect(snapshotCalls).toBe(6);
      expect(error.detail).toContain("110, 111");
    }),
  );

  it.live("retains the ledger across root exit and an explicit failure for finalizer retry", () =>
    Effect.gen(function* () {
      let ignoreSignals = true;
      const ledger = new Map<string, AcpSessionRuntime.AcpOwnedPosixProcess>();
      const frontier = new Map<number, AcpSessionRuntime.AcpOwnedPosixProcess>();
      const childQueues = new Map<number, Array<number>>();
      const root: AcpSessionRuntime.AcpPosixOwnershipRoot = { value: undefined };
      const fixture = makeController({
        processes: [
          server(),
          identity(100, process.pid, 100, 100),
          identity(110, 100, 110, 110),
          identity(111, 110, 110, 110),
        ],
        onProcess: (processes, pid) => {
          if (ignoreSignals && pid === 100) processes.delete(100);
          if (!ignoreSignals) processes.delete(pid);
        },
      });
      AcpSessionRuntime.observePosixOwnershipLedger({
        childQueues,
        controller: fixture.controller,
        frontier,
        ledger,
        root,
        rootPid: 100,
      });

      const explicit = yield* Effect.exit(
        AcpSessionRuntime.terminatePosixOwnedProcessTree({
          controller: fixture.controller,
          grace: 0,
          ledger,
          rootPid: 100,
        }),
      );
      expect(Exit.isFailure(explicit)).toBe(true);
      expect(fixture.processes.has(100)).toBe(false);
      expect(fixture.processes.has(111)).toBe(true);

      fixture.processes.set(112, identity(112, 110, 112, 112));
      AcpSessionRuntime.observePosixOwnershipLedger({
        childQueues,
        controller: fixture.controller,
        frontier,
        ledger,
        root,
        rootPid: 100,
      });
      ignoreSignals = false;
      yield* AcpSessionRuntime.terminatePosixOwnedProcessTree({
        controller: fixture.controller,
        grace: 0,
        ledger,
        rootPid: 100,
      });
      expect(fixture.processes.has(110)).toBe(false);
      expect(fixture.processes.has(111)).toBe(false);
      expect(fixture.processes.has(112)).toBe(false);
    }),
  );

  it.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "snapshots /proc when a process exits while its entry is being typed",
    () => {
      const fs = NodeModule.createRequire(import.meta.url)("node:fs") as typeof NodeFS;
      const realReaddirSync = fs.readdirSync;
      // Node lstat()s a dirent of unknown type; a process that exits meanwhile makes it throw.
      fs.readdirSync = ((path: NodeFS.PathLike, options?: unknown) => {
        if (path === "/proc" && typeof options === "object" && options !== null) {
          throw Object.assign(new Error("ENOENT: no such file or directory, lstat '/proc/4563'"), {
            code: "ENOENT",
            syscall: "lstat",
            path: "/proc/4563",
          });
        }
        return Reflect.apply(realReaddirSync, fs, [path, options]);
      }) as typeof NodeFS.readdirSync;
      NodeModule.syncBuiltinESMExports();
      try {
        const snapshot = AcpSessionRuntime.makePosixProcessTreeController("linux").snapshot();
        expect(snapshot.some((entry) => entry.pid === process.pid)).toBe(true);
      } finally {
        fs.readdirSync = realReaddirSync;
        NodeModule.syncBuiltinESMExports();
      }
    },
  );

  it("fails closed where a stable POSIX identity provider is unavailable", () => {
    try {
      AcpSessionRuntime.makePosixProcessTreeController("darwin");
      throw new Error("Expected Darwin process ownership to fail closed");
    } catch (error) {
      expect(error).toMatchObject({
        detail: "Detached ACP descendant ownership is unsupported on darwin",
      });
    }
  });
});
