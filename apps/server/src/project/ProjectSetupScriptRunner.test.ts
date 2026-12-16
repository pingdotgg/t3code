import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  WorkspaceRootId,
  ProjectId,
  TerminalNotRunningError,
  type TerminalEvent,
  type TerminalOpenInput,
  type TerminalSessionSnapshot,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ServerConfig from "../config.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../orchestration-v2/TurnItemPositionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as ProjectService from "./ProjectService.ts";
import * as ProjectSetupScriptRunner from "./ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "./T3ProjectFileLoader.ts";

const threadId = "thread-1";
const terminalId = "setup-setup";

class FakePtyProcess implements PtyAdapter.PtyProcess {
  readonly pid: number;
  private readonly writes: Queue.Queue<string>;
  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly exitListeners = new Set<(event: PtyAdapter.PtyExitEvent) => void>();
  killed = false;

  constructor(pid: number, writes: Queue.Queue<string>) {
    this.pid = pid;
    this.writes = writes;
  }

  write(data: string | Buffer): void {
    Queue.offerUnsafe(this.writes, typeof data === "string" ? data : data.toString("utf8"));
  }

  resize(): void {}

  kill(): void {
    if (this.killed) return;
    this.killed = true;
    this.emitExit({ exitCode: 0, signal: 0 });
  }

  onData(callback: (data: string) => void): () => void {
    this.dataListeners.add(callback);
    return () => {
      this.dataListeners.delete(callback);
    };
  }

  onExit(callback: (event: PtyAdapter.PtyExitEvent) => void): () => void {
    this.exitListeners.add(callback);
    return () => {
      this.exitListeners.delete(callback);
    };
  }

  emitData(data: string): void {
    for (const listener of this.dataListeners) {
      listener(data);
    }
  }

  emitExit(event: PtyAdapter.PtyExitEvent): void {
    for (const listener of this.exitListeners) {
      listener(event);
    }
  }
}

const makeHarness = Effect.fn(function* (options: {
  readonly repositoryRootIds?: readonly string[];
  readonly canWriteCommand?: Effect.Effect<boolean>;
  readonly command?: string;
  readonly history?: string;
  readonly opening?: Deferred.Deferred<void>;
  readonly gettingShell?: Deferred.Deferred<void>;
  readonly previousSessionHistory?: string;
  readonly shell?: string | null;
  readonly settings?: Partial<ServerSettingsValue>;
  readonly trigger?: "setup" | "settle";
}) {
  const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const nodeContext = yield* Layer.build(layerNode);
  const fs = Context.get(nodeContext, FileSystem.FileSystem);
  const path = Context.get(nodeContext, Path.Path);
  const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-setup-runner-" });
  const logsDir = path.join(tempRoot, "logs");
  const projectRoot = path.join(tempRoot, "repo");
  const worktreePath = path.join(projectRoot, ".t3", "worktrees", "feature");
  yield* fs.makeDirectory(worktreePath, { recursive: true });

  const listeners = new Set<(event: TerminalEvent) => Effect.Effect<void>>();
  const opens: TerminalOpenInput[] = [];
  const closed: Array<string | undefined> = [];
  const openedSessions: TerminalSessionSnapshot[] = [];
  let closes = 0;
  let exitedWithoutEvent = false;
  const opened = yield* Queue.unbounded<Record<string, string> | undefined>();
  const processes: FakePtyProcess[] = [];
  let nextPid = 9000;
  let subprocessState: {
    readonly hasRunningSubprocess: boolean;
    readonly childCommand: string | null;
    readonly processIds: ReadonlyArray<number>;
  } = {
    hasRunningSubprocess: false,
    childCommand: null,
    processIds: [],
  };
  const writes = yield* Queue.unbounded<string>();
  const outputLines = yield* Queue.unbounded<string>();
  const ptyAdapter: PtyAdapter.PtyAdapter["Service"] = {
    spawn: () =>
      Effect.sync(() => {
        const proc = new FakePtyProcess(nextPid++, writes);
        processes.push(proc);
        return proc;
      }),
  };

  const realManager = yield* TerminalManager.makeWithOptions({
    logsDir,
    ptyAdapter,
    shellResolver: () => options.shell ?? "/bin/zsh",
    subprocessInspector: () => Effect.succeed(subprocessState),
    foregroundProcessGroup: (pid) => Effect.succeed(pid),
    canonicalInput: () => Effect.succeed(false),
    processKillGraceMs: 1,
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeedContext(nodeContext),
        ProcessRunner.layer.pipe(Layer.provide(Layer.succeedContext(nodeContext))),
        Layer.succeed(SpawnExecutableResolution, (command) => command),
      ),
    ),
  );

  const waitForTerminalEvent = <A extends TerminalEvent>(
    predicate: (event: TerminalEvent) => event is A,
    trigger: Effect.Effect<void>,
  ) =>
    Effect.gen(function* () {
      const seen = yield* Deferred.make<A>();
      const unsubscribe = yield* realManager.subscribe((terminalEvent) =>
        predicate(terminalEvent)
          ? Deferred.succeed(seen, terminalEvent).pipe(Effect.asVoid)
          : Effect.void,
      );
      return yield* trigger.pipe(
        Effect.andThen(Deferred.await(seen)),
        Effect.ensuring(Effect.sync(unsubscribe)),
      );
    });

  const seedHistory = options.previousSessionHistory ?? options.history;
  if (seedHistory !== undefined) {
    yield* realManager.open({ threadId, terminalId, cwd: worktreePath });
    const previousProc = processes.at(-1)!;
    yield* waitForTerminalEvent(
      (terminalEvent): terminalEvent is Extract<TerminalEvent, { type: "output" }> =>
        terminalEvent.type === "output" && terminalEvent.data === seedHistory,
      Effect.sync(() => {
        previousProc.emitData(seedHistory);
      }),
    );
  }

  const terminals = Layer.succeed(
    TerminalManager.TerminalManager,
    TerminalManager.TerminalManager.of({
      ...realManager,
      open: (input, openOptions) =>
        Effect.sync(() => {
          opens.push(input);
        }).pipe(
          Effect.andThen(
            options.opening
              ? Deferred.succeed(options.opening, undefined).pipe(Effect.andThen(Effect.never))
              : realManager.open(input, openOptions),
          ),
          Effect.tap(() => Queue.offer(opened, input.env)),
          Effect.tap((snapshot) =>
            Effect.sync(() => {
              openedSessions.push(snapshot);
            }),
          ),
        ),
      getShell: (input) =>
        options.gettingShell
          ? Deferred.succeed(options.gettingShell, undefined).pipe(Effect.andThen(Effect.never))
          : options.shell === null
            ? Effect.fail(new TerminalNotRunningError({ threadId, terminalId }))
            : realManager.getShell(input),
      write: (input, viewerId, writeOptions) =>
        exitedWithoutEvent && writeOptions?.requireRunning === true
          ? Effect.fail(new TerminalNotRunningError({ threadId, terminalId }))
          : realManager.write(input, viewerId, writeOptions),
      close: (input) =>
        Effect.sync(() => {
          closes += 1;
          closed.push(input.terminalId);
        }).pipe(Effect.andThen(realManager.close(input))),
      subscribe: (listener) =>
        realManager.subscribe(listener).pipe(
          Effect.map((unsubscribe) => {
            listeners.add(listener);
            return () => {
              listeners.delete(listener);
              unsubscribe();
            };
          }),
        ),
    }),
  );

  const layerDatabase = SqlitePersistence.layerMemory;
  const layerSettings = ServerSettings.layerTest(options.settings);
  const layerWorkspacePaths = WorkspacePaths.layer.pipe(Layer.provide(NodeServices.layer));
  const layerConfig = ServerConfig.layerTest(projectRoot, {
    prefix: "t3-setup-runner-config-",
  }).pipe(Layer.provide(layerNode));
  const layerProjectionStore = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(layerDatabase),
  );
  const layerEventSink = EventSink.layerFromStores.pipe(
    Layer.provide(
      Layer.mergeAll(
        EventStore.layer,
        ProjectStore.layer,
        CommandReceiptStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
        EffectOutbox.layer,
        TurnItemPositionStore.layer,
        layerProjectionStore,
        ThreadViewers.layer,
      ).pipe(Layer.provide(layerDatabase)),
    ),
  );
  const layerProjectService = ProjectService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ProjectStore.layer,
        layerProjectionStore,
        layerEventSink,
        IdAllocator.layer,
        LegacyV1ThreadImporter.layer.pipe(Layer.provide(layerEventSink)),
        layerConfig,
        layerSettings,
        ProjectEnrichmentService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
                resolve: () => Effect.succeed(null),
              }),
              ProjectFaviconResolver.layer.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    layerWorkspacePaths,
                    T3ProjectFileLoader.layer.pipe(Layer.provide(NodeServices.layer)),
                    NodeServices.layer,
                  ),
                ),
              ),
            ),
          ),
        ),
      ).pipe(
        Layer.provideMerge(layerDatabase),
        Layer.provideMerge(layerWorkspacePaths),
        Layer.provideMerge(layerNode),
      ),
    ),
  );
  const context = yield* Layer.build(
    ProjectSetupScriptRunner.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          terminals,
          layerProjectService,
          layerProjectionStore,
          layerSettings,
          layerNode,
        ),
      ),
    ),
  );
  const runner = Context.get(context, ProjectSetupScriptRunner.ProjectSetupScriptRunner);
  const start = runner.runForThread({
    threadId,
    worktreePath,
    repositoryRootIds: [WorkspaceRootId.make("frontend")],
    ...(options.canWriteCommand ? { canWriteCommand: options.canWriteCommand } : {}),
    ...(options.trigger ? { trigger: options.trigger } : {}),
    observeCompletion: { onOutputLine: (line) => Queue.offer(outputLines, line) },
    project: {
      id: ProjectId.make("project-1"),
      workspaceRoot: projectRoot,
      scripts: [
        {
          id: "setup",
          name: "Setup",
          command: options.command ?? "vp i",
          ...(options.repositoryRootIds
            ? { repositoryRootIds: options.repositoryRootIds.map((id) => WorkspaceRootId.make(id)) }
            : {}),
          icon: "configure",
          runOnWorktreeCreate: true,
          ...(options.trigger === "settle" ? { runOnSettle: true } : {}),
        },
      ],
    },
  });
  const emitOutput = (data: string) =>
    Effect.suspend(() => {
      const proc = processes.at(-1);
      if (!proc || proc.killed) return Effect.void;
      return waitForTerminalEvent(
        (terminalEvent): terminalEvent is Extract<TerminalEvent, { type: "output" }> =>
          terminalEvent.type === "output" && terminalEvent.data === data,
        Effect.sync(() => {
          proc.emitData(data);
        }),
      ).pipe(Effect.asVoid);
    });
  const emitExit = (exitCode: number) =>
    Effect.suspend(() => {
      const proc = processes.at(-1);
      if (!proc) return Effect.void;
      return waitForTerminalEvent(
        (terminalEvent): terminalEvent is Extract<TerminalEvent, { type: "exited" }> =>
          terminalEvent.type === "exited" && terminalEvent.exitCode === exitCode,
        Effect.sync(() => {
          proc.emitExit({ exitCode, signal: 0 });
        }),
      ).pipe(Effect.asVoid);
    });
  const emitActivity = (hasRunningSubprocess: boolean, childCommand: string | null) =>
    waitForTerminalEvent(
      (terminalEvent): terminalEvent is Extract<TerminalEvent, { type: "activity" }> =>
        terminalEvent.type === "activity" &&
        terminalEvent.hasRunningSubprocess === hasRunningSubprocess,
      Effect.sync(() => {
        subprocessState = {
          hasRunningSubprocess,
          childCommand,
          processIds: hasRunningSubprocess ? [1234] : [],
        };
      }).pipe(Effect.andThen(TestClock.adjust("1 second"))),
    ).pipe(Effect.asVoid);
  const emitCleared = () => realManager.clear({ threadId, terminalId }).pipe(Effect.asVoid);
  const emitSynthetic = (
    synthetic:
      | {
          readonly type: "activity";
          readonly hasRunningSubprocess: boolean;
          readonly label: string;
          readonly cols: number;
          readonly rows: number;
        }
      | { readonly type: "output"; readonly data: string }
      | { readonly type: "restarted"; readonly snapshot: TerminalSessionSnapshot },
  ) =>
    Effect.forEach(
      [...listeners],
      (listener) =>
        listener({
          threadId,
          terminalId,
          sequence: 1,
          ...synthetic,
        }),
      { discard: true },
    );
  const emitRestarted = () =>
    emitSynthetic({
      type: "restarted",
      snapshot: openedSessions.at(-1)!,
    });
  const emitClosed = () => realManager.close({ threadId, terminalId }).pipe(Effect.asVoid);
  const markExitedWithoutEvent = Effect.sync(() => {
    exitedWithoutEvent = true;
  });
  return {
    start,
    listeners,
    writes,
    outputLines,
    opened,
    opens,
    closed,
    closeCount: () => closes,
    isOpen: () => processes.some((proc) => !proc.killed),
    markExitedWithoutEvent,
    emitOutput,
    emitExit,
    emitActivity,
    emitCleared,
    emitSynthetic,
    emitRestarted,
    emitClosed,
    openedSessions,
    processes,
  };
});

const setup = Effect.fn(function* (
  options: {
    readonly canWriteCommand?: Effect.Effect<boolean>;
    readonly command?: string;
    readonly history?: string;
    readonly previousSessionHistory?: string;
    readonly shell?: string | null;
    readonly trigger?: "setup" | "settle";
  } = {},
) {
  const harness = yield* makeHarness(options);
  const result = yield* harness.start;
  const completion = result.status === "started" ? result.completion : undefined;
  if (!completion) return yield* Effect.die("setup did not start an observed run");
  return { ...harness, result, completion };
});

describe("ProjectSetupScriptRunner", () => {
  it.effect("pastes a one-line command so line-editor plugins cannot edit it", () =>
    Effect.gen(function* () {
      const { writes, emitOutput } = yield* setup({ command: "skillshare sync -p" });
      yield* emitOutput("% \x1b[?2004h");
      const submitted = yield* Queue.take(writes);
      expect(submitted).toContain("skillshare sync -p");
      expect(submitted.startsWith("\x1b[200~")).toBe(true);
    }),
  );

  it.effect("keeps setup scripts independent of the interactive shell preference", () =>
    Effect.gen(function* () {
      const { opens } = yield* setup();
      expect(opens[0]?.env?.T3CODE_TERMINAL_SHELL).toBe("");
    }),
  );

  it.effect("uses shared dependencies by default and honors environment and project opt-outs", () =>
    Effect.gen(function* () {
      for (const [settings, expected] of [
        [{}, "global"],
        [{ worktreeSharedDependencies: false }, "project"],
        [
          {
            projectSettingsOverrides: {
              [ProjectId.make("project-1")]: { worktreeSharedDependencies: false },
            },
          },
          "project",
        ],
        [
          {
            worktreeSharedDependencies: false,
            projectSettingsOverrides: {
              [ProjectId.make("project-1")]: { worktreeSharedDependencies: true },
            },
          },
          "global",
        ],
      ] as const) {
        const harness = yield* makeHarness({ settings });
        yield* harness.start;
        expect((yield* Queue.take(harness.opened))?.PNPM_CONFIG_VIRTUAL_STORE_TYPE).toBe(expected);
      }
    }),
  );
  it.effect("skips an automatic script outside its selected repository scope", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ repositoryRootIds: ["backend"] });
      expect(yield* harness.start).toEqual({ status: "no-script" });
      expect(yield* Queue.size(harness.writes)).toBe(0);
      expect(harness.listeners.size).toBe(0);
    }),
  );
  it.effect("writes immediately when the spawned fallback is PowerShell", () =>
    Effect.gen(function* () {
      const { writes } = yield* setup({
        shell: "/usr/local/bin/pwsh",
      });
      const submitted = yield* Queue.take(writes);
      expect(submitted).toContain("$global:LASTEXITCODE");
      expect(submitted).not.toContain("\x1b[200~");
    }),
  );

  it.effect("replaces a surviving setup shell and types only once the line editor starts", () =>
    Effect.gen(function* () {
      const {
        result,
        completion,
        openedSessions,
        processes,
        writes,
        outputLines,
        emitOutput,
        emitActivity,
      } = yield* setup({
        previousSessionHistory: "previous setup in the deleted checkout",
      });
      expect(result).toMatchObject({ status: "started", terminalId });
      expect(processes).toHaveLength(2);
      expect(processes[0]?.killed).toBe(true);
      expect(openedSessions).toHaveLength(1);
      expect(openedSessions[0]).toMatchObject({
        threadId,
        terminalId,
        status: "running",
        pid: processes[1]?.pid,
      });
      if (result.status !== "started" || result.commandWritten === undefined) {
        return yield* Effect.die("the run reports no command write");
      }
      const written = yield* Effect.forkChild(result.commandWritten);

      yield* emitOutput("Missing Node.\r\nInstall it? [y/N]: ");
      yield* emitActivity(true, "fnm");
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.size(writes)).toBe(0);
      expect(written.pollUnsafe()).toBeUndefined();
      expect(yield* Queue.takeAll(outputLines)).toEqual(["Missing Node.", "Install it? [y/N]:"]);

      yield* emitActivity(false, null);
      yield* emitOutput("\r\n% \x1b[?2004h");
      const command = yield* Queue.take(writes);
      expect(command).toContain("vp i");
      expect(yield* Fiber.join(written)).toBe(true);
      const sentinel = command.match(/__T3_SETUP_DONE___[a-f0-9]+:/)?.[0];
      expect(sentinel).toBeDefined();
      yield* emitOutput(`${sentinel}0\r\n% `);
      expect(yield* completion).toMatchObject({ exitCode: 0 });
    }),
  );

  it.effect("skips the setup command if permission changes while the shell starts", () =>
    Effect.gen(function* () {
      let permitted = true;
      const { result, completion, writes, emitOutput } = yield* setup({
        canWriteCommand: Effect.sync(() => permitted),
      });
      if (result.status !== "started" || result.commandWritten === undefined) {
        return yield* Effect.die("the run reports no command write");
      }

      permitted = false;
      yield* emitOutput("% \x1b[?2004h");

      expect(yield* result.commandWritten).toBe(false);
      expect(yield* completion).toMatchObject({ exitCode: null, skipped: true });
      expect(yield* Queue.size(writes)).toBe(0);
    }),
  );

  it.effect.each([false, true])(
    "types into a quiet shell without letting metadata postpone readiness (initial output: %s)",
    (initialOutput) =>
      Effect.gen(function* () {
        const { writes, emitOutput, emitSynthetic, emitCleared } = yield* setup();
        yield* TestClock.adjust("1 second");
        if (initialOutput) yield* emitOutput("% ");
        yield* emitSynthetic({
          type: "activity",
          hasRunningSubprocess: false,
          label: "zsh",
          cols: 80,
          rows: 24,
        });
        yield* TestClock.adjust("1 second");
        yield* emitSynthetic({
          type: "activity",
          hasRunningSubprocess: false,
          label: "Setup",
          cols: 120,
          rows: 30,
        });
        yield* emitCleared();
        yield* emitSynthetic({ type: "output", data: "" });
        yield* TestClock.adjust("1 second");
        if (initialOutput) {
          expect(yield* Queue.size(writes)).toBe(0);
          yield* TestClock.adjust("1 second");
        }
        expect(yield* Queue.size(writes)).toBe(1);
        expect(yield* Queue.take(writes)).toContain("vp i");
      }),
  );

  it.effect("types into a quiet shell that has no line editor and completes at its prompt", () =>
    Effect.gen(function* () {
      const { writes, emitOutput, completion } = yield* setup({
        command: "printf '%s\\n' 'setup-ready'\n".repeat(120),
      });
      yield* TestClock.adjust("3 seconds");
      const submitted = yield* Queue.take(writes);
      expect(submitted).toContain("setup-ready");
      expect(submitted).not.toContain("\x1b[200~");

      // A program the script ran left bracketed paste off; this shell's prompt never turns it on.
      const sentinel = submitted.match(/__T3_SETUP_DONE___[a-f0-9]+:/)?.[0];
      yield* emitOutput(`\x1b[?2004h\x1b[?2004l\r\n${sentinel}0\r\n$ `);
      const done = yield* completion.pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("999 millis");
      expect(yield* Fiber.join(done)).toMatchObject({ exitCode: 0 });
    }),
  );

  it.effect("ignores line editor state restored from an earlier shell", () =>
    Effect.gen(function* () {
      const { writes, emitActivity } = yield* setup({ history: "old run\r\n% \x1b[?2004h" });
      yield* emitActivity(true, "fnm");
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.size(writes)).toBe(0);
    }),
  );

  it.effect("forgets a busy startup child when the shell restarts", () =>
    Effect.gen(function* () {
      const { writes, emitActivity, emitRestarted } = yield* setup();
      yield* emitActivity(true, "fnm");
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.size(writes)).toBe(0);
      yield* emitRestarted();
      yield* TestClock.adjust("3 seconds");
      expect(yield* Queue.take(writes)).toContain("vp i");
    }),
  );

  it.effect.each(["opening", "gettingShell", "commandWritten", "completion"] as const)(
    "stops pending setup when cancelled during %s",
    (phase) =>
      Effect.gen(function* () {
        const opening = yield* Deferred.make<void>();
        const gettingShell = yield* Deferred.make<void>();
        const { start, listeners, writes, emitOutput, closeCount, isOpen } = yield* makeHarness(
          phase === "opening" ? { opening } : phase === "gettingShell" ? { gettingShell } : {},
        );
        const pending =
          phase === "opening" || phase === "gettingShell"
            ? start.pipe(Effect.asVoid)
            : yield* start.pipe(
                Effect.map((result) =>
                  result.status === "started"
                    ? phase === "commandWritten" && result.commandWritten
                      ? result.commandWritten.pipe(Effect.asVoid)
                      : result.completion
                        ? result.completion.pipe(Effect.asVoid)
                        : Effect.die("setup did not start")
                    : Effect.die("setup did not start"),
                ),
              );
        const fiber = yield* pending.pipe(Effect.forkChild({ startImmediately: true }));
        if (phase === "opening") yield* Deferred.await(opening);
        if (phase === "gettingShell") yield* Deferred.await(gettingShell);
        expect(listeners.size).toBe(2);
        const closesBeforeCancel = closeCount();
        yield* Fiber.interrupt(fiber);
        expect(listeners.size).toBe(0);
        expect(isOpen()).toBe(false);
        if (phase !== "opening") {
          expect(closeCount()).toBe(closesBeforeCancel + 1);
        }
        yield* emitOutput("\r\n% \x1b[?2004h");
        expect(yield* Queue.size(writes)).toBe(0);
      }),
  );

  it.effect(
    "reports commandWritten=false and unsubscribes all listeners without awaiting completion when the terminal is already exited",
    () =>
      Effect.gen(function* () {
        const { result, writes, emitOutput, listeners, markExitedWithoutEvent } = yield* setup();
        yield* markExitedWithoutEvent;
        yield* emitOutput("\x1b[?2004h");
        expect(result.status).toBe("started");
        if (result.status === "started") {
          expect(yield* result.commandWritten!).toBe(false);
        }
        expect(listeners.size).toBe(0);
        expect(yield* Queue.size(writes)).toBe(0);
      }),
  );

  it.effect.each([false, true])(
    "does not type into a shell that exits during startup (before shell lookup: %s)",
    (beforeShellLookup) =>
      Effect.gen(function* () {
        const { result, completion, writes, emitExit, listeners } = yield* setup(
          beforeShellLookup ? { shell: null } : {},
        );
        if (!beforeShellLookup) {
          yield* emitExit(1);
        }
        expect(yield* completion).toMatchObject({ exitCode: null });
        expect(result.status === "started" && (yield* result.commandWritten!)).toBe(false);
        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.size(writes)).toBe(0);
        expect(listeners.size).toBe(0);
      }),
  );
});

const runTestBash = Effect.fn("ProjectSetupScriptRunner.test.runBash")(function* (
  script: string,
  ...args: string[]
) {
  const cwd = yield* HostProcess.WorkingDirectory;
  const env = yield* HostProcess.Environment;
  return yield* Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner.spawn(
      ChildProcess.make("/bin/bash", ["--noprofile", "--norc", "-c", script, "bash", ...args], {
        cwd,
        env: { PATH: env.PATH },
      }),
    );
    return yield* Effect.all(
      {
        stdout: handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
        stderr: handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
        exitCode: handle.exitCode,
      },
      { concurrency: "unbounded" },
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
});

const runObservedSetup = Effect.fnUntraced(function* (command: string) {
  const { writes, outputLines, emitOutput, emitClosed, completion } = yield* setup({ command });
  yield* emitOutput("\x1b[?2004h");
  const submitted = yield* Queue.take(writes);
  // Enter becomes a newline at the terminal boundary.
  const shellInput = submitted.replace("\x1b[200~", "").replace("\x1b[201~", "");
  const child = yield* runTestBash(shellInput.replaceAll("\r", "\n"));
  yield* emitOutput(submitted + "\n");
  yield* emitOutput(child.stdout + child.stderr);
  yield* emitClosed();
  return {
    submitted,
    shellInput,
    lines: yield* Queue.clear(outputLines),
    exitCode: (yield* completion).exitCode,
  };
});

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("POSIX setup completion", () => {
  it.live("submits one line while preserving multiline shell syntax and literal text", () =>
    Effect.gen(function* () {
      const result = yield* runObservedSetup(
        [
          "printf '%s\\n' \"it's ready\" 'literal \\n $(printf wrong) `printf wrong` café'",
          "cat <<'END'",
          "$literal \\path 雪",
          "END",
          "printf '%s\\n' done # trailing comment",
        ].join("\r\n"),
      );
      assert.equal(result.submitted.at(-1), "\r");
      assert.notMatch(result.submitted.slice(0, -1), /[\r\n]/);
      assert.deepEqual(result.lines, [
        "it's ready",
        "literal \\n $(printf wrong) `printf wrong` café",
        "$literal \\path 雪",
        "done",
      ]);
      assert.equal(result.exitCode, 0);
    }),
  );

  it.live("completes long scripts without exceeding canonical terminal line limits", () =>
    Effect.gen(function* () {
      const expected = Array.from(
        { length: 120 },
        (_, index) => `line-${index}: café 雪 'quoted' \\path`,
      );
      const command = expected
        .map((line) => `printf '%s\\n' "${line.replaceAll("\\", "\\\\")}"`)
        .join("\n");
      const utf8 = new TextEncoder();
      assert.isAbove(utf8.encode(command).byteLength, 4_096);

      const result = yield* runObservedSetup(command);
      assert.deepEqual(result.lines, expected);
      assert.equal(result.exitCode, 0);
      assert.equal(result.submitted.at(-1), "\r");
      assert.isTrue(result.submitted.startsWith("\x1b[200~ "));
      assert.isTrue(result.submitted.endsWith("\x1b[201~\r"));
      assert.notInclude(result.submitted.slice(0, -1), "\r");
      for (const line of result.shellInput.slice(0, -1).split("\n")) {
        assert.isBelow(utf8.encode(line).byteLength, 1_024);
      }
    }),
  );

  it.live("preserves a trailing backslash-newline even when losing it would still exit zero", () =>
    Effect.gen(function* () {
      const result = yield* runObservedSetup("printf '%s\\n' direct\\\n");
      assert.deepEqual(result.lines, ["direct"]);
      assert.equal(result.exitCode, 0);
    }),
  );

  it.live.each(["exit 7", "if then"])("reports the shell's nonzero status for %s", (command) =>
    Effect.gen(function* () {
      const { exitCode } = yield* runTestBash('eval "$1"', command);
      assert.isAbove(exitCode, 0);
      const result = yield* runObservedSetup(command);
      assert.equal(result.exitCode, exitCode);
    }),
  );

  it.live.each([{ name: "an explicit exit", command: "exit 7", exitCode: 7 }])(
    "reports a nonzero completion for $name",
    ({ command, exitCode }) =>
      Effect.gen(function* () {
        const result = yield* runObservedSetup(command);
        assert.equal(result.exitCode, exitCode);
      }),
  );
});
