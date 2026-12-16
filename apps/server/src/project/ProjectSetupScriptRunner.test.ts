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
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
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
const event = { threadId, terminalId, sequence: 1, createdAt: "2026-01-01T00:00:00.000Z" };

const openSnapshot = (history: string): TerminalSessionSnapshot => ({
  threadId,
  terminalId,
  cwd: "/repo/.t3/worktrees/feature",
  worktreePath: null,
  status: "running",
  pid: 123,
  history,
  exitCode: null,
  exitSignal: null,
  label: "zsh",
  updatedAt: "2026-01-01T00:00:00.000Z",
});

const makeHarness = Effect.fn(function* (options: {
  readonly repositoryRootIds?: readonly string[];
  readonly canWriteCommand?: Effect.Effect<boolean>;
  readonly command?: string;
  readonly history?: string;
  readonly opening?: Deferred.Deferred<void>;
  readonly gettingShell?: Deferred.Deferred<void>;
  readonly previousSession?: TerminalSessionSnapshot;
  readonly shell?: string | null;
  readonly settings?: Partial<ServerSettingsValue>;
  readonly trigger?: "setup" | "settle";
}) {
  const listeners = new Set<(event: TerminalEvent) => Effect.Effect<void>>();
  const opens: TerminalOpenInput[] = [];
  const closed: Array<string | undefined> = [];
  const openedSessions: TerminalSessionSnapshot[] = [];
  let closes = 0;
  let session = options.previousSession;
  const writes = yield* Queue.unbounded<string>();
  const outputLines = yield* Queue.unbounded<string>();
  const opened = yield* Queue.unbounded<Record<string, string> | undefined>();
  const terminals = Layer.succeed(
    TerminalManager.TerminalManager,
    TerminalManager.TerminalManager.of({
      open: (input) =>
        Effect.sync(() => opens.push(input)).pipe(
          Effect.andThen(
            options.opening
              ? Deferred.succeed(options.opening, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.void,
          ),
          Effect.andThen(Queue.offer(opened, input.env)),
          Effect.map(() => {
            session ??= openSnapshot(options.history ?? "");
            openedSessions.push(session);
            return session;
          }),
        ),
      getShell: () =>
        options.gettingShell
          ? Deferred.succeed(options.gettingShell, undefined).pipe(Effect.andThen(Effect.never))
          : options.shell === null
            ? Effect.fail(new TerminalNotRunningError({ threadId, terminalId }))
            : Effect.succeed(options.shell ?? "/bin/zsh"),
      attachStream: () => Effect.die("unused in ProjectSetupScriptRunner tests"),
      attachOutputStream: () => Stream.die("unused in ProjectSetupScriptRunner tests"),
      observeStream: () => Effect.die("unused in ProjectSetupScriptRunner tests"),
      resyncStream: () => Effect.die("unused in ProjectSetupScriptRunner tests"),
      subscribe: (listener) =>
        Effect.sync(() => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        }),
      write: (input, _viewerId, writeOptions) =>
        session?.status === "exited"
          ? writeOptions?.requireRunning === true
            ? Effect.fail(new TerminalNotRunningError({ threadId, terminalId }))
            : Effect.void
          : Queue.offer(writes, input.data).pipe(Effect.asVoid),
      writeAuthorized: (input, canWrite) =>
        canWrite.pipe(
          Effect.flatMap((permitted) =>
            permitted ? Queue.offer(writes, input.data) : Effect.succeed(false),
          ),
        ),
      resize: () => Effect.void,
      clear: () => Effect.void,
      close: (input) =>
        Effect.sync(() => {
          closes += 1;
          closed.push(input.terminalId);
          session = undefined;
        }).pipe(
          Effect.andThen(
            Effect.forEach([...listeners], (listener) => listener({ ...event, type: "closed" }), {
              discard: true,
            }),
          ),
        ),
      // As if a prompt hook were still running: the idle check keeps the shell.
      closeIdle: () => Effect.void,
      closeOnSettle: () => Effect.void,
      hasActiveSubprocess: () => Effect.succeed(false),
      listMetadata: Effect.succeed([]),
      subscribeMetadata: () => Effect.succeed(() => {}),
    }),
  );
  const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerSettings = ServerSettings.layerTest(options.settings);
  const layerWorkspacePaths = WorkspacePaths.layer.pipe(Layer.provide(NodeServices.layer));
  const layerConfig = ServerConfig.layerTest("/repo", { prefix: "t3-setup-runner-" }).pipe(
    Layer.provide(layerNode),
  );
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
    worktreePath: "/repo/.t3/worktrees/feature",
    repositoryRootIds: [WorkspaceRootId.make("frontend")],
    ...(options.canWriteCommand ? { canWriteCommand: options.canWriteCommand } : {}),
    ...(options.trigger ? { trigger: options.trigger } : {}),
    observeCompletion: { onOutputLine: (line) => Queue.offer(outputLines, line) },
    project: {
      id: ProjectId.make("project-1"),
      workspaceRoot: "/repo",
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
  const emit = (terminalEvent: TerminalEvent) =>
    Effect.forEach([...listeners], (listener) => listener(terminalEvent), { discard: true });
  const markExitedWithoutEvent = Effect.sync(() => {
    if (session) {
      session = { ...session, status: "exited", exitCode: 1 };
    }
  });
  return {
    start,
    listeners,
    writes,
    outputLines,
    opened,
    emit,
    openedSessions,
    opens,
    closed,
    closeCount: () => closes,
    isOpen: () => session !== undefined,
    markExitedWithoutEvent,
  };
});

const setup = Effect.fn(function* (
  options: {
    readonly canWriteCommand?: Effect.Effect<boolean>;
    readonly command?: string;
    readonly history?: string;
    readonly previousSession?: TerminalSessionSnapshot;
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
      const { writes, emit } = yield* setup({ command: "skillshare sync -p" });
      yield* emit({ ...event, type: "output", data: "% \x1b[?2004h" });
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
      const { result, completion, openedSessions, writes, outputLines, emit } = yield* setup({
        previousSession: openSnapshot("previous setup in the deleted checkout"),
      });
      expect(result).toMatchObject({ status: "started", terminalId });
      expect(openedSessions).toEqual([openSnapshot("")]);
      if (result.status !== "started" || result.commandWritten === undefined) {
        return yield* Effect.die("the run reports no command write");
      }
      const written = yield* Effect.forkChild(result.commandWritten);

      yield* emit({ ...event, type: "output", data: "Missing Node.\r\nInstall it? [y/N]: " });
      yield* emit({ ...event, type: "activity", hasRunningSubprocess: true, label: "fnm" });
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.size(writes)).toBe(0);
      expect(written.pollUnsafe()).toBeUndefined();
      expect(yield* Queue.takeAll(outputLines)).toEqual(["Missing Node.", "Install it? [y/N]:"]);

      yield* emit({ ...event, type: "activity", hasRunningSubprocess: false, label: "zsh" });
      yield* emit({ ...event, type: "output", data: "\r\n% \x1b[?2004h" });
      const command = yield* Queue.take(writes);
      expect(command).toContain("vp i");
      expect(yield* Fiber.join(written)).toBe(true);
      const sentinel = command.match(/__T3_SETUP_DONE___[a-f0-9]+:/)?.[0];
      expect(sentinel).toBeDefined();
      yield* emit({ ...event, type: "output", data: `${sentinel}0\r\n% ` });
      expect(yield* completion).toMatchObject({ exitCode: 0 });
    }),
  );

  it.effect("skips the setup command if permission changes while the shell starts", () =>
    Effect.gen(function* () {
      let permitted = true;
      const { result, completion, writes, emit } = yield* setup({
        canWriteCommand: Effect.sync(() => permitted),
      });
      if (result.status !== "started" || result.commandWritten === undefined) {
        return yield* Effect.die("the run reports no command write");
      }

      permitted = false;
      yield* emit({ ...event, type: "output", data: "% \x1b[?2004h" });

      expect(yield* result.commandWritten).toBe(false);
      expect(yield* completion).toMatchObject({ exitCode: null, skipped: true });
      expect(yield* Queue.size(writes)).toBe(0);
    }),
  );

  it.effect.each([false, true])(
    "types into a quiet shell without letting metadata postpone readiness (initial output: %s)",
    (initialOutput) =>
      Effect.gen(function* () {
        const { writes, emit } = yield* setup();
        yield* TestClock.adjust("1 second");
        if (initialOutput) yield* emit({ ...event, type: "output", data: "% " });
        yield* emit({
          ...event,
          type: "activity",
          hasRunningSubprocess: false,
          label: "zsh",
          cols: 80,
          rows: 24,
        });
        yield* TestClock.adjust("1 second");
        yield* emit({
          ...event,
          type: "activity",
          hasRunningSubprocess: false,
          label: "Setup",
          cols: 120,
          rows: 30,
        });
        yield* emit({ ...event, type: "cleared" });
        yield* emit({ ...event, type: "output", data: "" });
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
      const { writes, emit, completion } = yield* setup({
        command: "printf '%s\\n' 'setup-ready'\n".repeat(120),
      });
      yield* TestClock.adjust("3 seconds");
      const submitted = yield* Queue.take(writes);
      expect(submitted).toContain("setup-ready");
      expect(submitted).not.toContain("\x1b[200~");

      // A program the script ran left bracketed paste off; this shell's prompt never turns it on.
      const sentinel = submitted.match(/__T3_SETUP_DONE___[a-f0-9]+:/)?.[0];
      yield* emit({
        ...event,
        type: "output",
        data: `\x1b[?2004h\x1b[?2004l\r\n${sentinel}0\r\n$ `,
      });
      const done = yield* completion.pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("999 millis");
      expect(done.pollUnsafe()).toBeDefined();
    }),
  );

  it.effect("ignores line editor state restored from an earlier shell", () =>
    Effect.gen(function* () {
      const { writes, emit } = yield* setup({ history: "old run\r\n% \x1b[?2004h" });
      yield* emit({ ...event, type: "activity", hasRunningSubprocess: true, label: "fnm" });
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.size(writes)).toBe(0);
    }),
  );

  it.effect("forgets a busy startup child when the shell restarts", () =>
    Effect.gen(function* () {
      const { writes, emit } = yield* setup();
      yield* emit({ ...event, type: "activity", hasRunningSubprocess: true, label: "fnm" });
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.size(writes)).toBe(0);
      yield* emit({ ...event, type: "restarted", snapshot: openSnapshot("") });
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
        const { start, listeners, writes, emit, closeCount, isOpen } = yield* makeHarness(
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
        yield* emit({ ...event, type: "output", data: "\r\n% \x1b[?2004h" });
        expect(yield* Queue.size(writes)).toBe(0);
      }),
  );

  it.effect(
    "reports commandWritten=false and unsubscribes all listeners without awaiting completion when the terminal is already exited",
    () =>
      Effect.gen(function* () {
        const { result, writes, emit, listeners, markExitedWithoutEvent } = yield* setup();
        yield* markExitedWithoutEvent;
        yield* emit({ ...event, type: "output", data: "\x1b[?2004h" });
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
        const { result, completion, writes, emit, listeners } = yield* setup(
          beforeShellLookup ? { shell: null } : {},
        );
        if (!beforeShellLookup) {
          yield* emit({ ...event, type: "exited", exitCode: 1, exitSignal: null });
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
  const { writes, outputLines, emit, completion } = yield* setup({ command });
  yield* emit({ ...event, type: "output", data: "\x1b[?2004h" });
  const submitted = yield* Queue.take(writes);
  // Enter becomes a newline at the terminal boundary.
  const shellInput = submitted.replace("\x1b[200~", "").replace("\x1b[201~", "");
  const child = yield* runTestBash(shellInput.replaceAll("\r", "\n"));
  yield* emit({ ...event, type: "output", data: submitted + "\n" });
  yield* emit({ ...event, type: "output", data: child.stdout + child.stderr });
  yield* emit({ ...event, type: "closed" });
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
