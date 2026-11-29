// @effect-diagnostics-next-line nodeBuiltinImport:off -- this test substitutes real stalled children for selected probes.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { DEFAULT_TERMINAL_ID, type TerminalSessionSnapshot } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { PtyExitEvent, PtyProcess } from "@t3tools/shared/PtyAdapter";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import { expect, vi } from "vite-plus/test";
import * as ProcessRunner from "../processRunner.ts";
import { makeWithOptions } from "./Manager.ts";

const node = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const services = Layer.mergeAll(node, ProcessRunner.layer.pipe(Layer.provide(node)));

vi.mock("node:child_process", { spy: true });

function fakePtyProcess(pid = 42): PtyProcess {
  const exitListeners = new Set<(event: PtyExitEvent) => void>();
  return {
    pid,
    write: () => {},
    resize: () => {},
    kill: () => {
      for (const listener of exitListeners) listener({ exitCode: 0, signal: null });
    },
    onData: () => () => {},
    onExit: (listener) => {
      exitListeners.add(listener);
      return () => exitListeners.delete(listener);
    },
  };
}

it.layer(services, { excludeTestServices: true })("terminal startup deadlines", (it) => {
  it.effect.each(["initial spawn", "restart teardown"] as const)(
    "keeps a terminal registered under eviction pressure during %s",
    (phase) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-terminal-starting-" });
        const pressureCwd = path.join(cwd, "pressure");
        yield* fs.makeDirectory(pressureCwd);
        const waiting = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const wait = Deferred.succeed(waiting, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        );
        let pid = 42;
        const manager = yield* makeWithOptions({
          logsDir: path.join(cwd, "logs"),
          maxRetainedInactiveSessions: 1,
          shellResolver: () => "local-shell",
          ptyAdapter: {
            spawn: ({ cwd: spawnCwd }) =>
              (phase === "initial spawn" && spawnCwd === cwd ? wait : Effect.void).pipe(
                Effect.andThen(Effect.sync(() => fakePtyProcess(pid++))),
              ),
          },
          unregisterTerminal: ({ threadId }) =>
            phase === "restart teardown" && threadId === "first" ? wait : Effect.void,
        }).pipe(Effect.provideService(SpawnExecutableResolution, (command) => command));
        const input = { cwd, threadId: "first", terminalId: DEFAULT_TERMINAL_ID };
        if (phase === "restart teardown") yield* manager.open(input);
        const nextInput =
          phase === "restart teardown" ? { ...input, env: { RESTART: "1" } } : input;
        const opening = yield* manager
          .open(nextInput)
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(waiting);
        yield* manager.open({ ...input, cwd: pressureCwd, threadId: "pressure" }).pipe(
          // Closing adds a newer inactive session while startup or teardown is still pending.
          Effect.tap((pressure) =>
            TestClock.adjust("1 millis").pipe(Effect.andThen(manager.close(pressure))),
          ),
          Effect.ensuring(Deferred.succeed(release, undefined)),
        );
        const started = yield* Fiber.join(opening);
        const reopened = yield* manager.open(nextInput);
        expect(reopened).toMatchObject({ status: "running", pid: started.pid });
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "starts local fallbacks while concurrent shell probes time out",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-terminal-probes-" });
        const first = yield* Deferred.make<void>();
        const second = yield* Deferred.make<void>();
        const stalled: NodeChildProcess.ChildProcess[] = [];
        const configured = path.join(root, "configured");
        const preferred = path.join(root, "preferred");
        const fallback = path.join(root, "local-shell");
        yield* fs.writeFileString(fallback, "#!/bin/sh\nexit 0\n");
        yield* fs.chmod(fallback, 0o755);
        const real = yield* Effect.promise(() =>
          vi.importActual<typeof NodeChildProcess>("node:child_process"),
        );
        const probe = vi.mocked(NodeChildProcess.execFile);
        yield* Effect.addFinalizer(() => Effect.sync(() => probe.mockRestore()));
        probe.mockImplementation((file, args, options, callback) => {
          if (!args?.includes(configured) && !args?.includes(preferred)) {
            return real.execFile(file, args, options, callback);
          }
          const child = real.execFile(file, ["-c", "exec /bin/sleep 60"], options, callback);
          stalled.push(child);
          if (stalled.length === 2) Deferred.doneUnsafe(first, Effect.void);
          if (stalled.length === 4) Deferred.doneUnsafe(second, Effect.void);
          return child;
        });
        const manager = yield* makeWithOptions({
          logsDir: path.join(root, "logs"),
          env: { T3CODE_TERMINAL_SHELL: configured, SHELL: fallback },
          shellResolver: () => preferred,
          ptyAdapter: { spawn: () => Effect.sync(fakePtyProcess) },
        });
        const openings = yield* Effect.forEach(["first", "second"], (threadId) =>
          Effect.gen(function* () {
            const cwd = path.join(root, threadId);
            yield* fs.makeDirectory(cwd);
            return yield* manager
              .open({ cwd, threadId, terminalId: DEFAULT_TERMINAL_ID })
              .pipe(Effect.forkChild({ startImmediately: true }));
          }),
        );
        yield* Deferred.await(first);
        yield* TestClock.adjust("2 seconds");
        yield* Deferred.await(second);
        yield* TestClock.adjust("2 seconds");

        const sessions = yield* Effect.forEach(openings, Fiber.join);
        expect(sessions.map((session) => session.status)).toEqual(["running", "running"]);
        const shells = yield* Effect.forEach(sessions, (session) => manager.getShell(session));
        expect(shells).toEqual([fallback, fallback]);
        expect(stalled.every((child) => child.killed)).toBe(true);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each([
    { name: "reports a timeout when no shell resolves", stalled: "lookup", fallback: false },
    { name: "starts a fallback shell after a lookup stalls", stalled: "lookup", fallback: true },
    {
      name: "keeps the original PATH when the managed scan stalls",
      stalled: "scan",
      fallback: true,
    },
  ] as const)("$name", ({ stalled, fallback }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-terminal-startup-" });
      const cacheDir = path.join(cwd, "cache");
      const receiptsDir = path.join(cacheDir, "acp-registry", "package-installs");
      const waiting = yield* Deferred.make<void>();
      const spawned: Array<{ shell: string; path: string | undefined }> = [];
      let lookupRecovered = false;
      const manager = yield* makeWithOptions({
        logsDir: path.join(cwd, "logs"),
        env: { PATH: "/usr/bin" },
        shellResolver: () => "local-shell",
        ...(stalled === "scan"
          ? { managedBinaryCacheDir: cacheDir, managedBinaryToolsDir: path.join(cwd, "tools") }
          : {}),
        ptyAdapter: {
          spawn: (input) =>
            Effect.sync(() => {
              spawned.push({ shell: input.shell, path: input.env.PATH });
              return fakePtyProcess();
            }),
        },
      }).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(SpawnExecutableResolution, (command) => {
          if (stalled === "lookup" && command === "stalled-shell" && !lookupRecovered) {
            Deferred.doneUnsafe(waiting, Effect.void);
            return new Promise(() => {});
          }
          return command === "local-shell" && (fallback || lookupRecovered) ? command : undefined;
        }),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readDirectory: (directory, options) =>
            stalled === "scan" && directory === receiptsDir
              ? Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never))
              : fs.readDirectory(directory, options),
        }),
      );

      const input = {
        cwd,
        threadId: "thread",
        terminalId: DEFAULT_TERMINAL_ID,
        ...(stalled === "lookup" ? { env: { T3CODE_TERMINAL_SHELL: "stalled-shell" } } : {}),
      };
      const opening = yield* manager.open(input).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(waiting);
      const disconnect = yield* Fiber.interrupt(opening).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("16 seconds");
      yield* Fiber.join(disconnect);

      const snapshots: TerminalSessionSnapshot[] = [];
      const stop = yield* manager.attachStream(input, (event) =>
        Effect.sync(() => {
          if (event.type === "snapshot") snapshots.push(event.snapshot);
        }),
      );
      stop();

      if (fallback) {
        expect(snapshots).toEqual([expect.objectContaining({ status: "running" })]);
        expect(spawned).toEqual([{ shell: "local-shell", path: "/usr/bin" }]);
      } else {
        expect(snapshots).toEqual([
          expect.objectContaining({
            status: "error",
            error: "Terminal shell preparation timed out.",
          }),
        ]);
        expect(spawned).toEqual([]);
        lookupRecovered = true;
        expect((yield* manager.open(input)).status).toBe("running");
      }
    }).pipe(Effect.provide(TestClock.layer())),
  );
});
