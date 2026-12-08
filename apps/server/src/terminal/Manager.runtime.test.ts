import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  DEFAULT_TERMINAL_ID,
  type TerminalEvent,
  type TerminalSessionSnapshot,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { type PtyExitEvent, type PtyProcess } from "@t3tools/shared/PtyAdapter";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import { expect, vi } from "vite-plus/test";
import * as ProcessRunner from "../processRunner.ts";
import { HOST_RUNTIME_KEY } from "../projectRuntimes/runtimeExec.ts";
import {
  RuntimeTerminalError,
  type RuntimeTerminal,
  type RuntimeTerminalHandle,
} from "../projectRuntimes/terminal/RuntimeTerminal.ts";
import { makeWithOptions } from "./Manager.ts";

const node = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const services = Layer.mergeAll(node, ProcessRunner.layer.pipe(Layer.provide(node)));

vi.mock("node:child_process", { spy: true });

class FakePty implements PtyProcess {
  readonly kills: Array<string | undefined> = [];
  readonly killed = Deferred.makeUnsafe<void>();
  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly exitListeners = new Set<(event: PtyExitEvent) => void>();
  readonly pid: number;
  constructor(pid: number) {
    this.pid = pid;
  }
  write() {}
  resize() {}
  kill(signal?: string) {
    this.kills.push(signal);
    Deferred.doneUnsafe(this.killed, Effect.void);
    this.emitExit({ exitCode: 0, signal: null });
  }
  onData(listener: (data: string) => void) {
    this.dataListeners.add(listener);
    return () => this.dataListeners.delete(listener);
  }
  emitData(data: string) {
    for (const listener of this.dataListeners) listener(data);
  }
  onExit(listener: (event: PtyExitEvent) => void) {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }
  emitExit(event: PtyExitEvent) {
    for (const listener of this.exitListeners) listener(event);
  }
}

const RUNTIME_PID = 100;
const HOST_PID = 200;
const RUNTIME_KEY = "devcontainer\0/work/app";

type Launch = (threadId: string) => Effect.Effect<
  Option.Option<{
    readonly process: PtyProcess;
    readonly runtimeKey: string;
    readonly shell: string;
    readonly shellLabel: string;
    readonly handle: RuntimeTerminalHandle;
  }>,
  RuntimeTerminalError
>;

const runtimeSpawn = (
  process: PtyProcess,
  handle: Partial<RuntimeTerminalHandle> = {},
): ReturnType<Launch> =>
  Effect.succeedSome({
    process,
    runtimeKey: RUNTIME_KEY,
    shell: "fake-exec",
    shellLabel: "Devcontainer: fake-exec",
    handle: {
      shell: Effect.succeed("/usr/bin/fish"),
      failureMessage: () => null,
      ...handle,
    },
  });

const openInput = (overrides: { threadId?: string; terminalId?: string; cwd: string }) => ({
  threadId: "runtime-thread",
  terminalId: DEFAULT_TERMINAL_ID,
  cols: 100,
  rows: 24,
  ...overrides,
});

const createManager = (launch: Launch, runtimeKey: () => string = () => HOST_RUNTIME_KEY) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-terminal-runtime-" });
    const hostSpawns: PtyProcess[] = [];
    const probes: string[] = [];
    const manager = yield* makeWithOptions({
      logsDir: path.join(cwd, "logs"),
      env: { PATH: "/usr/bin" },
      shellResolver: () => "host-shell",
      subprocessPollIntervalMs: 1_000,
      processKillGraceMs: 0,
      subprocessInspector: (pid) =>
        Effect.succeed(
          pid === RUNTIME_PID
            ? { hasRunningSubprocess: true, childCommand: "dev", processIds: [pid + 1] }
            : pid === HOST_PID
              ? { hasRunningSubprocess: false, childCommand: null, processIds: [] }
              : { hasRunningSubprocess: true, childCommand: "node", processIds: [pid + 1] },
        ),
      ptyAdapter: {
        spawn: () =>
          Effect.sync(() => {
            const process = new FakePty(HOST_PID + hostSpawns.length);
            hostSpawns.push(process);
            return process;
          }),
      },
      runtimeTerminal: {
        launch: (input) => launch(input.threadId),
        runtimeKey: () => Effect.sync(runtimeKey),
      } satisfies RuntimeTerminal["Service"],
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(SpawnExecutableResolution, (command) => {
        probes.push(command);
        return command;
      }),
    );
    const events: TerminalEvent[] = [];
    const exitSettled = yield* Deferred.make<void>();
    const unsubscribe = yield* manager.subscribe((event) =>
      Effect.sync(() => {
        events.push(event);
        if (event.type === "exited" || event.type === "error") {
          Deferred.doneUnsafe(exitSettled, Effect.void);
        }
      }),
    );
    yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
    return { manager, cwd, events, exitSettled, hostSpawns, probes };
  });

it.layer(services, { excludeTestServices: true })("terminal manager in a runtime", (it) => {
  it.effect("skips host shell probing and spawning", () =>
    Effect.gen(function* () {
      const pty = new FakePty(RUNTIME_PID);
      const { manager, cwd, hostSpawns, probes } = yield* createManager(() => runtimeSpawn(pty));
      const snapshot = yield* manager.open(openInput({ cwd }));
      expect(snapshot.status).toBe("running");
      expect(snapshot.pid).toBe(RUNTIME_PID);
      expect(probes).toEqual([]);
      expect(hostSpawns).toEqual([]);
    }),
  );

  it.effect("shows a runtime failure as an error, and a host exit 125 as an exit", () =>
    Effect.gen(function* () {
      const runtimePty = new FakePty(RUNTIME_PID);
      const { manager, cwd, events, exitSettled, hostSpawns } = yield* createManager((threadId) =>
        threadId === "runtime-thread"
          ? runtimeSpawn(runtimePty, {
              failureMessage: (code) =>
                code === 125 ? "Devcontainer isn't available: nope" : null,
            })
          : Effect.succeedNone,
      );
      yield* manager.open(openInput({ cwd }));
      runtimePty.emitExit({ exitCode: 125, signal: null });
      yield* Deferred.await(exitSettled);

      expect(events.filter((event) => event.type === "exited")).toEqual([]);
      expect(events.find((event) => event.type === "error")).toMatchObject({
        message: "Devcontainer isn't available: nope",
      });

      const hostSettled = yield* Deferred.make<void>();
      const hostEvents: TerminalEvent[] = [];
      const stop = yield* manager.subscribe((event) =>
        Effect.sync(() => {
          if (event.threadId !== "host-thread") return;
          hostEvents.push(event);
          if (event.type === "exited") Deferred.doneUnsafe(hostSettled, Effect.void);
        }),
      );
      yield* manager.open(openInput({ threadId: "host-thread", cwd }));
      (hostSpawns[0] as FakePty).emitExit({ exitCode: 125, signal: null });
      yield* Deferred.await(hostSettled);
      stop();
      expect(hostEvents.find((event) => event.type === "exited")).toMatchObject({ exitCode: 125 });
      expect(hostEvents.some((event) => event.type === "error")).toBe(false);
    }),
  );

  it.effect("records the error on the snapshot of a failed runtime terminal", () =>
    Effect.gen(function* () {
      const runtimePty = new FakePty(RUNTIME_PID);
      const { manager, cwd, exitSettled } = yield* createManager(() =>
        runtimeSpawn(runtimePty, { failureMessage: () => "Devcontainer isn't available: nope" }),
      );
      yield* manager.open(openInput({ cwd }));
      runtimePty.emitExit({ exitCode: 125, signal: null });
      yield* Deferred.await(exitSettled);
      const snapshots: TerminalSessionSnapshot[] = [];
      const stop = yield* manager.attachStream(openInput({ cwd }), (event) =>
        Effect.sync(() => {
          if (event.type === "snapshot") snapshots.push(event.snapshot);
        }),
      );
      stop();
      expect(snapshots[0]).toMatchObject({
        status: "error",
        error: "Devcontainer isn't available: nope",
      });
    }),
  );

  it.effect("never reports a runtime terminal as busy and never closes it when idle", () =>
    Effect.gen(function* () {
      const runtimePty = new FakePty(RUNTIME_PID);
      let launches = 0;
      const { manager, cwd, events, hostSpawns } = yield* createManager(() =>
        launches++ === 0 ? runtimeSpawn(runtimePty) : Effect.succeedNone,
      );
      yield* manager.open(openInput({ cwd }));
      yield* manager.open(openInput({ cwd, terminalId: "host-side" }));
      yield* TestClock.adjust("10 seconds");

      expect(
        events.filter(
          (event) => event.type === "activity" && event.terminalId === DEFAULT_TERMINAL_ID,
        ),
      ).toEqual([]);
      expect(yield* manager.hasActiveSubprocess({ threadId: "runtime-thread" })).toBe(false);

      yield* manager.closeIdle({ threadId: "runtime-thread" });
      expect(runtimePty.kills).toEqual([]);
      expect((hostSpawns[0] as FakePty).kills.length).toBeGreaterThan(0);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("returns the inner shell from getShell", () =>
    Effect.gen(function* () {
      const pty = new FakePty(RUNTIME_PID);
      const { manager, cwd } = yield* createManager(() => runtimeSpawn(pty));
      yield* manager.open(openInput({ cwd }));
      expect(
        yield* manager.getShell({ threadId: "runtime-thread", terminalId: DEFAULT_TERMINAL_ID }),
      ).toBe("/usr/bin/fish");
    }),
  );

  it.effect("reports a failed launch as an error snapshot and event", () =>
    Effect.gen(function* () {
      const { manager, cwd, events, hostSpawns } = yield* createManager(() =>
        Effect.fail(new RuntimeTerminalError({ message: "Devcontainer failed to start." })),
      );
      const snapshot = yield* manager.open(openInput({ cwd }));
      expect(snapshot).toMatchObject({
        status: "error",
        error: "Devcontainer failed to start.",
      });
      expect(events.find((event) => event.type === "error")).toMatchObject({
        message: "Devcontainer failed to start.",
      });
      expect(hostSpawns).toEqual([]);
    }),
  );

  const lifecycle = (events: ReadonlyArray<TerminalEvent>, terminalId = DEFAULT_TERMINAL_ID) =>
    events
      .filter((event) => event.terminalId === terminalId)
      .map((event) => event.type)
      .filter((type) => ["started", "output", "exited", "error", "restarted"].includes(type));

  const movedFolder = (cwd: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const moved = path.join(cwd, "moved");
      yield* fs.makeDirectory(moved);
      return moved;
    });

  it.effect("restarts a host terminal in the runtime after its thread moves into one", () =>
    Effect.gen(function* () {
      const runtimePty = new FakePty(RUNTIME_PID);
      let key = HOST_RUNTIME_KEY;
      const { manager, cwd, events, hostSpawns } = yield* createManager(
        () => (key === HOST_RUNTIME_KEY ? Effect.succeedNone : runtimeSpawn(runtimePty)),
        () => key,
      );
      yield* manager.open(openInput({ cwd }));
      const moved = yield* movedFolder(cwd);
      key = RUNTIME_KEY;
      yield* manager.restartForWorkspaceMove({
        threadId: "runtime-thread",
        cwd: moved,
        worktreePath: moved,
      });

      yield* Deferred.await((hostSpawns[0] as FakePty).killed);
      expect(lifecycle(events)).toEqual(["started", "exited", "restarted"]);
      expect(events.find((event) => event.type === "restarted")).toMatchObject({
        snapshot: { status: "running", pid: RUNTIME_PID, cwd: moved, worktreePath: moved },
      });
    }),
  );

  it.effect("leaves a terminal running when a move keeps its runtime", () =>
    Effect.gen(function* () {
      const runtimePty = new FakePty(RUNTIME_PID);
      const { manager, cwd, events } = yield* createManager(
        () => runtimeSpawn(runtimePty),
        () => RUNTIME_KEY,
      );
      yield* manager.open(openInput({ cwd }));
      yield* manager.restartForWorkspaceMove({
        threadId: "runtime-thread",
        cwd: yield* movedFolder(cwd),
        worktreePath: null,
      });

      expect(runtimePty.kills).toEqual([]);
      expect(lifecycle(events)).toEqual(["started"]);
    }),
  );

  it.effect("delivers a running script's output and exit before restarting it", () =>
    Effect.gen(function* () {
      const runtimePty = new FakePty(RUNTIME_PID);
      let key = HOST_RUNTIME_KEY;
      const { manager, cwd, events, hostSpawns } = yield* createManager(
        () => (key === HOST_RUNTIME_KEY ? Effect.succeedNone : runtimeSpawn(runtimePty)),
        () => key,
      );
      const terminalId = "setup-dev";
      const completion = yield* Deferred.make<TerminalEvent>();
      const stop = yield* manager.subscribe((event) =>
        event.terminalId === terminalId && (event.type === "exited" || event.type === "error")
          ? Deferred.succeed(completion, event).pipe(Effect.asVoid)
          : Effect.void,
      );
      yield* manager.open(openInput({ cwd, terminalId }));
      const script = hostSpawns[0] as FakePty;
      script.emitData("building\r\n");
      script.emitData("step 2\r\n");
      key = RUNTIME_KEY;
      yield* manager.restartForWorkspaceMove({
        threadId: "runtime-thread",
        cwd: yield* movedFolder(cwd),
        worktreePath: null,
      });
      stop();

      expect(lifecycle(events, terminalId)).toEqual([
        "started",
        "output",
        "output",
        "exited",
        "restarted",
      ]);
      expect(yield* Deferred.await(completion)).toMatchObject({ type: "exited" });
      expect(
        events
          .filter((event) => event.terminalId === terminalId && event.type === "output")
          .map((event) => (event.type === "output" ? event.data : ""))
          .join(""),
      ).toBe("building\r\nstep 2\r\n");
    }),
  );

  it.effect("restarts a reopened terminal whose runtime changed", () =>
    Effect.gen(function* () {
      const runtimePty = new FakePty(RUNTIME_PID);
      let key = HOST_RUNTIME_KEY;
      const { manager, cwd } = yield* createManager(
        () => (key === HOST_RUNTIME_KEY ? Effect.succeedNone : runtimeSpawn(runtimePty)),
        () => key,
      );
      expect((yield* manager.open(openInput({ cwd }))).pid).toBe(HOST_PID);
      expect((yield* manager.open(openInput({ cwd }))).pid).toBe(HOST_PID);
      key = RUNTIME_KEY;
      expect((yield* manager.open(openInput({ cwd }))).pid).toBe(RUNTIME_PID);
    }),
  );
});
