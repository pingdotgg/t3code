// oxlint-disable-next-line effecttsgo/node-builtin-import -- a sync probe decides which real-shell suites run.
import * as NodeChildProcess from "node:child_process";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { TerminalEvent, TerminalSessionSnapshot } from "@t3tools/contracts/terminal";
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
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ServerConfig from "../config.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../orchestration-v2/TurnItemPositionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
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
  readonly canWriteCommand?: Effect.Effect<boolean>;
  readonly command?: string;
  readonly opening?: Deferred.Deferred<void>;
  readonly previousSessionHistory?: string;
  readonly shell?: string;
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
  const openedSessions: TerminalSessionSnapshot[] = [];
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
  const recorded = yield* Queue.unbounded<string>();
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

  if (options.previousSessionHistory !== undefined) {
    yield* realManager.open({ threadId, terminalId, cwd: worktreePath });
    const previousProc = processes.at(-1)!;
    yield* waitForTerminalEvent(
      (terminalEvent): terminalEvent is Extract<TerminalEvent, { type: "output" }> =>
        terminalEvent.type === "output" && terminalEvent.data === options.previousSessionHistory,
      Effect.sync(() => {
        previousProc.emitData(options.previousSessionHistory!);
      }),
    );
  }

  const terminals = Layer.succeed(
    TerminalManager.TerminalManager,
    TerminalManager.TerminalManager.of({
      ...realManager,
      open: (input, openOptions) =>
        (options.opening
          ? Deferred.succeed(options.opening, undefined).pipe(Effect.andThen(Effect.never))
          : realManager.open(input, openOptions)
        ).pipe(
          Effect.tap((snapshot) =>
            Effect.sync(() => {
              openedSessions.push(snapshot);
            }),
          ),
        ),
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
  const layerSettings = ServerSettings.layerTest();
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
  const taskFolders = Context.get(
    yield* Layer.build(
      TaskFolderStore.layer.pipe(Layer.provide(Layer.merge(layerDatabase, layerNode))),
    ),
    TaskFolderStore.TaskFolderStore,
  );
  const makeRunner = Layer.build(
    Layer.fresh(ProjectSetupScriptRunner.layer).pipe(
      Layer.provide(
        Layer.mergeAll(
          terminals,
          layerProjectService,
          layerProjectionStore,
          layerSettings,
          layerNode,
          Layer.succeed(TaskFolderStore.TaskFolderStore, taskFolders),
          Layer.succeed(FileSystem.FileSystem, {
            ...fs,
            writeFileString: (file, ...rest) =>
              Effect.tap(fs.writeFileString(file, ...rest), () => Queue.offer(recorded, file)),
          }),
        ),
      ),
    ),
  ).pipe(
    Effect.map((context) =>
      Context.get(context, ProjectSetupScriptRunner.ProjectSetupScriptRunner),
    ),
  );
  const runner = yield* makeRunner;
  const input = {
    threadId,
    worktreePath,
    ...(options.canWriteCommand ? { canWriteCommand: options.canWriteCommand } : {}),
    project: {
      id: ProjectId.make("project-1"),
      workspaceRoot: projectRoot,
      scripts: [
        {
          id: "setup",
          name: "Setup",
          command: options.command ?? "vp i",
          icon: "configure",
          runOnWorktreeCreate: true,
        },
        {
          id: "settle",
          name: "Settle",
          command: "docker compose down",
          icon: "configure",
          runOnWorktreeCreate: false,
          runOnSettle: true,
        },
      ],
    },
  } satisfies ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput;
  const start = runner.runForThread({
    ...input,
    observeCompletion: { onOutputLine: (line) => Queue.offer(outputLines, line) },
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
  const emitClosed = () => realManager.close({ threadId, terminalId }).pipe(Effect.asVoid);
  return {
    start,
    runner,
    makeRunner,
    taskFolders,
    input,
    recorded,
    listeners,
    writes,
    outputLines,
    emitOutput,
    emitExit,
    emitActivity,
    emitClosed,
    openedSessions,
    processes,
  };
});

const setup = Effect.fn(function* (
  options: {
    readonly canWriteCommand?: Effect.Effect<boolean>;
    readonly command?: string;
    readonly previousSessionHistory?: string;
    readonly shell?: string;
  } = {},
) {
  const harness = yield* makeHarness(options);
  const result = yield* harness.start;
  const completion = result.status === "started" ? result.completion : undefined;
  if (!completion) return yield* Effect.die("setup did not start an observed run");
  return { ...harness, result, completion };
});

describe("ProjectSetupScriptRunner", () => {
  it.effect("writes immediately when the spawned fallback is PowerShell", () =>
    Effect.gen(function* () {
      const { writes } = yield* setup({
        shell: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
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

  it.effect("pastes a one-line command so line-editor plugins cannot edit it", () =>
    Effect.gen(function* () {
      const { writes, emitOutput } = yield* setup({ command: "skillshare sync -p" });
      yield* emitOutput("% \x1b[?2004h");
      const submitted = yield* Queue.take(writes);
      expect(submitted).toContain("skillshare sync -p");
      expect(submitted.startsWith("\x1b[200~")).toBe(true);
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
      // Short of the 1-second prompt fallback, so only the prompt can end the wait. Closing the
      // idle terminal still writes its history to disk, so wait on the real clock, not a poll.
      yield* TestClock.adjust("999 millis");
      const completed = yield* Fiber.join(done).pipe(
        Effect.timeout("5 seconds"),
        TestClock.withLive,
      );
      expect(completed).toMatchObject({ exitCode: 0 });
    }),
  );

  it.effect.each(["opening", "completion"] as const)(
    "stops pending setup when cancelled during %s",
    (phase) =>
      Effect.gen(function* () {
        const opening = yield* Deferred.make<void>();
        const { start, listeners, writes, emitOutput } = yield* makeHarness(
          phase === "opening" ? { opening } : {},
        );
        const pending =
          phase === "opening"
            ? start.pipe(Effect.asVoid)
            : yield* start.pipe(
                Effect.map((result) =>
                  result.status === "started" && result.completion
                    ? result.completion.pipe(Effect.asVoid)
                    : Effect.die("setup did not start"),
                ),
              );
        const fiber = yield* pending.pipe(Effect.forkChild({ startImmediately: true }));
        if (phase === "opening") yield* Deferred.await(opening);
        expect(listeners.size).toBe(2);
        yield* Fiber.interrupt(fiber);
        expect(listeners.size).toBe(0);
        yield* emitOutput("\r\n% \x1b[?2004h");
        expect(yield* Queue.size(writes)).toBe(0);
      }),
  );

  it.effect("does not type into a shell that exits during startup", () =>
    Effect.gen(function* () {
      const { result, completion, writes, emitExit, listeners } = yield* setup();
      yield* emitExit(1);
      expect(yield* completion).toMatchObject({ exitCode: null });
      expect(result.status === "started" && (yield* result.commandWritten!)).toBe(false);
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.size(writes)).toBe(0);
      expect(listeners.size).toBe(0);
    }),
  );

  it.effect("does not close a replacement setup terminal when an earlier run completes", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({});
      const run1 = yield* harness.start;
      if (run1.status !== "started" || !run1.completion) return yield* Effect.die("no run1");
      yield* harness.emitOutput("% \x1b[?2004h");
      const sentinel = (yield* Queue.take(harness.writes)).match(
        /__T3_SETUP_DONE___[a-f0-9]+:/,
      )?.[0];
      yield* harness.emitOutput(`${sentinel}0\r\n% `);
      yield* harness.start;
      expect(harness.processes).toHaveLength(2);
      expect(yield* run1.completion).toMatchObject({ exitCode: 0 });
      expect(harness.processes[1]?.killed).toBe(false);
    }),
  );

  it.effect.each(["/bin/zsh", "C:\\Windows\\System32\\cmd.exe"])(
    "sets a linked worktree up once, whoever started it, until it is forgotten (%s)",
    (shell) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ shell });
        const { input, recorded, runner } = harness;
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(`${input.worktreePath}/../admin`);
        yield* fs.writeFileString(`${input.worktreePath}/.git`, "gitdir: ../admin\n");
        const launch = (from = runner, project = input.project) =>
          Effect.map(
            from.runForThread({ ...input, project, existingSetup: "skip" }),
            (result) => result.status,
          );
        const exit = Effect.fnUntraced(function* (exitCode: number) {
          yield* harness.emitOutput("% \x1b[?2004h");
          const sentinel = (yield* Queue.take(harness.writes)).match(
            /__T3_SETUP_DONE___[a-f0-9]+:/,
          )?.[0];
          const prompt = shell.endsWith("cmd.exe") ? "\x1b[8;1HC:\\>" : "\r\n% ";
          yield* harness.emitOutput(`\r\n${sentinel}${exitCode}${prompt}`);
        });

        // Such as an agent's worktree handoff, which does not wait for the script.
        yield* runner.runForThread(input);
        expect(yield* launch()).toBe("already-set-up");
        yield* exit(1);
        expect(yield* launch()).toBe("started");
        yield* exit(0);
        yield* Queue.take(recorded);
        const restarted = yield* harness.makeRunner;
        expect(yield* launch(restarted)).toBe("already-set-up");
        const otherProject = { ...input.project, id: ProjectId.make("project-2") };
        expect(yield* launch(restarted, otherProject)).toBe("started");

        yield* runner.forgetSetup(input.worktreePath);
        expect(yield* launch()).toBe("started");
        // The checkout moves while its setup runs, so that success is not for the new commits.
        yield* runner.forgetSetup(input.worktreePath);
        yield* exit(0);
        expect(yield* launch()).toBe("started");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("a setup stopped at its prompt no longer holds back the next one", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({});
      const { input, runner } = harness;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(`${input.worktreePath}/../admin`);
      yield* fs.writeFileString(`${input.worktreePath}/.git`, "gitdir: ../admin\n");
      const launch = Effect.map(
        runner.runForThread({ ...input, existingSetup: "skip" }),
        (result) => result.status,
      );
      yield* runner.runForThread(input);
      yield* harness.emitOutput("% \x1b[?2004h");
      yield* Queue.take(harness.writes);
      yield* harness.emitOutput("\x1b[?2004l\r\nInstalling... ");
      expect(yield* launch).toBe("already-set-up");
      yield* harness.emitOutput("^C\r\n% \x1b[?2004h");
      expect(yield* launch).toBe("started");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("sets a plain project's folder of worktrees up once", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({});
      const { input, runner, taskFolders } = harness;
      const fs = yield* FileSystem.FileSystem;
      const api = `${input.worktreePath}/api`;
      yield* fs.makeDirectory(api);
      yield* fs.makeDirectory(`${input.worktreePath}/../admin`);
      yield* fs.writeFileString(`${api}/.git`, "gitdir: ../../admin\n");
      yield* taskFolders.put({
        root: input.worktreePath,
        projectId: input.project.id,
        projectRoot: input.project.workspaceRoot,
        anchor: input.project.workspaceRoot,
        projectPath: input.worktreePath,
        projectIsWorktree: false,
        repositories: [{ name: "api", repositoryPath: "/api", worktreePath: api }],
      });
      const launch = (from = runner, worktreePath = input.worktreePath) =>
        Effect.map(
          from.runForThread({ ...input, worktreePath, existingSetup: "skip" }),
          (result) => result.status,
        );
      yield* runner.runForThread(input);
      expect(yield* launch()).toBe("already-set-up");
      yield* harness.emitOutput("% \x1b[?2004h");
      const sentinel = (yield* Queue.take(harness.writes)).match(
        /__T3_SETUP_DONE___[a-f0-9]+:/,
      )?.[0];
      yield* harness.emitOutput(`\r\n${sentinel}0\r\n% `);
      yield* Queue.take(harness.recorded);
      const restarted = yield* harness.makeRunner;
      expect(yield* launch(restarted)).toBe("already-set-up");
      expect(yield* launch(restarted, api)).toBe("started");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("types the script as it is into a shell with other syntax", () =>
    Effect.gen(function* () {
      const { input, runner, writes, emitOutput } = yield* makeHarness({ shell: "/bin/tcsh" });
      yield* runner.runForThread(input);
      yield* emitOutput("% \x1b[?2004h");
      expect(yield* Queue.take(writes)).toBe("\x1b[200~ vp i\x1b[201~\r");
    }),
  );

  it.effect("a settle script leaves its worktree to be set up again", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({});
      const { input, runner } = harness;
      const fs = yield* FileSystem.FileSystem;
      const records = `${input.worktreePath}/../admin/t3-setup`;
      const record = `${records}/project-1.done`;
      yield* fs.makeDirectory(records, { recursive: true });
      yield* fs.writeFileString(`${input.worktreePath}/.git`, "gitdir: ../admin\n");
      yield* fs.writeFileString(record, "");
      yield* runner.runForThread({ ...input, trigger: "settle", observeCompletion: {} });
      yield* harness.emitOutput("% \x1b[?2004h");
      expect(yield* Queue.take(harness.writes)).toContain("docker compose down");
      expect(yield* fs.exists(record)).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

const runObservedSetup = Effect.fnUntraced(function* (
  command: string,
  shell: "bash" | "pwsh" = "bash",
) {
  const { writes, outputLines, emitOutput, emitClosed, completion } = yield* setup({
    command,
    ...(shell === "pwsh" ? { shell: "pwsh" } : {}),
  });
  yield* emitOutput("\x1b[?2004h");
  const submitted = yield* Queue.take(writes);
  const shellInput = submitted.replace("\x1b[200~", "").replace("\x1b[201~", "");
  const cwd = yield* HostProcess.WorkingDirectory;
  const env = yield* HostProcess.Environment;

  // Enter becomes a newline at the terminal boundary; transport assertions below
  // cover line-editor submissions and canonical TTY limits that bash -c bypasses.
  const child = yield* Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner.spawn(
      ChildProcess.make(
        shell === "pwsh" ? "pwsh" : "/bin/bash",
        shell === "pwsh"
          ? [
              "-NoLogo",
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              shellInput.replaceAll("\r", "\n"),
            ]
          : ["--noprofile", "--norc", "-c", shellInput.replaceAll("\r", "\n")],
        {
          cwd,
          env: { PATH: env.PATH },
        },
      ),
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
  yield* emitOutput(submitted + "\n");
  yield* emitOutput(child.stdout + child.stderr);
  yield* emitClosed();
  return {
    submitted,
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

  it.effect("a setup terminal that stays open keeps what the script exported", () =>
    Effect.gen(function* () {
      const { input, runner, writes, emitOutput } = yield* makeHarness({
        command: "export VIRTUAL_ENV=/venv",
        shell: "/bin/bash",
      });
      yield* runner.runForThread(input);
      yield* emitOutput("$ \x1b[?2004h");
      const line = (yield* Queue.take(writes)).replace("\x1b[200~", "").replace("\x1b[201~\r", "");
      const { stdout } = NodeChildProcess.spawnSync(
        "/bin/bash",
        ["--noprofile", "--norc", "-c", `${line}\necho "$VIRTUAL_ENV"`],
        { encoding: "utf8" },
      );
      expect(stdout).toMatch(/__T3_SETUP_DONE___[a-f0-9]+:0\n\/venv\n$/);
    }),
  );

  it.live("reports a nonzero completion for an explicit exit", () =>
    Effect.gen(function* () {
      const result = yield* runObservedSetup("exit 7");
      assert.equal(result.exitCode, 7);
    }),
  );
});

const pwshAvailable =
  NodeChildProcess.spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"]).status === 0;

describe.skipIf(!pwshAvailable)("PowerShell setup completion", () => {
  it.live.each([
    { name: "a failed cmdlet", command: "Get-Item ./.t3-missing-path", exitCode: 1 },
    { name: "a missing command", command: "t3-missing-command", exitCode: 1 },
    { name: "a throw", command: "Write-Output started\r\nthrow 'boom'", exitCode: 1 },
    { name: "a syntax error", command: "if (", exitCode: 1 },
    { name: "a native exit code", command: "pwsh -NoProfile -Command 'exit 7'", exitCode: 7 },
    { name: "an explicit exit", command: "Write-Output started\r\nexit 5", exitCode: 5 },
    {
      name: "a missing command before an exit",
      command: "t3-missing-command\r\nexit $LASTEXITCODE",
      exitCode: 1,
    },
    {
      name: "a failed cmdlet beside an exit not taken",
      command: "if ($false) { exit 2 }\r\nGet-Item ./.t3-missing-path",
      exitCode: 1,
    },
    {
      name: "a failed cmdlet after a native success",
      command: "pwsh -NoProfile -Command 'exit 0'\r\nGet-Item ./.t3-missing-path",
      exitCode: 1,
    },
    {
      name: "a successful statement after a native failure",
      command: "pwsh -NoProfile -Command 'exit 3'\r\nWrite-Output ok",
      exitCode: 3,
    },
    {
      name: "a failed cmdlet in a named block",
      command: "end {\r\n  Get-Item ./.t3-missing-path\r\n}",
      exitCode: 1,
    },
    { name: "a script of named blocks", command: "end {\r\n  Write-Output ok\r\n}", exitCode: 0 },
  ])("reports $exitCode for $name", ({ command, exitCode }) =>
    Effect.gen(function* () {
      const result = yield* runObservedSetup(command, "pwsh");
      assert.equal(result.exitCode, exitCode);
    }),
  );

  it.live("runs a multiline script with literal apostrophes", () =>
    Effect.gen(function* () {
      const result = yield* runObservedSetup(
        ['Write-Output "it\'s ready"', "Write-Output 'it\u2019\u2019s $literal'"].join("\r\n"),
        "pwsh",
      );
      assert.deepEqual(result.lines, ["it's ready", "it\u2019s $literal"]);
      assert.equal(result.exitCode, 0);
    }),
  );
});
