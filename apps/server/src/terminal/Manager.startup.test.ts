// @effect-diagnostics-next-line nodeBuiltinImport:off -- this test substitutes real stalled children for selected probes.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { DEFAULT_TERMINAL_ID, type TerminalSessionSnapshot } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { PtySpawnError, type PtyExitEvent, type PtyProcess } from "@t3tools/shared/PtyAdapter";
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

function fakePtyProcess(): PtyProcess {
  const exitListeners = new Set<(event: PtyExitEvent) => void>();
  return {
    pid: 42,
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

it.layer(services, { excludeTestServices: true })("terminal startup retention", (it) => {
  it.effect.each(["reopen", "replace"] as const)(
    "keeps a terminal available when eviction overlaps shell %s",
    (launch) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-terminal-reopen-" });
        const writing = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const processes: PtyProcess[] = [];
        let pauseNextWrite = false;
        const manager = yield* makeWithOptions({
          logsDir: path.join(cwd, "logs"),
          shellResolver: () => "local-shell",
          maxRetainedInactiveSessions: 1,
          ptyAdapter: {
            spawn: ({ shell, cwd: spawnCwd }) =>
              spawnCwd !== cwd
                ? Effect.fail(
                    new PtySpawnError({
                      adapter: "fake",
                      shell,
                      cause: new Error("forkpty(3) failed."),
                    }),
                  )
                : Effect.sync(() => {
                    const process = fakePtyProcess();
                    processes.push(process);
                    return process;
                  }),
          },
        }).pipe(
          Effect.provideService(SpawnExecutableResolution, (command) => command),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            writeFileString: (file, data, options) =>
              Effect.gen(function* () {
                if (pauseNextWrite) {
                  pauseNextWrite = false;
                  yield* Deferred.succeed(writing, undefined);
                  yield* Deferred.await(release);
                }
                yield* fs.writeFileString(file, data, options);
              }),
          }),
        );
        const input = { threadId: "first", terminalId: DEFAULT_TERMINAL_ID, cwd };
        const otherWorkspace = path.join(cwd, "second-workspace");
        yield* fs.makeDirectory(otherWorkspace);
        yield* manager.open(input);
        if (launch === "reopen") {
          const exited = yield* Deferred.make<void>();
          const stop = yield* manager.subscribe((event) =>
            event.type === "exited" ? Deferred.succeed(exited, undefined) : Effect.void,
          );
          yield* Effect.addFinalizer(() => Effect.sync(stop));
          processes[0]?.kill("SIGTERM");
          yield* Deferred.await(exited);
        }

        pauseNextWrite = true;
        const reopening = yield* manager
          .open(launch === "replace" ? { ...input, env: { TERMINAL_TEST: "changed" } } : input)
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Effect.gen(function* () {
          yield* Deferred.await(writing);
          const second = yield* manager.open({ ...input, threadId: "second", cwd: otherWorkspace });
          expect(second.status).toBe("error");
        }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
        expect((yield* Fiber.join(reopening)).status).toBe("running");

        const snapshots: TerminalSessionSnapshot[] = [];
        const stop = yield* manager.attachStream({ ...input, resume: true }, (event) =>
          Effect.sync(() => {
            if (event.type === "snapshot") snapshots.push(event.snapshot);
          }),
        );
        stop();
        expect(snapshots).toEqual([expect.objectContaining({ status: "running" })]);
      }).pipe(Effect.provide(TestClock.layer())),
  );
});

it.layer(services, { excludeTestServices: true })("terminal startup cancellation", (it) => {
  it.effect("closes only the shell a cancelled open started, not a queued reopen's", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-terminal-cancel-" });
      const spawning = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
      const killed: boolean[] = [];
      const manager = yield* makeWithOptions({
        logsDir: path.join(cwd, "logs"),
        shellResolver: () => "local-shell",
        ptyAdapter: {
          spawn: () =>
            Effect.gen(function* () {
              const index = killed.push(false) - 1;
              if (index === 0) {
                yield* Deferred.succeed(spawning, undefined);
                yield* Deferred.await(release);
              }
              const process = fakePtyProcess();
              return {
                ...process,
                kill: (signal) => {
                  killed[index] = true;
                  process.kill(signal);
                },
              } satisfies PtyProcess;
            }),
        },
      }).pipe(Effect.provideService(SpawnExecutableResolution, (command) => command));
      const input = { threadId: "first", terminalId: "setup-setup", cwd };

      const cancelled = yield* manager
        .open(input, { closeOnInterrupt: true })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(spawning);
      const reopening = yield* manager
        .open({ ...input, env: { TERMINAL_TEST: "changed" } })
        .pipe(Effect.forkChild({ startImmediately: true }));
      const interrupting = yield* Fiber.interrupt(cancelled).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(interrupting);

      expect((yield* Fiber.join(reopening)).status).toBe("running");
      expect(killed).toEqual([true, false]);
      expect(
        (yield* manager.listMetadata).map(({ terminalId, status }) => ({ terminalId, status })),
      ).toEqual([{ terminalId: "setup-setup", status: "running" }]);
    }).pipe(Effect.provide(TestClock.layer())),
  );
});
