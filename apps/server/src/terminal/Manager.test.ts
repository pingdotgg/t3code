import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import {
  DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
  DEFAULT_TERMINAL_ID,
  TERMINAL_BRACKETED_PASTE_START,
  TERMINAL_BRACKETED_PASTE_END,
  TerminalCwdNotFoundError,
  TerminalAttachStreamEvent,
  retainedTerminalHistory,
  terminalSequenceEnd,
  terminalSequenceStateAfter,
  type TerminalWriteInput,
  type TerminalEvent,
  type TerminalOpenInput,
} from "@t3tools/contracts/terminal";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as FfiRs from "ffi-rs";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import { expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as WindowsProcessTable from "../process/windowsProcessTable.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as TerminalManager from "./Manager.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";
import * as LayoutCommandApprovals from "../workspace/LayoutCommandApprovals.ts";
import {
  layerThreadWorktreeRestore,
  makePrepareTerminalLaunch,
  ThreadWorktreeRestore,
} from "../workspace/restoreMissingWorktree.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { layerRealGit } from "../../testkit/ProviderTurnStartFixtures.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import { terminalOutputStream } from "./OutputProtocol.ts";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";

const POWERSHELL_ARGS = [
  "-NoLogo",
  "-NoExit",
  "-Command",
  "[Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new()",
];
const encodeUnknownJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

class FakePtyProcess implements PtyAdapter.PtyProcess {
  readonly writes: Array<string | Buffer> = [];
  readonly resizeCalls: Array<{ cols: number; rows: number }> = [];
  readonly killSignals: Array<string | undefined> = [];
  readonly pid: number;
  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly exitListeners = new Set<(event: PtyAdapter.PtyExitEvent) => void>();
  killed = false;
  onKill: ((signal?: string) => void) | undefined;

  constructor(pid: number) {
    this.pid = pid;
  }

  write(data: string | Buffer): void {
    this.writes.push(data);
  }

  resize(cols: number, rows: number): void {
    this.resizeCalls.push({ cols, rows });
  }

  kill(signal?: string): void {
    this.killed = true;
    this.killSignals.push(signal);
    this.onKill?.(signal);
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

  get exitListenerCount(): number {
    return this.exitListeners.size;
  }

  emitExit(event: PtyAdapter.PtyExitEvent): void {
    for (const listener of this.exitListeners) {
      listener(event);
    }
  }
}

class FakePtyAdapter {
  readonly spawnInputs: PtyAdapter.PtySpawnInput[] = [];
  readonly processes: FakePtyProcess[] = [];
  readonly spawnFailures: Error[] = [];
  private nextPid = 9000;

  constructor(initialPid = 9000) {
    this.nextPid = initialPid;
  }

  spawn(
    input: PtyAdapter.PtySpawnInput,
  ): Effect.Effect<PtyAdapter.PtyProcess, PtyAdapter.PtySpawnError> {
    this.spawnInputs.push(input);
    const failure = this.spawnFailures.shift();
    if (failure) {
      return Effect.fail(
        new PtyAdapter.PtySpawnError({
          adapter: "fake",
          shell: input.shell,
          cause: failure,
        }),
      );
    }
    const process = new FakePtyProcess(this.nextPid++);
    this.processes.push(process);
    return Effect.succeed(process);
  }
}

// Publishes 9 MiB of output, past a stream's 8 MiB budget, while nothing pulls.
const publishPastOutputBudget = (
  manager: TerminalManager.TerminalManager["Service"],
  process: FakePtyProcess,
) =>
  Effect.gen(function* () {
    const published = yield* Deferred.make<void>();
    const unsubscribe = yield* manager.subscribe((event) =>
      event.type === "output" && event.data === "last\n"
        ? Deferred.succeed(published, undefined).pipe(Effect.asVoid)
        : Effect.void,
    );
    for (let index = 0; index < 9; index++) process.emitData("x".repeat(1024 * 1024));
    process.emitData("last\n");
    yield* Deferred.await(published);
    unsubscribe();
  });

// Holds the next spawn, and with it the thread lock, until `release` succeeds.
class GatedPtyAdapter extends FakePtyAdapter {
  gate: {
    readonly spawning: Deferred.Deferred<void>;
    readonly release: Deferred.Deferred<void>;
  } | null = null;

  override spawn(
    input: PtyAdapter.PtySpawnInput,
  ): Effect.Effect<PtyAdapter.PtyProcess, PtyAdapter.PtySpawnError> {
    const gate = this.gate;
    this.gate = null;
    if (!gate) return super.spawn(input);
    return Deferred.succeed(gate.spawning, undefined).pipe(
      Effect.andThen(Deferred.await(gate.release)),
      Effect.andThen(super.spawn(input)),
    );
  }
}

function openInput(overrides: Partial<TerminalOpenInput> = {}): TerminalOpenInput {
  return {
    threadId: "thread-1",
    terminalId: DEFAULT_TERMINAL_ID,
    cwd: process.cwd(),
    cols: 100,
    rows: 24,
    ...overrides,
  };
}

const historyLogPath = (logsDir: string, threadId = "thread-1") =>
  Effect.service(Path.Path).pipe(
    Effect.map(({ join }) => join(logsDir, `terminal_${Base64Url.encode(threadId)}.log`)),
  );

interface CreateManagerOptions {
  shellResolver?: () => string;
  env?: NodeJS.ProcessEnv;
  subprocessInspector?: (terminalPid: number) => Effect.Effect<{
    readonly hasRunningSubprocess: boolean;
    readonly childCommand: string | null;
    readonly processIds: ReadonlyArray<number>;
  }>;
  // `null` reads ps or WMI through the provided ProcessRunner.
  processTable?: Effect.Effect<
    ReadonlyArray<{ readonly pid: number; readonly ppid: number; readonly name: string }>,
    never
  > | null;
  foregroundProcessGroup?: (terminalPid: number) => Effect.Effect<number | null>;
  canonicalInput?: (process: PtyAdapter.PtyProcess) => Effect.Effect<boolean | undefined>;
  subprocessPollIntervalMs?: number;
  processKillGraceMs?: number;
  maxRetainedInactiveSessions?: number;
  historyByteLimit?: number;
  ptyAdapter?: FakePtyAdapter;
  resolveProviderInstanceEnvironment?: Parameters<
    typeof TerminalManager.makeWithOptions
  >[0]["resolveProviderInstanceEnvironment"];
  managedBinaryCacheDir?: string;
  managedBinaryToolsDir?: string;
  browserCommand?: string;
}

interface ManagerFixture {
  readonly baseDir: string;
  readonly logsDir: string;
  readonly ptyAdapter: FakePtyAdapter;
  readonly manager: TerminalManager.TerminalManager["Service"];
  readonly getEvents: Effect.Effect<ReadonlyArray<TerminalEvent>>;
}

const createManager = (
  historyLineLimit = 5,
  options: CreateManagerOptions = {},
): Effect.Effect<
  ManagerFixture,
  PlatformError.PlatformError,
  FileSystem.FileSystem | Path.Path | Scope.Scope | ProcessRunner.ProcessRunner
> =>
  Effect.flatMap(Effect.service(FileSystem.FileSystem), (fs) =>
    Effect.gen(function* () {
      const { join } = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-terminal-" });
      const logsDir = join(baseDir, "userdata", "logs", "terminals");
      const ptyAdapter = options.ptyAdapter ?? new FakePtyAdapter();

      const manager = yield* TerminalManager.makeWithOptions({
        logsDir,
        historyLineLimit,
        ptyAdapter,
        ...(options.historyByteLimit !== undefined
          ? { historyByteLimit: options.historyByteLimit }
          : {}),
        ...(options.shellResolver !== undefined ? { shellResolver: options.shellResolver } : {}),
        ...(options.env !== undefined ? { env: options.env } : {}),
        ...(options.subprocessInspector !== undefined
          ? { subprocessInspector: options.subprocessInspector }
          : {}),
        // Fixture pids can be real host processes (pid 9000 often is on CI); never read the host table.
        ...(options.processTable === null
          ? {}
          : { processTable: options.processTable ?? Effect.succeed([]) }),
        // Fixture pids are not real processes; default to a shell idle at its prompt.
        foregroundProcessGroup: options.foregroundProcessGroup ?? ((pid) => Effect.succeed(pid)),
        ...(options.canonicalInput !== undefined ? { canonicalInput: options.canonicalInput } : {}),
        ...(options.subprocessPollIntervalMs !== undefined
          ? { subprocessPollIntervalMs: options.subprocessPollIntervalMs }
          : {}),
        processKillGraceMs: options.processKillGraceMs ?? 1,
        ...(options.maxRetainedInactiveSessions !== undefined
          ? { maxRetainedInactiveSessions: options.maxRetainedInactiveSessions }
          : {}),
        ...(options.resolveProviderInstanceEnvironment !== undefined
          ? { resolveProviderInstanceEnvironment: options.resolveProviderInstanceEnvironment }
          : {}),
        ...(options.managedBinaryCacheDir === undefined
          ? {}
          : {
              managedBinaryCacheDir: options.managedBinaryCacheDir,
              managedBinaryToolsDir: options.managedBinaryToolsDir,
            }),
        ...(options.browserCommand === undefined ? {} : { browserCommand: options.browserCommand }),
      }).pipe(Effect.provideService(SpawnExecutableResolution, (command) => command));
      const eventsRef = yield* Ref.make<ReadonlyArray<TerminalEvent>>([]);
      const unsubscribe = yield* manager.subscribe((event) =>
        Ref.update(eventsRef, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

      return {
        baseDir,
        logsDir,
        ptyAdapter,
        manager,
        getEvents: Ref.get(eventsRef),
      };
    }),
  );

const layerProjectMetadata = ProjectEnrichmentService.layer.pipe(
  Layer.provide(RepositoryIdentityResolver.layer),
  Layer.provide(ProjectFaviconResolver.layer.pipe(Layer.provide(T3ProjectFileLoader.layer))),
  Layer.provideMerge(WorkspacePaths.layer),
);

const layerProjectServices = RuntimeLayer.layerProjectService.pipe(
  Layer.provide(layerProjectMetadata),
  Layer.provideMerge(ProjectStore.layer),
  Layer.provideMerge(ProjectionStore.layer),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const layerWithHostPlatform = (platform: NodeJS.Platform) =>
  Layer.succeed(HostProcess.Platform, platform);

function retainedHistory(text: string, maxLines: number, maxBytes = Infinity): string {
  const terminated = text.endsWith("\n");
  const lines = text.split("\n");
  if (terminated) lines.pop();
  const retained = lines.slice(Math.max(0, lines.length - maxLines)).join("\n");
  const capped = terminated ? `${retained}\n` : retained;
  const points = Array.from(capped);
  let start = points.length;
  let bytes = 0;
  while (start > 0) {
    const next = Buffer.byteLength(points[start - 1]!);
    if (bytes + next > maxBytes) break;
    bytes += next;
    start -= 1;
  }
  const kept = points.slice(start).join("");
  if (maxLines <= 0 || maxBytes <= 0) return kept;
  // A cut inside a control sequence drops the rest of that sequence too.
  const state = terminalSequenceStateAfter(0, text, 0, text.length - kept.length);
  return kept.slice(terminalSequenceEnd(state, kept));
}

it("preserves line and byte limits across arbitrary chunks, Unicode, ANSI sequences, and clear", () => {
  let randomSeed = 0x20260904;
  const fragments = [
    "",
    "a",
    "\n",
    "\n\n",
    "\r",
    "\r\n",
    "café",
    "名",
    "🚀",
    "\u001b[31m",
    "\u001b[0m",
    "\u001b]8;;url\u0007",
    "\u001b]0;",
    "\u001bP",
    "\u0007",
    "\u001b\\",
    "\ud83d",
    "\ude80",
  ];
  const nextFragment = () => {
    randomSeed = (Math.imul(randomSeed, 1_664_525) + 1_013_904_223) >>> 0;
    return fragments[randomSeed % fragments.length]!;
  };

  for (const maxBytes of [0, 3, 8, 64, Infinity]) {
    for (const maxLines of [0, 1, 3, 5, 5_000]) {
      let full = "before\ninitial\n";
      let expected = retainedHistory(full, maxLines, maxBytes);
      const history = new TerminalManager.BoundedTerminalHistory(
        maxLines,
        "before\ninitial\n",
        maxBytes,
      );
      expect(history.value()).toBe(expected);

      for (let step = 0; step < 300; step += 1) {
        if (step % 73 === 0) {
          history.clear();
          full = "";
          expect(history.value()).toBe("");
        }
        const chunk = nextFragment() + nextFragment();
        history.append(chunk);
        full += chunk;
        expected = retainedHistory(full, maxLines, maxBytes);
        expect(history.value()).toBe(expected);
      }
    }
  }
});

it("resends a stripped query without the controls history already ran", () => {
  const omitted: string[] = [];
  expect(TerminalManager.sanitizeTerminalHistoryChunk("", "a\u001b[6\nnb", omitted)).toEqual({
    visibleText: "a\nb",
    pendingControlSequence: "",
  });
  expect(omitted).toEqual(["\u001b[6n"]);
});

it("stops holding a control sequence that outgrows its limit", () => {
  const limit = DEFAULT_MAX_TERMINAL_BUFFER_BYTES;
  // No final byte for a CSI and no terminator for a string.
  const filler = "0123456789 123\r\n".repeat(64);
  const fed = filler.repeat(Math.ceil(limit / filler.length) + 2);
  // The terminal runs the line breaks inside a CSI while it waits for the final byte.
  const lineBreaks = fed.replaceAll(/[^\r\n]/g, "");
  for (const { name, open, end, history } of [
    { name: "OSC, BEL", open: ["\u001b]0;"], end: ["\u0007"], history: "\u001b\\" },
    {
      name: "OSC, split ST",
      open: ["\u001b]0;"],
      end: ["\u001b", "\\\u001b[31m"],
      history: "\u001b\\\u001b[31m",
    },
    // The last UTF-8 byte of U+20805 is 0x85, NEL, which ends the DCS and replays as ESC E.
    {
      name: "DCS, split code point",
      open: ["\u001bPstuck"],
      end: ["\ud842", "\udc05"],
      history: "\u001b\\\u001bE",
    },
    // The dropped CSI's ESC ended the title, so history ends it too. Its final byte would have
    // made it a query that the replay answers.
    {
      name: "CSI after a title its ESC cuts short",
      open: ["\u001b]0;title", "\u001b["],
      end: ["\n6n"],
      history: `\u001b]0;title\u001b\\${lineBreaks}\n`,
    },
    {
      name: "CSI, ESC",
      open: ["\u001b["],
      end: ["\n\u001b[31m"],
      history: `\u001b\\${lineBreaks}\n\u001b[31m`,
    },
  ]) {
    let held: TerminalManager.PendingHistorySequence = "";
    let visible = "";
    const feed = (data: string) => {
      const sanitized = TerminalManager.sanitizeTerminalHistoryChunk(held, data);
      held = sanitized.pendingControlSequence;
      visible += sanitized.visibleText;
    };

    feed("before\n");
    for (const data of open) feed(data);
    for (let offset = 0; offset < fed.length; offset += filler.length) {
      feed(fed.slice(offset, offset + filler.length));
    }
    expect(held.length, name).toBeLessThanOrEqual(3);

    for (const data of end) feed(data);
    feed("after\n");
    expect(held, name).toBe("");
    expect(visible, name).toBe(`before\n${history}after\n`);
  }

  // Held text of exactly the limit stays held, and a sequence that ends in the chunk where it
  // passes the limit is kept whole.
  for (const atLimit of ["\u001b]".padEnd(limit, "0"), "\u001b[".padEnd(limit, "0")]) {
    expect(TerminalManager.sanitizeTerminalHistoryChunk("", atLimit)).toEqual({
      visibleText: "",
      pendingControlSequence: atLimit,
    });
    const ended = `${atLimit}0${atLimit[1] === "]" ? "\u0007" : "m"}`;
    expect(TerminalManager.sanitizeTerminalHistoryChunk("", ended)).toEqual({
      visibleText: ended,
      pendingControlSequence: "",
    });
  }

  // An escape sequence keeps its first four intermediates, the only ones libghostty reads.
  const escape = '\u001b!"#$';
  expect(TerminalManager.sanitizeTerminalHistoryChunk(escape, "%&")).toEqual({
    visibleText: "",
    pendingControlSequence: escape,
  });
  expect(TerminalManager.sanitizeTerminalHistoryChunk(escape, "%&B")).toEqual({
    visibleText: `${escape}%&B`,
    pendingControlSequence: "",
  });

  // A completed escape sequence stays when another ESC follows it at once.
  for (const kept of ["OLD\u001bc\u001b[31mNEW", "abc\u001b7\u001b[2;5HB\u001b8Z"]) {
    expect(TerminalManager.sanitizeTerminalHistoryChunk("", kept)).toEqual({
      visibleText: kept,
      pendingControlSequence: "",
    });
  }
});

it.layer(
  Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    ProcessRunner.layer.pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  ),
  { excludeTestServices: true },
)("TerminalManager", (it) => {
  it.effect.each([
    { method: "open", location: "managed" },
    { method: "attach", location: "managed" },
    { method: "open", location: "subdirectory" },
    { method: "open", location: "unmanaged" },
    { method: "open", location: "no-worktree" },
  ] as const)(
    "recovers $method with a $location cwd without a cleanup gap",
    ({ method, location }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { manager, ptyAdapter, baseDir } = yield* createManager();
        const cleanupQueued = yield* Deferred.make<Fiber.Fiber<void>>();
        let creations = 0;

        const layerGitOnly = Layer.effect(
          GitWorkflowService.GitWorkflowService,
          Effect.map(GitWorkflowService.GitWorkflowService, (gitWorkflow) =>
            GitWorkflowService.GitWorkflowService.of({
              ...gitWorkflow,
              createWorktree: (input, options) =>
                gitWorkflow.createWorktree(input, options).pipe(
                  Effect.tap(({ worktree }) =>
                    Effect.gen(function* () {
                      creations++;
                      const cleanup = yield* withWorkspaceLease(
                        worktree.path,
                        Effect.sync(() => {
                          assert.equal(ptyAdapter.spawnInputs.length, 1);
                        }),
                      ).pipe(Effect.forkChild({ startImmediately: true }));
                      yield* Deferred.succeed(cleanupQueued, cleanup);
                    }),
                  ),
                ),
            }),
          ),
        ).pipe(
          Layer.provide(GitWorkflowService.layerGitOnly),
          Layer.provide(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProjectConfig.layer))),
          Layer.provideMerge(GitVcsDriver.layer),
          Layer.provideMerge(VcsProcess.layer),
        );
        const layerRestore = layerThreadWorktreeRestore.pipe(
          Layer.provideMerge(
            RuntimeLayer.layerProjectService.pipe(Layer.provide(layerProjectMetadata)),
          ),
          Layer.provideMerge(
            TaskFolders.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  TaskFolderStore.layer,
                  ProjectionStore.layer,
                  LayoutCommandApprovals.layer,
                ),
              ),
              Layer.provide(ManagedPolicy.layerTest()),
            ),
          ),
          Layer.provideMerge(ProjectStore.layer),
          Layer.provideMerge(layerGitOnly),
          Layer.provideMerge(ServerSettings.layerTest()),
          Layer.provideMerge(ServerConfig.layerTest(baseDir, baseDir)),
          Layer.provideMerge(SqlitePersistence.layerMemory),
        );

        yield* Effect.gen(function* () {
          const { worktreesDir } = yield* ServerConfig.ServerConfig;
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const projects = yield* ProjectStore.ProjectStoreV2;
          const workspaceRoot = path.join(baseDir, "repo");
          const worktreePath =
            location === "unmanaged"
              ? path.join(baseDir, "missing")
              : path.join(worktreesDir, "project", "feature");
          const cwd = location === "subdirectory" ? path.join(worktreePath, "src") : worktreePath;

          const git = (gitCwd: string, args: ReadonlyArray<string>) =>
            driver.execute({ operation: "test.terminalWorktreeRestore", cwd: gitCwd, args });
          yield* fs.makeDirectory(path.join(workspaceRoot, "src"), { recursive: true });
          yield* fs.writeFileString(path.join(workspaceRoot, "src", "keep.txt"), "keep\n");
          yield* git(workspaceRoot, ["init", "-b", "main"]);
          yield* git(workspaceRoot, ["config", "user.name", "Test"]);
          yield* git(workspaceRoot, ["config", "user.email", "test@example.com"]);
          yield* git(workspaceRoot, ["add", "."]);
          yield* git(workspaceRoot, ["commit", "-m", "base"]);
          yield* git(workspaceRoot, ["branch", "feature"]);

          const projectId = ProjectId.make("project-1");
          const at = "2026-03-24T00:00:00.000Z";
          yield* projects.apply({
            aggregateKind: "project",
            aggregateId: projectId,
            sequence: 1,
            occurredAt: at,
            eventId: EventId.make(`project:${projectId}`),
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "project.created",
            payload: {
              projectId,
              title: "Workspace",
              workspaceRoot,
              defaultModelSelection: null,
              scripts: [],
              createdAt: at,
              updatedAt: at,
            },
          });

          const prepareLaunch = yield* makePrepareTerminalLaunch(() =>
            Effect.succeed({
              id: ThreadId.make("thread-1"),
              projectId,
              worktreePath: location === "no-worktree" ? null : worktreePath,
              branch: "feature",
            }),
          );
          const { pendingSetup } = yield* ThreadWorktreeRestore;

          const input = openInput({
            cwd,
            worktreePath: location === "subdirectory" ? null : worktreePath,
          });
          const launch = prepareLaunch(input).pipe(
            Effect.flatMap(({ input, recover }) =>
              (method === "attach"
                ? manager.attachStream(input, () => Effect.void).pipe(Effect.asVoid)
                : manager.open(input).pipe(Effect.asVoid)
              ).pipe(Effect.provideService(TerminalManager.TerminalCwdRecovery, recover)),
            ),
          );
          if (location === "unmanaged" || location === "no-worktree") {
            const error = yield* launch.pipe(Effect.flip);
            assert.deepEqual(error, new TerminalCwdNotFoundError({ cwd }));
            assert.equal(creations, 0);
            assert.equal(ptyAdapter.spawnInputs.length, 0);
            return;
          }
          yield* launch;
          yield* Fiber.join(yield* Deferred.await(cleanupQueued));
          assert.equal(creations, 1);
          expect(yield* pendingSetup({ projectId, worktreePath })).toMatchObject({ worktreePath });
          assert.equal(ptyAdapter.spawnInputs.length, 1);
          assert.isTrue(yield* fs.exists(cwd));
        }).pipe(Effect.provide(layerRestore));
      }),
  );

  it.effect("opens while a Git action runs in the same checkout", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { manager, baseDir } = yield* createManager();
      const repoDir = path.join(baseDir, "repo");
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();

      yield* Effect.gen(function* () {
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const workflow = yield* GitWorkflowService.GitWorkflowService;
        const git = (args: ReadonlyArray<string>) =>
          driver.execute({ operation: "test.terminalGitAction", cwd: repoDir, args });
        yield* fs.makeDirectory(repoDir, { recursive: true });
        yield* git(["init", "-b", "main"]);
        yield* git(["config", "user.name", "Test"]);
        yield* git(["config", "user.email", "test@example.com"]);
        yield* fs.writeFileString(path.join(repoDir, "README.md"), "base\n");
        yield* git(["add", "."]);
        yield* git(["commit", "-m", "base"]);
        yield* fs.writeFileString(path.join(repoDir, "change.txt"), "pending\n");

        const cwd = yield* fs.realPath(repoDir);
        const action = yield* workflow
          .runStackedAction(
            { actionId: "action-1", cwd, action: "commit", commitMessage: "test commit" },
            {
              progressReporter: {
                publish: (event) =>
                  event.kind === "action_started"
                    ? Deferred.succeed(started, undefined).pipe(
                        Effect.andThen(Deferred.await(release)),
                      )
                    : Effect.void,
              },
            },
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(started);

        const opened = yield* manager
          .open(openInput({ cwd }))
          .pipe(Effect.timeoutOption("5 seconds"));
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(action);

        assert.isTrue(Option.isSome(opened), "terminal.open waited for the Git action");
      }).pipe(Effect.provide(layerRealGit));
    }),
  );

  it.effect("spawns lazily and reuses running terminal per thread", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const [first, second] = yield* Effect.all(
        [manager.open(openInput()), manager.open(openInput())],
        { concurrency: "unbounded" },
      );
      const third = yield* manager.open(openInput());

      assert.equal(first.threadId, "thread-1");
      assert.equal(first.terminalId, DEFAULT_TERMINAL_ID);
      assert.equal(second.threadId, "thread-1");
      assert.equal(third.threadId, "thread-1");
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
    }),
  );

  it.effect("keeps attach streams live when a terminal id is closed and reopened", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const attachEvents = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const unsubscribe = yield* manager.attachStream(openInput(), (event) =>
        Ref.update(attachEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

      yield* manager.close({
        threadId: "thread-1",
        terminalId: DEFAULT_TERMINAL_ID,
        deleteHistory: true,
      });
      yield* manager.open(openInput());

      const events = yield* Ref.get(attachEvents);
      expect(events.map((event) => event.type)).toEqual(["snapshot", "closed", "snapshot"]);
      expect(
        events.filter((event) => event.type === "snapshot").map((event) => event.snapshot.status),
      ).toEqual(["running", "running"]);
      expect(ptyAdapter.spawnInputs).toHaveLength(2);
    }),
  );

  // Which client owns the shared PTY size is left open by the issue, so this only asserts
  // that every attached renderer is told the grid the PTY actually has.
  it.effect("tells every attached stream the shared PTY size when attaches disagree", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const wideEvents: TerminalAttachStreamEvent[] = [];
      const narrowEvents: TerminalAttachStreamEvent[] = [];
      const stopWide = yield* manager.attachStream(openInput({ cols: 130, rows: 15 }), (event) =>
        Effect.sync(() => {
          wideEvents.push(event);
        }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(stopWide));
      const stopNarrow = yield* manager.attachStream(openInput({ cols: 54, rows: 15 }), (event) =>
        Effect.sync(() => {
          narrowEvents.push(event);
        }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(stopNarrow));

      const spawned = ptyAdapter.spawnInputs[0]!;
      const ptySize = ptyAdapter.processes[0]!.resizeCalls.at(-1) ?? {
        cols: spawned.cols,
        rows: spawned.rows,
      };
      const lastReportedSize = (events: ReadonlyArray<TerminalAttachStreamEvent>) => {
        for (const event of events.toReversed()) {
          const source: Record<string, unknown> =
            event.type === "snapshot" ? event.snapshot : event;
          if (typeof source.cols === "number" && typeof source.rows === "number") {
            return { cols: source.cols, rows: source.rows };
          }
        }
        return null;
      };

      expect({
        wide: lastReportedSize(wideEvents),
        narrow: lastReportedSize(narrowEvents),
      }).toEqual({ wide: ptySize, narrow: ptySize });
    }),
  );

  it.effect("gives the PTY back to the remaining viewer when the narrowest one detaches", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const restored = yield* Deferred.make<void>();
      const stopWide = yield* manager.attachStream(
        openInput({ cols: 130, rows: 15 }),
        (event) =>
          event.type === "activity" && event.cols === 130 && event.rows === 15
            ? Deferred.succeed(restored, undefined).pipe(Effect.asVoid)
            : Effect.void,
        undefined,
        "wide",
      );
      yield* Effect.addFinalizer(() => Effect.sync(stopWide));
      const stopNarrow = yield* manager.attachStream(
        openInput({ cols: 54, rows: 15 }),
        () => Effect.void,
        undefined,
        "narrow",
      );
      const process = ptyAdapter.processes[0]!;

      yield* manager.resize(
        { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID, cols: 80, rows: 12 },
        "narrow",
      );
      // A resize from a client with no attached stream cannot override attached viewers.
      yield* manager.resize({
        threadId: "thread-1",
        terminalId: DEFAULT_TERMINAL_ID,
        cols: 200,
        rows: 50,
      });
      expect(process.resizeCalls.at(-1)).toEqual({ cols: 80, rows: 12 });

      stopNarrow();
      yield* Deferred.await(restored);
      expect(process.resizeCalls.at(-1)).toEqual({ cols: 130, rows: 15 });
    }),
  );

  // Every attached renderer answers the same query; a second DECRQM answer breaks Vim's input.
  it.effect("lets one attached viewer answer terminal queries on a shared PTY", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const attach = (terminalId: string, viewerId: string) =>
        manager.attachStream(openInput({ terminalId }), () => Effect.void, undefined, viewerId);
      const stopFirst = yield* attach(DEFAULT_TERMINAL_ID, "first");
      const stopSecond = yield* attach(DEFAULT_TERMINAL_ID, "second");
      const stopOther = yield* attach("other", "second");
      yield* Effect.addFinalizer(() => Effect.sync(() => (stopSecond(), stopOther())));
      const [shared, other] = ptyAdapter.processes;
      const modeReply = "\x1b[?12;2$y";
      const write = (terminalId: string, viewerId: string, data: string, reply?: boolean) =>
        manager.write(
          { threadId: "thread-1", terminalId, data, ...(reply ? { reply } : {}) },
          viewerId,
        );

      yield* write(DEFAULT_TERMINAL_ID, "first", modeReply, true);
      yield* write(DEFAULT_TERMINAL_ID, "second", modeReply, true);
      yield* write(DEFAULT_TERMINAL_ID, "second", "iHELLO");
      yield* write("other", "second", modeReply, true);
      expect(shared!.writes).toEqual([modeReply, "iHELLO"]);
      expect(other!.writes).toEqual([modeReply]);

      stopFirst();
      yield* write(DEFAULT_TERMINAL_ID, "first", modeReply, true);
      yield* write(DEFAULT_TERMINAL_ID, "second", modeReply, true);
      yield* write(DEFAULT_TERMINAL_ID, "first", modeReply, true);
      expect(shared!.writes).toEqual([modeReply, "iHELLO", modeReply]);
    }),
  );

  it.effect.each(["complete", "abort", "timeout", "close"] as const)(
    "releases pending terminal input after paste %s",
    (interruption) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        yield* manager.open(openInput());
        const target = { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID };
        const process = ptyAdapter.processes[0]!;
        process.onKill = () => process.emitExit({ exitCode: 0, signal: 0 });
        const endPrefix = TERMINAL_BRACKETED_PASTE_END.slice(0, -1);
        const endSuffix = TERMINAL_BRACKETED_PASTE_END.slice(-1);
        const begin = TERMINAL_BRACKETED_PASTE_START + "partial";
        const writePaste = (data: string, bracketedPaste: TerminalWriteInput["bracketedPaste"]) =>
          manager.write({ ...target, data, ...(bracketedPaste && { bracketedPaste }) }, "paste");
        yield* writePaste(begin, "start");
        const pending = yield* manager
          .write({ ...target, data: "next" }, "typing")
          .pipe(Effect.forkScoped({ startImmediately: true }));
        expect(process.writes).toEqual([begin]);

        if (interruption === "complete") {
          const badEnd = yield* writePaste("incomplete end", "end").pipe(Effect.flip);
          expect(badEnd._tag).toBe("TerminalWriteError");
          expect(process.writes).toEqual([begin]);
          yield* writePaste(endPrefix, "continue");
          yield* writePaste(endSuffix, "end");
        } else if (interruption === "abort") {
          yield* writePaste(TERMINAL_BRACKETED_PASTE_END, "abort");
        } else if (interruption === "timeout") {
          yield* TestClock.adjust("15 seconds");
        } else {
          yield* manager.close(target);
          yield* manager.open(openInput());
          const reopened = ptyAdapter.processes[1]!;
          reopened.onKill = () => reopened.emitExit({ exitCode: 0, signal: 0 });
          expect(reopened.writes).toEqual([]);
        }
        if (interruption === "close") {
          const error = yield* Fiber.join(pending).pipe(Effect.flip);
          expect(error._tag).toBe("TerminalNotRunningError");
          expect(process.writes).toEqual([begin]);
          expect(ptyAdapter.processes[1]!.writes).toEqual([]);
        } else {
          yield* Fiber.join(pending);
          expect(process.writes).toEqual(
            interruption === "complete"
              ? [begin, endPrefix, endSuffix, "next"]
              : [begin, TERMINAL_BRACKETED_PASTE_END, "next"],
          );
        }
        const lateEnd = yield* writePaste(TERMINAL_BRACKETED_PASTE_END, "end").pipe(Effect.exit);
        expect(Exit.isFailure(lateEnd)).toBe(true);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["end", "abort", "timeout"] as const)(
    "releases input after a plain split write ends by %s without adding a bracket",
    (finish) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        yield* manager.open(openInput());
        const target = { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID };
        const process = ptyAdapter.processes[0]!;
        process.onKill = () => process.emitExit({ exitCode: 0, signal: 0 });
        yield* manager.write({ ...target, data: "first", plainWrite: "start" }, "paste");
        const pending = yield* manager
          .write({ ...target, data: "typing" }, "other")
          .pipe(Effect.forkScoped({ startImmediately: true }));
        expect(process.writes).toEqual(["first"]);
        if (finish === "timeout") {
          yield* TestClock.adjust("15 seconds");
        } else {
          yield* manager.write(
            { ...target, data: finish === "end" ? "last" : "", plainWrite: finish },
            "paste",
          );
        }
        yield* Fiber.join(pending);
        expect(process.writes).toEqual(
          finish === "end" ? ["first", "last", "typing"] : ["first", "typing"],
        );
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("checks permission for a write after a pending paste finishes", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const target = { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID };
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      process.onKill = () => process.emitExit({ exitCode: 0, signal: 0 });
      yield* manager.write({ ...target, data: "first", plainWrite: "start" }, "paste");
      let permitted = true;
      const canWrite = Effect.sync(() => permitted);
      const pending = yield* manager
        .writeAuthorized({ ...target, data: "guarded" }, canWrite)
        .pipe(Effect.forkScoped({ startImmediately: true }));
      expect(process.writes).toEqual(["first"]);

      permitted = false;
      yield* manager.write({ ...target, data: "last", plainWrite: "end" }, "paste");

      expect(yield* Fiber.join(pending)).toBe(false);
      expect(process.writes).toEqual(["first", "last"]);

      permitted = true;
      expect(yield* manager.writeAuthorized({ ...target, data: "guarded" }, canWrite)).toBe(true);
      expect(process.writes).toEqual(["first", "last", "guarded"]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["raw", "close", "deadline"] as const)(
    "holds a new shell's overlong command until its terminal leaves canonical mode (%s)",
    (outcome) =>
      Effect.gen(function* () {
        const probes = yield* Queue.unbounded<Deferred.Deferred<boolean>>();
        const { manager, ptyAdapter } = yield* createManager(5, {
          canonicalInput: () =>
            Effect.gen(function* () {
              const probe = yield* Deferred.make<boolean>();
              yield* Queue.offer(probes, probe);
              return yield* Deferred.await(probe);
            }),
        });
        yield* manager.open(openInput());
        const target = { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID };
        const process = ptyAdapter.processes[0]!;
        process.onKill = () => process.emitExit({ exitCode: 0, signal: 0 });
        const answerProbe = (canonical: boolean) =>
          Queue.take(probes).pipe(Effect.flatMap((probe) => Deferred.succeed(probe, canonical)));
        const first = `echo ${"x".repeat(5_000)}\r`;
        const second = `echo ${"y".repeat(5_000)}\r`;

        const pending = yield* Effect.all(
          [manager.write({ ...target, data: first }), manager.write({ ...target, data: second })],
          { concurrency: "unbounded" },
        ).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* answerProbe(true);
        process.emitData("Starting shell\n");
        yield* TestClock.adjust("250 millis");
        yield* answerProbe(true);
        yield* TestClock.adjust("10 seconds");
        yield* answerProbe(true);
        yield* manager.write({ ...target, data: "y\r" });
        expect(process.writes).toEqual(["y\r"]);

        if (outcome === "close") {
          yield* manager.close(target);
          const error = yield* Fiber.join(pending).pipe(Effect.flip);
          expect(error._tag).toBe("TerminalNotRunningError");
          expect(process.writes).toEqual(["y\r"]);
          return;
        }
        if (outcome === "deadline") {
          // A shell with no line editor never reads raw: the write fails rather than being cut.
          yield* TestClock.adjust("60 seconds");
          const error = yield* Fiber.join(pending).pipe(Effect.flip);
          expect(error._tag).toBe("TerminalWriteError");
          expect(process.writes).toEqual(["y\r"]);
          // The probe cut off at the deadline was the last one.
          yield* Queue.take(probes);
          yield* TestClock.adjust("10 seconds");
          expect(yield* Queue.size(probes)).toBe(0);
          return;
        }
        process.emitData("$ ");
        yield* TestClock.adjust("250 millis");
        yield* answerProbe(false);
        yield* Fiber.join(pending);
        expect(process.writes).toEqual(["y\r", first, second]);
        // Past startup, a program reading canonical input gets what it is sent.
        yield* manager.write({ ...target, data: first });
        expect(process.writes).toEqual(["y\r", first, second, first]);
        expect(yield* Queue.size(probes)).toBe(0);
      }).pipe(Effect.provide([TestClock.layer(), layerWithHostPlatform("linux")])),
  );

  it.effect("resumed attaches after close never respawn until the terminal is reopened", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      yield* manager.close({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID });

      const attachEvents = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const unsubscribe = yield* manager.attachStream(
        { ...openInput(), restartIfNotRunning: true, resume: true },
        (event) => Ref.update(attachEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      expect((yield* Ref.get(attachEvents)).map((event) => event.type)).toEqual(["closed"]);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);

      yield* manager.open(openInput());
      const events = yield* Ref.get(attachEvents);
      expect(events.map((event) => event.type)).toEqual(["closed", "snapshot"]);
      expect(ptyAdapter.spawnInputs).toHaveLength(2);
    }),
  );

  it.effect("resumed attaches leave exited and evicted terminals stopped", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        maxRetainedInactiveSessions: 1,
      });
      const exited = yield* Deferred.make<void>();
      const unsubscribeEvents = yield* manager.subscribe((event) =>
        event.type === "exited"
          ? Deferred.succeed(exited, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribeEvents));
      yield* manager.open(openInput());
      ptyAdapter.processes[0]?.emitExit({ exitCode: 0, signal: 0 });
      yield* Deferred.await(exited);

      const attachEvents = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const unsubscribe = yield* manager.attachStream(
        { ...openInput(), restartIfNotRunning: true, resume: true },
        (event) => Ref.update(attachEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      expect(yield* Ref.get(attachEvents)).toEqual([
        { type: "snapshot", snapshot: expect.objectContaining({ status: "exited" }) },
      ]);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);

      // A failed startup adds a second inactive session before the next resumed attach.
      ptyAdapter.spawnFailures.push(new Error("forkpty(3) failed."));
      expect((yield* manager.open(openInput({ threadId: "thread-2" }))).status).toBe("error");
      const unsubscribeEvicted = yield* manager.attachStream(
        { ...openInput(), restartIfNotRunning: true, resume: true },
        (event) => Ref.update(attachEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribeEvicted));
      expect((yield* Ref.get(attachEvents)).map((event) => event.type)).toEqual([
        "snapshot",
        "closed",
      ]);
      expect(ptyAdapter.spawnInputs).toHaveLength(2);
    }),
  );

  it.effect("resumed attaches recreate terminals this server has never seen", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const attachEvents = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const unsubscribe = yield* manager.attachStream({ ...openInput(), resume: true }, (event) =>
        Ref.update(attachEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      expect(yield* Ref.get(attachEvents)).toEqual([
        { type: "snapshot", snapshot: expect.objectContaining({ status: "running" }) },
      ]);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
    }),
  );

  const readFileString = (filePath: string) =>
    Effect.flatMap(Effect.service(FileSystem.FileSystem), (fs) => fs.readFileString(filePath));

  it.effect("rejects conditional paste chunks when the process has gone", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const input = openInput();
      const original = yield* manager.open(input);
      if (original.pid === null) throw new Error("Expected a running terminal");
      expect(original.supportsConditionalWrites).toBe(true);
      const pasteChunk = {
        threadId: input.threadId,
        terminalId: original.terminalId,
        data: "\x1b[200~paste",
        expectedPid: original.pid,
      };
      yield* manager.write(pasteChunk);
      yield* manager.close({ threadId: input.threadId, terminalId: original.terminalId });
      expect(yield* manager.write(pasteChunk).pipe(Effect.flip)).toMatchObject({
        _tag: "TerminalProcessChangedError",
      });
      yield* manager.open(input);
      expect(yield* manager.write(pasteChunk).pipe(Effect.flip)).toMatchObject({
        _tag: "TerminalProcessChangedError",
      });
      yield* manager.write({
        threadId: input.threadId,
        terminalId: original.terminalId,
        data: "after",
      });
      expect(ptyAdapter.processes.map(({ writes }) => writes)).toEqual([
        [pasteChunk.data],
        ["after"],
      ]);
    }),
  );

  it.effect("supports multiple terminals per thread independently", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput({ terminalId: "default" }));
      yield* manager.open(openInput({ terminalId: "term-2" }));

      const first = ptyAdapter.processes[0];
      const second = ptyAdapter.processes[1];
      expect(first).toBeDefined();
      expect(second).toBeDefined();
      if (!first || !second) return;

      yield* manager.write({ threadId: "thread-1", terminalId: "default", data: "pwd\n" });
      yield* manager.write({ threadId: "thread-1", terminalId: "term-2", data: "ls\n" });
      yield* manager.write({
        threadId: "thread-1",
        terminalId: "term-2",
        data: "\x1b[M \x80(",
        binary: true,
      });

      expect(first.writes).toEqual(["pwd\n"]);
      expect(second.writes).toEqual(["ls\n", Buffer.from([0x1b, 0x5b, 0x4d, 0x20, 0x80, 0x28])]);
      expect(ptyAdapter.spawnInputs).toHaveLength(2);
    }),
  );

  it.effect(
    "closes idle shells and opted-in actions on settlement without stopping other commands",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager(5, {
          processTable: Effect.succeed([
            { pid: 9000, ppid: 1, name: "zsh" },
            { pid: 100, ppid: 9000, name: "zsh" },
            { pid: 9001, ppid: 1, name: "zsh" },
            { pid: 200, ppid: 9001, name: "node" },
            { pid: 9002, ppid: 1, name: "zsh" },
            { pid: 300, ppid: 9002, name: "zsh" },
            { pid: 301, ppid: 300, name: "sleep" },
            { pid: 9003, ppid: 1, name: "zsh" },
            { pid: 9004, ppid: 1, name: "zsh" },
            { pid: 400, ppid: 9004, name: "node" },
          ]),
        }).pipe(Effect.provide(layerWithHostPlatform("linux")));
        yield* manager.open(openInput({ terminalId: "idle" }));
        yield* manager.open(openInput({ terminalId: "dev-server" }));
        yield* manager.open(openInput({ terminalId: "subshell" }));
        yield* manager.open(openInput({ threadId: "thread-2", stopOnSettle: true }));
        yield* manager.open(openInput({ terminalId: "managed-dev", stopOnSettle: true }));

        yield* manager.closeIdle({ threadId: "thread-1" });

        expect(ptyAdapter.processes.map((process) => process.killed)).toEqual([
          true,
          false,
          false,
          false,
          false,
        ]);
        yield* manager.open(openInput({ terminalId: "managed-dev", stopOnSettle: false }));
        yield* manager.closeOnSettle({ threadId: "thread-1" });
        expect(ptyAdapter.processes[4]?.killed).toBe(false);
        yield* manager.open(openInput({ terminalId: "managed-dev", stopOnSettle: true }));
        yield* manager.closeOnSettle({ threadId: "thread-1" });
        expect(ptyAdapter.processes.map((process) => process.killed)).toEqual([
          true,
          false,
          false,
          false,
          true,
        ]);
      }),
  );

  it.effect("reports whether any terminal session for a thread has an active subprocess", () =>
    Effect.gen(function* () {
      const { manager } = yield* createManager(5, {
        processTable: Effect.succeed([
          { pid: 9000, ppid: 1, name: "zsh" },
          { pid: 100, ppid: 9000, name: "zsh" },
          { pid: 9001, ppid: 1, name: "zsh" },
          { pid: 200, ppid: 9001, name: "node" },
          { pid: 9002, ppid: 1, name: "zsh" },
          { pid: 300, ppid: 9002, name: "node" },
        ]),
      }).pipe(Effect.provide(layerWithHostPlatform("linux")));
      yield* manager.open(openInput({ terminalId: "idle", threadId: "thread-idle" }));
      yield* manager.open(openInput({ terminalId: "dev-server", threadId: "thread-active" }));
      yield* manager.open(
        openInput({ terminalId: "managed-dev", threadId: "thread-managed", stopOnSettle: true }),
      );

      expect(yield* manager.hasActiveSubprocess({ threadId: "thread-none" })).toBe(false);
      expect(yield* manager.hasActiveSubprocess({ threadId: "thread-managed" })).toBe(false);
      expect(yield* manager.hasActiveSubprocess({ threadId: "thread-idle" })).toBe(false);
      expect(yield* manager.hasActiveSubprocess({ threadId: "thread-active" })).toBe(true);
    }),
  );

  it.effect.each([
    ["linux", ["SIGHUP", "SIGTERM"]],
    ["win32", ["SIGTERM"]],
  ] as const)("closing a %s terminal hangs up the shell's jobs", ([platform, signals]) =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5).pipe(
        Effect.provide(layerWithHostPlatform(platform)),
      );
      yield* manager.open(openInput());
      const shell = ptyAdapter.processes[0]!;
      const terminated = yield* Deferred.make<void>();
      shell.onKill = (signal) => {
        if (signal === "SIGTERM") Deferred.doneUnsafe(terminated, Effect.void);
      };

      yield* manager.close({ threadId: "thread-1" });
      yield* Deferred.await(terminated);

      expect(shell.killSignals).toEqual(signals);
      shell.emitExit({ exitCode: 0, signal: 0 });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps a shell with a childless shell-named foreground job running on settle", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        shellResolver: () => "/bin/bash",
        processTable: Effect.succeed([
          { pid: 9000, ppid: 1, name: "bash" },
          { pid: 100, ppid: 9000, name: "bash" },
        ]),
        foregroundProcessGroup: () => Effect.succeed(100),
      }).pipe(Effect.provide(layerWithHostPlatform("linux")));
      yield* manager.open(openInput());

      yield* manager.closeOnSettle({ threadId: "thread-1" });

      expect(ptyAdapter.processes[0]?.killed).toBe(false);
    }),
  );

  it.effect("keeps a nested PowerShell running when its thread settles", () =>
    Effect.gen(function* () {
      const { manager } = yield* createManager(5, {
        shellResolver: () => "powershell.exe",
        processTable: Effect.succeed([
          { pid: 9000, ppid: 1, name: "powershell.exe" },
          { pid: 100, ppid: 9000, name: "powershell.exe" },
        ]),
      }).pipe(Effect.provide(layerWithHostPlatform("win32")));
      const input = openInput();
      yield* manager.open(input);

      yield* manager.closeOnSettle({ threadId: input.threadId });

      expect((yield* manager.listMetadata).map((terminal) => terminal.status)).toEqual(["running"]);
    }),
  );

  it.effect("backs off polling a steady command and still sees it exit within five seconds", () =>
    Effect.gen(function* () {
      const shell = { pid: 9000, ppid: 1, name: "zsh" };
      let table = [shell, { pid: 200, ppid: 9000, name: "node" }];
      let queries = 0;
      const { manager, ptyAdapter, getEvents } = yield* createManager(5, {
        subprocessPollIntervalMs: 1_000,
        processKillGraceMs: 0,
        processTable: Effect.sync(() => {
          queries += 1;
          return table;
        }),
      }).pipe(Effect.provide(layerWithHostPlatform("linux")));
      const activity = Effect.map(getEvents, (events) =>
        events.flatMap((event) =>
          event.type === "activity" ? [event.hasRunningSubprocess ? event.label : null] : [],
        ),
      );
      yield* manager.open(openInput());

      yield* TestClock.adjust("10 minutes");
      expect(yield* activity).toEqual(["node"]);
      expect(queries).toBeGreaterThanOrEqual(115);
      expect(queries).toBeLessThanOrEqual(125);

      table = [...table, { pid: 201, ppid: 200, name: "esbuild" }];
      ptyAdapter.processes[0]!.emitData("rebuilt\r\n");
      queries = 0;
      yield* TestClock.adjust("1 second");
      expect(queries).toBe(1);

      yield* TestClock.adjust("1 minute");
      table = [shell];
      yield* TestClock.adjust("5 seconds");
      expect(yield* activity).toEqual(["node", null]);
      yield* manager.close({ threadId: "thread-1" });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  const nativeWindowsHost =
    HostProcess.Platform.defaultValue() === "win32" &&
    ["x64", "arm64"].includes(HostProcess.Architecture.defaultValue());

  it.effect.skipIf(!nativeWindowsHost)(
    "reads the Windows process table via FFI without spawning PowerShell",
    () =>
      Effect.gen(function* () {
        const processes = yield* WindowsProcessTable.readWindowsProcessTableNative();
        expect(processes).not.toBeNull();
        const self = processes!.find((entry) => entry.pid === process.pid);
        expect(self).toBeDefined();
        expect(self?.ppid).toBe(process.ppid);
        expect(self?.name.toLowerCase()).toBe(process.execPath.split(/[\\/]/).pop()!.toLowerCase());

        let runnerCalls = 0;
        const { manager } = yield* createManager(5, {
          processTable: null,
          ptyAdapter: new FakePtyAdapter(process.ppid),
          subprocessPollIntervalMs: 60_000,
        }).pipe(
          Effect.provideService(ProcessRunner.ProcessRunner, {
            run: () =>
              Effect.sync(() => {
                runnerCalls += 1;
                throw new Error("native FFI is available; PowerShell must not run");
              }),
          }),
          Effect.provide(layerWithHostPlatform("win32")),
        );
        yield* manager.open(openInput());
        // `process.pid` is a live child of `process.ppid`, so native enumeration must detect it.
        expect(yield* manager.hasActiveSubprocess({ threadId: "thread-1" })).toBe(true);
        expect(runnerCalls).toBe(0);
        yield* manager.close({ threadId: "thread-1" });
      }),
  );

  it.effect("falls back to PowerShell when the native Windows process walk fails midway", () =>
    Effect.gen(function* () {
      // The walk yields the shell, then fails with ERROR_ACCESS_DENIED before reaching its child.
      function fakeLoad<
        T extends FfiRs.FieldType,
        E = undefined,
        R extends boolean | undefined = undefined,
      >(call: FfiRs.FFIParams<T, E, R>): ReturnType<typeof FfiRs.load<T, E, R>>;
      function fakeLoad(
        call: FfiRs.FFIParams<FfiRs.FieldType, boolean | undefined, boolean | undefined>,
      ): bigint | number | { value: number; errnoCode: number; errnoMessage: string } {
        const result = (value: number, errnoCode: number) =>
          call.errno ? { value, errnoCode, errnoMessage: "" } : value;
        if (call.funcName === "CreateToolhelp32Snapshot") return 1n;
        if (call.funcName === "Process32FirstW") {
          const entry = call.paramsValue[1];
          if (Buffer.isBuffer(entry)) {
            entry.writeUInt32LE(9000, 8);
            entry.writeUInt32LE(1, 32);
            entry.write("pwsh.exe\0", 44, "utf16le");
          }
          return result(1, 0);
        }
        if (call.funcName === "Process32NextW") return result(0, 5);
        return 1;
      }
      const binding: typeof FfiRs = { ...FfiRs, load: fakeLoad };
      let runnerCalls = 0;
      const { manager } = yield* createManager(5, {
        processTable: null,
        subprocessPollIntervalMs: 60_000,
      }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: () =>
            Effect.sync(() => {
              runnerCalls += 1;
              return {
                stdout: "100|9000|node.exe\n",
                stderr: "",
                code: ChildProcessSpawner.ExitCode(0),
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              };
            }),
        }),
        Effect.provide(layerWithHostPlatform("win32")),
      );
      yield* manager.open(openInput());
      // The process table is read in the caller's context, as in production.
      const busy = yield* manager
        .hasActiveSubprocess({ threadId: "thread-1" })
        .pipe(
          Effect.provideService(WindowsProcessTable.NativeBinding, binding),
          Effect.provideService(HostProcess.Architecture, "x64"),
          Effect.provide(layerWithHostPlatform("win32")),
        );
      expect(busy).toBe(true);
      expect(runnerCalls).toBe(1);
      yield* manager.close({ threadId: "thread-1" });
    }),
  );

  it.effect("bounds closeIdle's linux query so other operations on the thread still run", () =>
    Effect.gen(function* () {
      const budgetMs = 1_000;
      const started = yield* Deferred.make<void>();
      const queries: Array<{ start: number; end?: number }> = [];
      const runner: ProcessRunner.ProcessRunner["Service"] = {
        run: (input) =>
          Effect.gen(function* () {
            const query: { start: number; end?: number } = {
              start: yield* Clock.currentTimeMillis,
            };
            queries.push(query);
            yield* Deferred.succeed(started, undefined);
            yield* Effect.never.pipe(Effect.timeoutOption(input.timeout ?? "1 hour"));
            query.end = yield* Clock.currentTimeMillis;
            return {
              stdout: "",
              stderr: "",
              code: null,
              timedOut: true,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            };
          }),
      };
      const { manager, ptyAdapter } = yield* createManager(5, {
        processTable: null,
        subprocessPollIntervalMs: 1_000,
        processKillGraceMs: 0,
      }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, runner),
        Effect.provide(layerWithHostPlatform("linux")),
      );
      yield* manager.open(openInput());

      const closing = yield* manager
        .closeIdle({ threadId: "thread-1" })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(started);
      const resizing = yield* manager
        .resize({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID, cols: 80, rows: 30 })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust(Duration.millis(budgetMs));

      expect(closing.pollUnsafe()).toBeDefined();
      expect(resizing.pollUnsafe()).toBeDefined();
      expect(queries[0]!.end! - queries[0]!.start).toBe(budgetMs);
      expect(ptyAdapter.processes[0]!.resizeCalls).toEqual([{ cols: 80, rows: 30 }]);
      expect(ptyAdapter.processes[0]!.killed).toBe(false);
      yield* manager.close({ threadId: "thread-1" });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "closes a successful zsh setup shell whose prompt redraw ends in a separate write",
    () =>
      Effect.gen(function* () {
        const firstWrite = "\r\x1b[0m\x1b[27m\x1b[24m\x1b[J% \x1b[K";
        const lastWrite = "\x1b[?1h\x1b=\x1b[?2004h";
        // An idle check that starts before the last write sees it arrive during the check.
        let duringCheck: Effect.Effect<void> = Effect.void;
        const { manager, ptyAdapter, baseDir } = yield* createManager(5, {
          shellResolver: () => "/bin/zsh",
          subprocessPollIntervalMs: 60_000,
          subprocessInspector: () =>
            Effect.suspend(() => duringCheck).pipe(
              Effect.as({ hasRunningSubprocess: false, childCommand: null, processIds: [] }),
            ),
        }).pipe(Effect.provide(layerWithHostPlatform("linux")));
        const written = yield* Deferred.make<void>();
        const redrawSeen = yield* Deferred.make<void>();
        const unsubscribe = yield* manager.subscribe((event) =>
          event.type === "output" && event.data === lastWrite
            ? Deferred.succeed(redrawSeen, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        const runnerContext = yield* Layer.build(
          Layer.mergeAll(
            Layer.succeed(
              TerminalManager.TerminalManager,
              TerminalManager.TerminalManager.of({
                ...manager,
                write: (input) =>
                  manager.write(input).pipe(Effect.tap(() => Deferred.succeed(written, undefined))),
              }),
            ),
            layerProjectServices.pipe(
              Layer.provide(GitVcsDriver.layer.pipe(Layer.provide(VcsProcess.layer))),
              Layer.provide(ServerSettings.layerTest()),
              Layer.provide(ServerConfig.layerTest(baseDir, baseDir)),
            ),
            ServerSettings.layerTest(),
          ),
        );
        const runner = yield* ProjectSetupScriptRunner.make.pipe(
          Effect.provideContext(runnerContext),
        );
        const result = yield* runner.runForThread({
          threadId: "thread-1",
          worktreePath: baseDir,
          project: {
            id: ProjectId.make("project-setup"),
            workspaceRoot: baseDir,
            scripts: [
              {
                id: "setup",
                name: "Setup",
                command: "echo setup-ready",
                icon: "play",
                runOnWorktreeCreate: true,
              },
            ],
          },
          observeCompletion: {},
        });
        if (result.status !== "started" || !result.completion) {
          return yield* Effect.die("setup did not start an observed run");
        }
        const shell = ptyAdapter.processes[0]!;
        const killed = yield* Deferred.make<void>();
        shell.onKill = () => {
          shell.emitExit({ exitCode: 0, signal: 0 });
          Deferred.doneUnsafe(killed, Effect.void);
        };
        shell.emitData(`${firstWrite}${lastWrite}`);
        yield* Deferred.await(written);
        const sentinel = String(shell.writes[0]).match(/__T3_SETUP_DONE___[a-f0-9]+:/)?.[0];
        let redrawEnded = false;
        const endRedraw = Effect.suspend(() => {
          if (redrawEnded) return Effect.void;
          redrawEnded = true;
          shell.emitData(lastWrite);
          return Deferred.await(redrawSeen);
        });
        duringCheck = endRedraw;
        shell.emitData(`\x1b[?2004l\r\n\r\n${sentinel}0\r\n`);
        shell.emitData(firstWrite);
        const done = yield* result.completion.pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("500 millis");
        yield* endRedraw;

        expect(yield* Fiber.join(done)).toMatchObject({ exitCode: 0 });
        yield* Deferred.await(killed);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("does not start a trace span for each output chunk", () =>
    Effect.gen(function* () {
      let spans = 0;
      const tracer = Tracer.make({
        span(options) {
          spans++;
          return new Tracer.NativeSpan(options);
        },
      });
      const { manager, ptyAdapter } = yield* createManager(5, { processKillGraceMs: 0 }).pipe(
        Effect.provideService(Tracer.Tracer, tracer),
      );
      const outputs = yield* Queue.unbounded<void>();
      const unsubscribe = yield* manager.subscribe((event) =>
        event.type === "output" ? Queue.offer(outputs, undefined).pipe(Effect.asVoid) : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;

      const chunks = 50;
      const before = spans;
      for (let index = 0; index < chunks; index++) {
        process.emitData(`line ${index}\n`);
        yield* Queue.take(outputs);
      }

      expect(spans - before).toBeLessThan(chunks);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("caps incrementally appended history without losing partial or empty lines", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(3);
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;

      process.emitData("line1\n");
      process.emitData("\n");
      process.emitData("line3");
      process.emitData("-continued\nline4");
      yield* manager.close({ threadId: "thread-1" });

      const reopened = yield* manager.open(openInput());
      expect(reopened.history).toBe("\nline3-continued\nline4");
    }),
  );

  it.effect("bounds persisted and attached history without truncating live output", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, logsDir } = yield* createManager(5, { historyByteLimit: 10 });
      const attachEvents = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const unsubscribe = yield* manager.attachStream(openInput(), (event) =>
        Ref.update(attachEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      const writes = ["a".repeat(32), "😀\rEND"];
      const process = ptyAdapter.processes[0]!;
      for (const text of writes) process.emitData(text);
      yield* manager.close({ threadId: "thread-1" });
      expect(yield* readFileString(yield* historyLogPath(logsDir))).toBe("aa😀\rEND");

      const reopened = yield* manager.open(openInput());
      const events = yield* Ref.get(attachEvents);
      expect(events.filter((event) => event.type === "output").map((event) => event.data)).toEqual(
        writes,
      );
      const snapshot = events.filter((event) => event.type === "snapshot").at(-1)?.snapshot;
      expect(snapshot?.history).toBe("aa😀\rEND");
      expect(snapshot?.sequence).toBe(reopened.sequence);
    }),
  );

  it.effect("clears a terminal that keeps printing while its history is saved", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      let printWhileSaving = Effect.void;
      const printing = FileSystem.FileSystem.of({
        ...fs,
        writeFileString: (filePath, data, options) =>
          printWhileSaving.pipe(Effect.andThen(fs.writeFileString(filePath, data, options))),
      });
      const { manager, ptyAdapter, getEvents } = yield* createManager().pipe(
        Effect.provideService(FileSystem.FileSystem, printing),
      );
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      // Each save sees fresh output, so the history worker never goes idle.
      printWhileSaving = Effect.gen(function* () {
        const printed = yield* Deferred.make<void>();
        const unsubscribe = yield* manager.subscribe((event) =>
          event.type === "output" ? Deferred.succeed(printed, undefined) : Effect.void,
        );
        process.emitData("tick\n");
        yield* Deferred.await(printed);
        unsubscribe();
      });

      yield* manager.clear({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID });

      expect((yield* getEvents).map((event) => event.type)).toContain("cleared");
    }),
  );

  it.effect("persists small terminal updates without rewriting the retained history", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const writes = yield* Queue.unbounded<number>();
      const maxBytes = 64 * 1024;
      const { manager, ptyAdapter, logsDir } = yield* createManager(5_000, {
        historyByteLimit: maxBytes,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          writeFileString: (path, data, options) =>
            fs
              .writeFileString(path, data, options)
              .pipe(
                Effect.tap(() =>
                  data.length > 0 ? Queue.offer(writes, Buffer.byteLength(data)) : Effect.void,
                ),
              ),
        }),
      );
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      process.emitData("a".repeat(maxBytes));
      let written = yield* Queue.take(writes);
      for (let index = 0; index < 16; index += 1) {
        process.emitData("b".repeat(1024));
        written += yield* Queue.take(writes);
      }
      expect(written).toBeLessThan(maxBytes * 2);
      const expected = "a".repeat(maxBytes - 16 * 1024) + "b".repeat(16 * 1024);
      const persisted = yield* fs.readFileString(yield* historyLogPath(logsDir));
      expect(Buffer.byteLength(persisted)).toBe(maxBytes + 16 * 1024);
      for (const failure of [undefined, "write", "rename"] as const) {
        let failed = false;
        const fail = () => {
          failed = true;
          return Effect.fail(
            PlatformError.systemError({
              _tag: "Unknown",
              module: "FileSystem",
              method: failure === "write" ? "writeFileString" : "rename",
              cause: { code: "ENOSPC" },
            }),
          );
        };
        const recovered = yield* createManager(5_000, { historyByteLimit: maxBytes }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            writeFileString: (file, data, options) =>
              failure === "write" && !failed && data === expected
                ? fs.writeFileString(file, "partial", options).pipe(Effect.andThen(fail))
                : fs.writeFileString(file, data, options),
            rename: (from, to) => (failure === "rename" && !failed ? fail() : fs.rename(from, to)),
          }),
        );
        const recoveredPath = yield* historyLogPath(recovered.logsDir);
        yield* fs.makeDirectory(recovered.logsDir, { recursive: true });
        yield* fs.writeFileString(recoveredPath, persisted);
        const snapshot = yield* recovered.manager.open(openInput());
        expect(snapshot.status).toBe("running");
        expect(snapshot.history).toBe(expected);
        expect(failed).toBe(failure !== undefined);
        expect(yield* fs.readFileString(recoveredPath)).toBe(
          failure === undefined ? expected : persisted,
        );
        expect(yield* fs.readDirectory(recovered.logsDir)).toHaveLength(1);
      }
      yield* manager.close({ threadId: "thread-1" });
      expect((yield* manager.open(openInput())).history).toBe(expected);
      expect(yield* fs.readFileString(yield* historyLogPath(logsDir))).toBe(expected);
    }),
  );

  it.effect(
    "delivers queued output in order and bounds retained history while the process queue stays busy",
    () =>
      Effect.gen(function* () {
        const historyByteLimit = 256;
        const { manager, ptyAdapter } = yield* createManager(5, { historyByteLimit });
        yield* manager.open(openInput());
        const process = ptyAdapter.processes[0]!;
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const drained = yield* Deferred.make<void>();
        yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
        const chunkBytes = 128;
        const chunkCount = 64;
        let delivered = 0;
        const expectedChunk = (index: number) =>
          index === 1
            ? "start"
            : (index === 2 ? "queued-a" : index === 3 ? "queued-b" : `${index - 3}`).padEnd(
                chunkBytes,
                "x",
              );
        const unsubscribe = yield* manager.subscribe((event) =>
          Effect.gen(function* () {
            if (event.type !== "output") return;
            delivered += 1;
            expect(event.data).toBe(expectedChunk(delivered));
            if (delivered === 1) {
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(release);
            }
            if (delivered < chunkCount) {
              process.emitData(`${delivered}`.padEnd(chunkBytes, "x"));
            } else if (delivered === chunkCount + 2) {
              yield* Deferred.succeed(drained, undefined);
            }
          }),
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        process.emitData("start");
        yield* Deferred.await(entered);
        process.emitData("queued-a".padEnd(chunkBytes, "x"));
        process.emitData("queued-b".padEnd(chunkBytes, "x"));
        yield* Deferred.succeed(release, undefined);
        yield* Deferred.await(drained);

        expect(delivered).toBe(chunkCount + 2);
        const observed: TerminalAttachStreamEvent[] = [];
        const stop = yield* manager.observeStream(
          { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID },
          (event) => Effect.sync(() => observed.push(event)),
        );
        stop();
        const first = observed[0];
        if (first?.type !== "snapshot") throw new Error("Expected snapshot");
        expect(Buffer.byteLength(first.snapshot.history)).toBeLessThanOrEqual(historyByteLimit);
        expect(first.snapshot.history.endsWith(expectedChunk(chunkCount + 2))).toBe(true);
      }),
  );

  it.effect("strips replayable CSI, DCS and OSC traffic while preserving setters", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;

      process.emitData("prompt ");
      process.emitData("\u001b[?2026$p\u001b[?2026;2$y\u001b[>q\u001b[?u\u001b[?31u");
      process.emitData("\u001b[=c\u001b[=0c\u001bZ");
      process.emitData("\u001bP$q m\u001b\\\u001bP1$r0m\u001b\\");
      process.emitData("\u001bP+q544e\u001b\\\u001bP1+r544e=1b\u001b\\");
      // BEL is DCS payload, not a terminator: only ST ends the string.
      process.emitData("\u001bP$qm\u0007hidden\u001b\\\u001bP+q544e\u0007hidden\u001b\\");
      process.emitData('\u001b[!p\u001b["p\u001b[4 q\u001b[u');
      process.emitData("\u001b]11;rgb:44/55/66\u0007\u001b]12;rgb:A/BC/def\u001b\\");
      process.emitData("\u001b]11;rgb:ffff/ffff/ffff\u0007\u001b]10;rgb:1/2/3\n;?\u0007");
      // Ghostty sets a colour beside a query, skips an LF, an empty field and a last index with no
      // colour in an OSC, and runs an OSC that CAN ends or that the next ESC cuts short.
      process.emitData("\u001b]4;1;red;2;?\u0007\u001b]0;t\u001b]\n4;1;?;;2;?;3\u0018\u001b]4;3;?");
      process.emitData("\u001b]0;x\u001b\u001b[?2026$p");
      // A long setter split across chunks is kept whole.
      process.emitData(`\u001b[${"0".repeat(5000)}`);
      process.emitData("31mX");
      process.emitData("done\n");

      yield* manager.close({ threadId: "thread-1" });

      const reopened = yield* manager.open(openInput());
      expect(
        reopened.history.startsWith(
          'prompt \u001b[!p\u001b["p\u001b[4 q\u001b[u' +
            "\u001b]11;rgb:44/55/66\u0007\u001b]12;rgb:A/BC/def\u001b\\" +
            "\u001b]4;1;red;2;?\u0007\u001b]0;t\u001b\\\u001b]4;3;?\u001b]0;x\u001b" +
            `\u001b[${"0".repeat(5000)}31mXdone\n`,
        ),
      ).toBe(true);
    }),
  );

  it.effect("handles CSI and DCS query sequences split across output chunks", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;

      process.emitData("before ");
      process.emitData("\u001b[?2026$");
      process.emitData("pafter ");
      process.emitData("\u001bP$q ");
      process.emitData("m\u001b");
      process.emitData("\\after ");
      process.emitData("\u001b[?3");
      process.emitData("1uafter ");
      process.emitData("\u001bP+q544e");
      process.emitData("\u001b\\after\n");

      yield* manager.close({ threadId: "thread-1" });

      const reopened = yield* manager.open(openInput());
      assert.equal(reopened.history, "before after after after after\n");
    }),
  );

  it.effect("preserves large chunked OSC 52 and DCS strings across reopen", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, logsDir } = yield* createManager();
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      const outputSeen = yield* Deferred.make<void>();
      const unsubscribe = yield* manager.subscribe((event) =>
        event.type === "output" && event.data === "done\n"
          ? Deferred.succeed(outputSeen, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      const sequences = [
        { prefix: `\u001b]52;c;${"YWJj".repeat(16_384)}\u001b`, terminator: "\\" },
        { prefix: `\u001bPq${"?".repeat(65_536)}`, terminator: "\u001b\\" },
      ];
      const stripped = "\u001b]11;?\u0007\u001bP$q m\u001b\\";
      const preserved = "\u001b[31m\u001b]52;c;YWJj\u0007";
      const expected =
        sequences.map(({ prefix, terminator }) => prefix + terminator + preserved).join("") +
        "done\n";

      // Counts reads of strings larger than one emitted chunk, so rescanning the
      // pending prefix on every chunk shows up as quadratic work.
      const charCodeAt = String.prototype.charCodeAt;
      let largeStringReads = 0;
      yield* Effect.gen(function* () {
        String.prototype.charCodeAt = function (this: string, index: number) {
          if (this.length > 4_096) largeStringReads += 1;
          return charCodeAt.call(this, index);
        };
        for (const { prefix, terminator } of sequences) {
          for (let offset = 0; offset < prefix.length; offset += 4_096) {
            process.emitData(prefix.slice(offset, offset + 4_096));
          }
          process.emitData(terminator + stripped + preserved);
        }
        process.emitData("done\n");
        yield* Deferred.await(outputSeen);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            String.prototype.charCodeAt = charCodeAt;
          }),
        ),
      );
      yield* manager.close({ threadId: "thread-1" });

      expect(largeStringReads).toBeLessThan(2 * expected.length);
      expect(yield* readFileString(yield* historyLogPath(logsDir))).toBe(expected);
      expect((yield* manager.open(openInput())).history.startsWith(expected)).toBe(true);
    }),
  );

  it.effect("persists history for a subagent thread id too long to encode into a filename", () =>
    Effect.gen(function* () {
      const threadId =
        "thread:provider:claudeAgent:native-thread:provider-thread%3Aprovider%3AclaudeAgent%3Anative-thread%3Apending%253Arun%253Athread%253A9175fb53-52d7-4d4d-9be7-25a76cf84b91%253Aordinal%253A7%3Aad899ae84c7a131b0";
      const terminalId = "t".repeat(128);
      const { manager, ptyAdapter, logsDir } = yield* createManager();
      const fs = yield* FileSystem.FileSystem;
      yield* manager.open(openInput({ threadId }));
      yield* manager.open(openInput({ threadId, terminalId }));
      ptyAdapter.processes[0]!.emitData("default\n");
      ptyAdapter.processes[1]!.emitData("long\n");
      yield* manager.close({ threadId });

      expect((yield* manager.open(openInput({ threadId }))).history).toBe("default\n");
      expect((yield* manager.open(openInput({ threadId, terminalId }))).history).toBe("long\n");

      yield* manager.close({ threadId, deleteHistory: true });
      expect(yield* fs.readDirectory(logsDir)).toEqual([]);
    }),
  );

  it.effect("keeps a startup failure in the snapshot every later attachment receives", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      ptyAdapter.spawnFailures.push(new Error("forkpty(3) failed."));
      const startupFailure = {
        type: "snapshot",
        snapshot: {
          status: "error",
          error: expect.stringContaining("Failed to spawn PTY process"),
        },
      };
      const record = (events: TerminalAttachStreamEvent[]) => (event: TerminalAttachStreamEvent) =>
        Effect.sync(() => events.push(event));

      const creating: TerminalAttachStreamEvent[] = [];
      (yield* manager.attachStream(openInput(), record(creating)))();
      const resumed: TerminalAttachStreamEvent[] = [];
      (yield* manager.attachStream({ ...openInput(), resume: true }, record(resumed)))();
      const observed: TerminalAttachStreamEvent[] = [];
      (yield* manager.observeStream(
        { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID },
        record(observed),
      ))();
      expect([creating, resumed, observed]).toMatchObject([
        [startupFailure],
        [startupFailure],
        [startupFailure],
      ]);

      const restarted = yield* manager.open(openInput());
      expect(restarted.status).toBe("running");
      expect(restarted).not.toHaveProperty("error");
    }),
  );

  it.effect("retries with fallback shells when preferred shell spawn fails", () =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const missingShell =
        platform === "win32" ? "C:\\definitely\\missing-shell.exe" : "/definitely/missing-shell -l";
      const { manager, ptyAdapter } = yield* createManager(5, {
        shellResolver: () => missingShell,
      });
      ptyAdapter.spawnFailures.push(new Error("posix_spawnp failed."));

      const snapshot = yield* manager.open(openInput());

      assert.equal(snapshot.status, "running");
      expect(ptyAdapter.spawnInputs.length).toBeGreaterThanOrEqual(2);
      expect(ptyAdapter.spawnInputs[0]?.shell).toBe(
        platform === "win32" ? missingShell : "/definitely/missing-shell",
      );

      if (platform === "win32") {
        expect(
          ptyAdapter.spawnInputs.some(
            (input) =>
              input.shell === "pwsh.exe" ||
              input.shell === "powershell.exe" ||
              input.shell === "cmd.exe",
          ),
        ).toBe(true);
      } else {
        expect(
          ptyAdapter.spawnInputs
            .slice(1)
            .some((input) => input.shell !== "/definitely/missing-shell"),
        ).toBe(true);
      }
    }),
  );

  it.effect("prefers the configured terminal shell on win32", () =>
    Effect.gen(function* () {
      const shell = String.raw`C:\Program Files\Git\bin\bash.exe`;
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { T3CODE_TERMINAL_SHELL: ` ${shell} `, SHELL: "/bin/zsh" },
      }).pipe(Effect.provide(layerWithHostPlatform("win32")));

      yield* manager.open(openInput());

      expect(ptyAdapter.spawnInputs[0]?.shell).toBe(shell);
    }),
  );

  it.effect("preserves Windows Path casing when appending managed ACP binaries", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-terminal-acp-path-",
      });
      const installBin = path.join(
        cacheDir,
        "tools",
        "example-agent",
        "1.2.3",
        "windows-x86_64",
        "bin",
      );
      yield* fileSystem.makeDirectory(installBin, { recursive: true });
      yield* fileSystem.makeDirectory(path.join(cacheDir, "acp-registry"), { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(cacheDir, "acp-registry", "registry.json"),
        encodeUnknownJson({
          version: "1.0.0",
          agents: [
            {
              id: "example-agent",
              name: "Example Agent",
              version: "1.2.3",
              description: "ACP Registry test agent",
              distribution: {
                binary: {
                  "windows-x86_64": {
                    archive: "https://registry.test/example-agent.zip",
                    cmd: "bin/example-agent.exe",
                  },
                },
              },
            },
          ],
        }),
      );
      const { manager, ptyAdapter } = yield* createManager(5, {
        managedBinaryCacheDir: cacheDir,
        managedBinaryToolsDir: path.join(cacheDir, "tools"),
        env: {
          ComSpec: "C:\\Windows\\System32\\cmd.exe",
          Path: "C:\\Windows\\System32",
          SystemRoot: "C:\\Windows",
        },
      }).pipe(
        Effect.provide(
          Layer.merge(
            layerWithHostPlatform("win32"),
            Layer.succeed(HostProcess.Architecture, "x64"),
          ),
        ),
      );

      yield* manager.open(openInput());

      const spawnEnv = ptyAdapter.spawnInputs[0]?.env;
      expect(spawnEnv?.PATH).toBeUndefined();
      expect(spawnEnv?.Path).toBe(`C:\\Windows\\System32;${installBin}`);
    }),
  );

  it.effect("falls back to built-in PowerShell by absolute path on Windows", () =>
    Effect.gen(function* () {
      const ptyAdapter = new FakePtyAdapter();
      const { manager } = yield* createManager(5, {
        ptyAdapter,
        env: {
          T3CODE_TERMINAL_SHELL: "C:\\missing\\custom-shell.exe",
          ComSpec: "C:\\Windows\\System32\\cmd.exe",
          PATH: "C:\\Windows\\System32",
          SystemRoot: "C:\\Windows",
        },
      }).pipe(Effect.provide(layerWithHostPlatform("win32")));
      ptyAdapter.spawnFailures.push(
        new Error("spawn custom-shell.exe ENOENT"),
        new Error("spawn pwsh.exe ENOENT"),
      );

      yield* manager.open(openInput());

      expect(ptyAdapter.spawnInputs.map((input) => input.shell)).toEqual([
        "C:\\missing\\custom-shell.exe",
        "pwsh.exe",
        "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      ]);
      expect(ptyAdapter.spawnInputs[1]?.args).toEqual(POWERSHELL_ARGS);
      expect(ptyAdapter.spawnInputs[2]?.args).toEqual(POWERSHELL_ARGS);
    }),
  );

  it.effect("opens pages in T3's browser unless BROWSER is already set", () =>
    Effect.gen(function* () {
      const browserCommand = "/home/me/.t3/userdata/bin/t3-browser";
      const parentEnv = { BROWSER: "firefox" };
      for (const [env, terminalEnv, providerUnset, expected] of [
        [{}, undefined, undefined, browserCommand],
        [parentEnv, undefined, undefined, "firefox"],
        [{}, { BROWSER: "" }, undefined, ""],
        [parentEnv, undefined, ["BROWSER"], undefined],
      ] as const) {
        const { manager, ptyAdapter } = yield* createManager(5, {
          env,
          browserCommand,
          ...(providerUnset === undefined
            ? {}
            : {
                resolveProviderInstanceEnvironment: () =>
                  Effect.succeed({ env: {}, unset: providerUnset }),
              }),
        }).pipe(Effect.provide(layerWithHostPlatform("linux")));
        yield* manager.open(
          openInput({
            ...(terminalEnv === undefined ? {} : { env: terminalEnv }),
            ...(providerUnset === undefined
              ? {}
              : { providerInstanceId: ProviderInstanceId.make("codex_work") }),
          }),
        );
        expect
          .soft(
            ptyAdapter.spawnInputs[0]!.env.BROWSER,
            JSON.stringify({ env, terminalEnv, providerUnset }),
          )
          .toBe(expected);
      }
    }),
  );

  it.effect("filters app runtime env variables from terminal sessions", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: {
          PORT: "5173",
          T3CODE_PORT: "3773",
          T3CODE_THREAD_ID: "server-thread",
          VITE_DEV_SERVER_URL: "http://localhost:5173",
          TEST_TERMINAL_KEEP: "keep-me",
          TMUX: "/tmp/tmux-1000/default,1234,0",
          TMUX_PANE: "%3",
          ZELLIJ_SESSION_NAME: "work",
          ZELLIJ_CONFIG_DIR: "/home/user/.config/zellij",
        },
      });
      yield* manager.open(openInput());
      yield* manager.open(
        openInput({
          terminalId: "explicit",
          env: { TMUX_PANE: "%9", T3CODE_THREAD_ID: "client-thread" },
        }),
      );
      const spawnInput = ptyAdapter.spawnInputs[0];
      expect(spawnInput).toBeDefined();
      if (!spawnInput) return;

      expect(spawnInput.env.PORT).toBeUndefined();
      expect(spawnInput.env.T3CODE_PORT).toBeUndefined();
      expect(spawnInput.env.T3CODE_THREAD_ID).toBe("thread-1");
      expect(ptyAdapter.spawnInputs[1]?.env.T3CODE_THREAD_ID).toBe("thread-1");
      expect(spawnInput.env.VITE_DEV_SERVER_URL).toBeUndefined();
      expect(spawnInput.env.TEST_TERMINAL_KEEP).toBe("keep-me");
      expect(spawnInput.env.TMUX).toBeUndefined();
      expect(spawnInput.env.TMUX_PANE).toBeUndefined();
      expect(spawnInput.env.ZELLIJ_SESSION_NAME).toBeUndefined();
      expect(spawnInput.env.ZELLIJ_CONFIG_DIR).toBe("/home/user/.config/zellij");
      expect(ptyAdapter.spawnInputs[1]?.env.TMUX_PANE).toBe("%9");
    }),
  );

  it.effect.each([
    {
      name: "drops the npm prefix of the nvm Node that started T3",
      platform: "linux" as const,
      execPath: "/home/user/.nvm/versions/node/v22/bin/node",
      prefix: "/home/user/.nvm/versions/node/v22",
      kept: false,
    },
    {
      name: "drops the npm prefix of the Homebrew Node that started T3",
      platform: "darwin" as const,
      execPath: "/opt/homebrew/Cellar/node/26.15.1_2/bin/node",
      prefix: "/opt/homebrew",
      kept: false,
    },
    {
      name: "keeps an npm prefix the user set",
      platform: "linux" as const,
      execPath: "/home/user/.nvm/versions/node/v22/bin/node",
      prefix: "/home/user/custom-prefix",
      kept: true,
    },
  ])("$name", ({ platform, execPath, prefix, kept }) =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { npm_node_execpath: execPath, npm_config_prefix: prefix },
      }).pipe(Effect.provide(layerWithHostPlatform(platform)));
      yield* manager.open(openInput());
      const env = ptyAdapter.spawnInputs[0]?.env;
      expect(env?.npm_config_prefix).toBe(kept ? prefix : undefined);
    }),
  );

  it.effect("gives terminal shells a UTF-8 character locale when the server has none", () =>
    Effect.gen(function* () {
      // launchd and systemd start the background service with no LANG or LC_*.
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { PATH: "/usr/bin:/bin", TEST_TERMINAL_KEEP: "keep-me" },
      });
      yield* manager.open(openInput());
      const env = ptyAdapter.spawnInputs[0]?.env;
      expect(env).toBeDefined();
      if (!env) return;

      const characterLocale = env.LC_ALL || env.LC_CTYPE || env.LANG;
      expect(characterLocale).toMatch(/UTF-?8/i);
    }).pipe(Effect.provide(layerWithHostPlatform("darwin"))),
  );

  it.effect("strips AppImage runtime env from terminal sessions", () =>
    Effect.gen(function* () {
      const appDir = "/tmp/.mount_T3Codeabc123";
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: {
          APPIMAGE: "/home/user/T3-Code.AppImage",
          APPDIR: appDir,
          ARGV0: "/home/user/T3-Code.AppImage",
          OWD: "/home/user/project",
          PATH: `${appDir}/usr/bin:${appDir}:/usr/local/bin:/usr/bin:/bin`,
          LD_LIBRARY_PATH: `${appDir}/usr/lib:/home/user/.local/lib`,
          XDG_DATA_DIRS: `${appDir}/usr/share:/usr/local/share:/usr/share`,
          GSETTINGS_SCHEMA_DIR: `${appDir}/usr/share/glib-2.0/schemas`,
          TEST_TERMINAL_KEEP: "keep-me",
        },
      });
      yield* manager.open(openInput());
      const spawnInput = ptyAdapter.spawnInputs[0];
      expect(spawnInput).toBeDefined();
      if (!spawnInput) return;

      for (const key of ["APPIMAGE", "APPDIR", "ARGV0", "OWD", "GSETTINGS_SCHEMA_DIR"]) {
        expect(spawnInput.env).not.toHaveProperty(key);
      }
      expect(spawnInput.env.PATH).toBe("/usr/local/bin:/usr/bin:/bin");
      expect(spawnInput.env.LD_LIBRARY_PATH).toBe("/home/user/.local/lib");
      expect(spawnInput.env.XDG_DATA_DIRS).toBe("/usr/local/share:/usr/share");
      expect(spawnInput.env.TEST_TERMINAL_KEEP).toBe("keep-me");
    }),
  );

  it.effect("resolves a provider instance environment before spawning", () =>
    Effect.gen(function* () {
      const providerInstanceId = ProviderInstanceId.make("codex_work");
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { T3CODE_SECRET: "server-only" },
        resolveProviderInstanceEnvironment: (requestedId, env) =>
          Effect.succeed({
            env: {
              ...env,
              PROVIDER_SECRET: requestedId === providerInstanceId ? "secret-value" : "wrong",
              CODEX_HOME: "/accounts/codex-work",
            },
            unset: [],
          }),
      });

      const snapshot = yield* manager.open(
        openInput({ providerInstanceId, env: { CLIENT_FLAG: "1" } }),
      );

      expect(ptyAdapter.spawnInputs[0]?.env.PROVIDER_SECRET).toBe("secret-value");
      expect(ptyAdapter.spawnInputs[0]?.env.CODEX_HOME).toBe("/accounts/codex-work");
      expect(ptyAdapter.spawnInputs[0]?.env.CLIENT_FLAG).toBe("1");
      expect(ptyAdapter.spawnInputs[0]?.env.T3CODE_SECRET).toBeUndefined();
      expect(snapshot).not.toHaveProperty("env");
      expect(snapshot).not.toHaveProperty("providerInstanceId");
    }),
  );

  it.effect("keeps an inherited value out of a provider secret that did not resolve", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { OPENAI_API_KEY: "host-value", TEST_TERMINAL_KEEP: "keep-me" },
        resolveProviderInstanceEnvironment: (rawProviderInstanceId, env) =>
          TerminalManager.resolveProviderInstanceTerminalEnvironment({
            deriveProviderInstanceConfigMap,
            serverSettings,
            path,
            rawProviderInstanceId,
            env,
          }),
      });

      yield* manager.open(openInput({ providerInstanceId: ProviderInstanceId.make("codex_work") }));

      expect(ptyAdapter.spawnInputs[0]?.env).not.toHaveProperty("OPENAI_API_KEY");
      expect(ptyAdapter.spawnInputs[0]?.env.TEST_TERMINAL_KEEP).toBe("keep-me");
    }).pipe(
      Effect.provide(
        ServerSettings.layerTest({
          providerInstances: {
            [ProviderInstanceId.make("codex_work")]: {
              driver: ProviderDriverKind.make("codex"),
              environment: [
                {
                  name: "OPENAI_API_KEY",
                  value: {
                    provider: SecretProviderId.make("personal"),
                    reference: "op://Private/OpenAI/credential",
                  },
                  sensitive: true,
                },
              ],
            },
          },
        }),
      ),
    ),
  );

  it.effect.each([
    {
      name: "Codex home",
      driver: "codex",
      variable: "CODEX_HOME",
      config: { homePath: "/configured/codex" },
      expectedHome: "/configured/codex",
    },
    {
      name: "Claude home",
      driver: "claudeAgent",
      variable: "CLAUDE_CONFIG_DIR",
      config: { homePath: "/configured/claude" },
      expectedHome: "/configured/claude",
    },
  ])("prefers $name over the instance environment", ({ driver, variable, config, expectedHome }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const environment = yield* TerminalManager.resolveProviderInstanceTerminalEnvironment({
        deriveProviderInstanceConfigMap,
        serverSettings,
        path,
        rawProviderInstanceId: "configured_home",
        env: undefined,
      });

      expect(environment.env[variable]).toBe(path.resolve(expectedHome));
    }).pipe(
      Effect.provide(
        ServerSettings.layerTest({
          providerInstances: {
            [ProviderInstanceId.make("configured_home")]: {
              driver: ProviderDriverKind.make(driver),
              environment: [{ name: variable, value: "~/.environment-account", sensitive: false }],
              config,
            },
          },
        }),
      ),
    ),
  );

  it.effect.each([
    { name: "keeps an inherited SQLite home", host: { CODEX_SQLITE_HOME: "/db" }, expected: "/db" },
    { name: "points a shadow home at the shared databases", host: {}, expected: "shared" },
  ])("$name in a Codex shadow terminal", ({ host, expected }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: host,
        resolveProviderInstanceEnvironment: (rawProviderInstanceId, env) =>
          TerminalManager.resolveProviderInstanceTerminalEnvironment({
            deriveProviderInstanceConfigMap,
            serverSettings,
            path,
            rawProviderInstanceId,
            env,
          }).pipe(Effect.provideService(HostProcess.Environment, host)),
      });

      yield* manager.open(
        openInput({ providerInstanceId: ProviderInstanceId.make("codex_shadow") }),
      );

      const env = ptyAdapter.spawnInputs[0]?.env;
      expect(env?.CODEX_HOME).toBe(path.resolve("/shadow"));
      expect(env?.CODEX_SQLITE_HOME).toBe(
        expected === "shared" ? path.resolve("/shared") : expected,
      );
    }).pipe(
      Effect.provide(
        ServerSettings.layerTest({
          providerInstances: {
            [ProviderInstanceId.make("codex_shadow")]: {
              driver: ProviderDriverKind.make("codex"),
              config: { homePath: "/shared", shadowHomePath: "/shadow" },
            },
          },
        }),
      ),
    ),
  );

  it.effect("passes an inherited relative CODEX_HOME through to a direct Codex terminal", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const host = { CODEX_HOME: "./.codex" };
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: host,
        resolveProviderInstanceEnvironment: (rawProviderInstanceId, env) =>
          TerminalManager.resolveProviderInstanceTerminalEnvironment({
            deriveProviderInstanceConfigMap,
            serverSettings,
            path,
            rawProviderInstanceId,
            env,
          }).pipe(Effect.provideService(HostProcess.Environment, host)),
      });

      yield* manager.open(
        openInput({ providerInstanceId: ProviderInstanceId.make("codex_direct") }),
      );

      expect(ptyAdapter.spawnInputs[0]?.env.CODEX_HOME).toBe("./.codex");
      expect(ptyAdapter.spawnInputs[0]?.env).not.toHaveProperty("CODEX_SQLITE_HOME");
    }).pipe(
      Effect.provide(
        ServerSettings.layerTest({
          providerInstances: {
            [ProviderInstanceId.make("codex_direct")]: {
              driver: ProviderDriverKind.make("codex"),
              config: {},
            },
          },
        }),
      ),
    ),
  );

  it.effect(
    "keeps a running terminal when only the order of unset provider variables changes",
    () =>
      Effect.gen(function* () {
        const providerInstanceId = ProviderInstanceId.make("codex_work");
        let unset = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY"];
        const { manager, ptyAdapter } = yield* createManager(5, {
          resolveProviderInstanceEnvironment: () => Effect.succeed({ env: {}, unset }),
        });

        yield* manager.open(openInput({ providerInstanceId }));
        unset = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"];
        yield* manager.open(openInput({ providerInstanceId }));

        expect(ptyAdapter.processes[0]?.killed).toBe(false);
        expect(ptyAdapter.spawnInputs).toHaveLength(1);
      }),
  );

  it.effect("force-kills a closed terminal that ignores SIGTERM when the manager shuts down", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const { manager, ptyAdapter } = yield* createManager(5, {
        processKillGraceMs: 1_000,
      }).pipe(Effect.provideService(Scope.Scope, scope));
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      const sigterm = yield* Deferred.make<void>();
      process.onKill = (signal) => {
        if (signal === "SIGTERM") Deferred.doneUnsafe(sigterm, Effect.void);
      };
      yield* manager.close({ threadId: "thread-1" });
      yield* Deferred.await(sigterm);

      const shutdown = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(shutdown);

      const platform = yield* HostProcess.Platform;
      expect(process.killSignals).toEqual(
        platform === "win32" ? ["SIGTERM", "SIGKILL"] : ["SIGHUP", "SIGTERM", "SIGKILL"],
      );
      expect(process.exitListenerCount).toBe(0);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("starts bash as a login shell on macOS and Windows", () =>
    Effect.gen(function* () {
      for (const [platform, shell, args] of [
        ["darwin", "/bin/bash", ["-l"]],
        ["darwin", "/opt/homebrew/bin/bash", ["-l"]],
        ["linux", "/bin/bash", undefined],
        ["win32", "C:\\Program Files\\Git\\bin\\bash.exe", ["--login", "-i"]],
        ["win32", "C:/Program Files/Git/bin/bash.exe", ["--login", "-i"]],
        ["darwin", "/bin/zsh", ["-l", "-o", "nopromptsp"]],
        ["linux", "/bin/zsh", ["-o", "nopromptsp"]],
        ["linux", "/opt/team\\zsh", undefined],
        ["win32", "pwsh.exe", POWERSHELL_ARGS],
      ] as const) {
        const { manager, ptyAdapter } = yield* createManager(5, {
          shellResolver: () => shell,
        }).pipe(Effect.provide(layerWithHostPlatform(platform)));
        yield* manager.open(openInput());
        expect.soft(ptyAdapter.spawnInputs[0]?.args, `${platform} ${shell}`).toEqual(args);
      }
    }),
  );

  it.effect("starts zsh as a login shell on macOS so ~/.zprofile is read", () =>
    Effect.gen(function* () {
      for (const shell of ["/bin/zsh", "/opt/homebrew/bin/zsh"]) {
        const { manager, ptyAdapter } = yield* createManager(5, {
          shellResolver: () => shell,
        }).pipe(Effect.provide(layerWithHostPlatform("darwin")));
        yield* manager.open(openInput());
        const args = ptyAdapter.spawnInputs[0]?.args ?? [];
        expect.soft(args, shell).toContain("-l");
        expect.soft(args, shell).toEqual(expect.arrayContaining(["-o", "nopromptsp"]));
      }
    }),
  );

  it.effect("finishes shell startup when its creating attachment is cancelled", () =>
    Effect.gen(function* () {
      const ptyAdapter = new GatedPtyAdapter();
      const { manager } = yield* createManager(5, { ptyAdapter });
      const input = openInput();
      const gate = {
        spawning: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      ptyAdapter.gate = gate;
      const consumer = yield* Stream.runDrain(
        terminalOutputStream(
          (listener, registerCleanup) => manager.attachStream(input, listener, registerCleanup),
          (listener, registerCleanup) => manager.resyncStream(input, listener, registerCleanup),
        ),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(gate.spawning);
      const cancelled = yield* Fiber.interrupt(consumer).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.succeed(gate.release, undefined);
      yield* Fiber.join(cancelled);

      const snapshots: TerminalAttachStreamEvent[] = [];
      const stop = yield* manager.attachStream(input, (event) =>
        Effect.sync(() => {
          snapshots.push(event);
        }),
      );
      stop();
      expect(snapshots).toMatchObject([
        { type: "snapshot", snapshot: { status: "running", pid: ptyAdapter.processes[0]?.pid } },
      ]);
      expect(ptyAdapter.processes).toHaveLength(1);
    }),
  );

  it.effect("resyncs bounded history and follows close/reopen across a stalled stream", () =>
    Effect.gen(function* () {
      const ptyAdapter = new GatedPtyAdapter();
      const historyByteLimit = 64 * 1024;
      const { manager } = yield* createManager(5, { ptyAdapter, historyByteLimit });
      const input = openInput();
      const pull = yield* Stream.toPull(
        terminalOutputStream(
          (listener, registerCleanup) => manager.attachStream(input, listener, registerCleanup),
          (listener, registerCleanup) => manager.resyncStream(input, listener, registerCleanup),
        ),
      );
      expect(yield* pull).toMatchObject([{ type: "snapshot", snapshot: { history: "" } }]);
      const process = ptyAdapter.processes[0]!;
      yield* publishPastOutputBudget(manager, process);

      const resumed = yield* pull;
      expect(resumed).toHaveLength(1);
      expect(resumed[0]?.type).toBe("snapshot");
      if (resumed[0]?.type !== "snapshot") throw new Error("Expected a recovery snapshot");
      expect(Buffer.byteLength(resumed[0].snapshot.history)).toBeLessThanOrEqual(historyByteLimit);
      expect(resumed[0].snapshot.history.endsWith("last\n")).toBe(true);
      process.emitData("after recovery\n");
      expect(yield* pull).toMatchObject([{ type: "output", data: "after recovery\n" }]);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);

      yield* publishPastOutputBudget(manager, process);
      yield* manager.close(input);
      expect(yield* pull).toEqual([
        { type: "closed", threadId: input.threadId, terminalId: input.terminalId },
      ]);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
      yield* manager.open(input);
      expect(yield* pull).toMatchObject([
        { type: "snapshot", snapshot: { status: "running", pid: ptyAdapter.processes[1]!.pid } },
      ]);
      const reopenedProcess = ptyAdapter.processes[1]!;
      reopenedProcess.emitData("after reopen\n");
      expect(yield* pull).toMatchObject([{ type: "output", data: "after reopen\n" }]);

      yield* publishPastOutputBudget(manager, reopenedProcess);
      // Queue close/reopen ahead of recovery while another spawn owns the thread lock.
      const gate = {
        spawning: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      ptyAdapter.gate = gate;
      const holder = yield* manager
        .open(openInput({ terminalId: "other" }))
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(gate.spawning);
      const closed = yield* manager.close(input).pipe(Effect.forkChild({ startImmediately: true }));
      const reopened = yield* manager
        .open(input)
        .pipe(Effect.forkChild({ startImmediately: true }));
      const recovery = yield* pull.pipe(Effect.forkChild({ startImmediately: true }));
      reopenedProcess.emitData("old session\n");
      yield* Deferred.succeed(gate.release, undefined);
      yield* Fiber.join(holder);
      yield* Fiber.join(closed);
      yield* Fiber.join(reopened);

      const batch = yield* Fiber.join(recovery);
      expect(batch).toHaveLength(1);
      expect(batch[0]).toMatchObject({
        type: "snapshot",
        snapshot: { status: "running", pid: ptyAdapter.processes.at(-1)!.pid },
      });
      ptyAdapter.processes.at(-1)!.emitData("new session only\n");
      expect(yield* pull).toMatchObject([{ type: "output", data: "new session only\n" }]);
      expect(ptyAdapter.spawnInputs).toHaveLength(4);
    }),
  );

  it.effect("sends bounded attach streams only the history the client retains", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const maxHistoryBytes = 9;
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      const published = yield* Deferred.make<void>();
      const unsubscribe = yield* manager.subscribe((event) =>
        event.type === "output" && event.data === "yz\n"
          ? Deferred.succeed(published, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      process.emitData("aaaa\nx名😀");
      process.emitData("yz\n");
      yield* Deferred.await(published);
      unsubscribe();

      const full = yield* Stream.toPull(manager.attachOutputStream(openInput(), "full"));
      const bounded = yield* Stream.toPull(
        manager.attachOutputStream({ ...openInput(), maxHistoryBytes }, "bounded"),
      );
      const expectRetained = Effect.fnUntraced(function* () {
        const [fullEvents, boundedEvents] = [yield* full, yield* bounded];
        const fullSnapshot = fullEvents.at(-1);
        if (fullSnapshot?.type !== "snapshot") throw new Error("Expected a full snapshot");
        expect(boundedEvents.at(-1)).toEqual({
          ...fullSnapshot,
          snapshot: {
            ...fullSnapshot.snapshot,
            history: retainedTerminalHistory(fullSnapshot.snapshot.history, maxHistoryBytes),
          },
        });
        return fullSnapshot.snapshot.history;
      });

      expect(yield* expectRetained()).toBe("aaaa\nx名😀yz\n");
      // The cap starts inside 名, so the tail begins at the next code point.
      expect(retainedTerminalHistory("aaaa\nx名😀yz\n", maxHistoryBytes)).toBe("😀yz\n");
      process.emitData("after\n");
      expect(yield* full).toEqual(yield* bounded);

      yield* publishPastOutputBudget(manager, process);
      expect(yield* expectRetained()).toMatch(/last\n$/);

      process.emitExit({ exitCode: 0, signal: 0 });
      expect(yield* full).toEqual(yield* bounded);
      yield* manager.attachStream({ ...openInput(), restartIfNotRunning: true }, () => Effect.void);
      yield* expectRetained();
    }),
  );

  it.effect("observes terminal history and live output without changing the process", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const opened = yield* manager.open(openInput({ env: { OBSERVER_TEST: "original" } }));
      const process = ptyAdapter.processes[0]!;
      const historyReceived = yield* Deferred.make<void>();
      const unsubscribeHistory = yield* manager.subscribe((event) =>
        event.type === "output"
          ? Deferred.succeed(historyReceived, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      process.emitData("existing history\n");
      yield* Deferred.await(historyReceived);
      unsubscribeHistory();

      const observed = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const liveReceived = yield* Deferred.make<void>();
      const unsubscribe = yield* manager.observeStream(
        { threadId: opened.threadId, terminalId: opened.terminalId },
        (event) =>
          Ref.update(observed, (events) => [...events, event]).pipe(
            Effect.andThen(
              event.type === "output"
                ? Deferred.succeed(liveReceived, undefined).pipe(Effect.asVoid)
                : Effect.void,
            ),
          ),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      process.emitData("live output\n");
      yield* Deferred.await(liveReceived);

      expect(yield* Ref.get(observed)).toMatchObject([
        {
          type: "snapshot",
          snapshot: {
            cwd: opened.cwd,
            worktreePath: opened.worktreePath,
            pid: opened.pid,
            history: "existing history\n",
          },
        },
        { type: "output", data: "live output\n" },
      ]);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
      expect(ptyAdapter.spawnInputs[0]?.env.OBSERVER_TEST).toBe("original");
      expect(process.resizeCalls).toEqual([]);
      expect(process.writes).toEqual([]);
      expect(process.killSignals).toEqual([]);
    }),
  );

  it.effect("observes exited terminals without restarting and rejects missing sessions", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const missingEvents: TerminalAttachStreamEvent[] = [];
      const missing = yield* manager
        .observeStream({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID }, (event) =>
          Effect.sync(() => {
            missingEvents.push(event);
          }),
        )
        .pipe(Effect.flip);
      expect(missing._tag).toBe("TerminalSessionLookupError");
      expect(ptyAdapter.spawnInputs).toEqual([]);

      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      const exited = yield* Deferred.make<void>();
      const unsubscribeExit = yield* manager.subscribe((event) =>
        event.type === "exited"
          ? Deferred.succeed(exited, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      process.emitExit({ exitCode: 7, signal: 0 });
      yield* Deferred.await(exited);
      unsubscribeExit();

      const events: TerminalAttachStreamEvent[] = [];
      const unsubscribe = yield* manager.observeStream(
        { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID },
        (event) =>
          Effect.sync(() => {
            events.push(event);
          }),
      );
      unsubscribe();
      expect(events).toMatchObject([
        { type: "snapshot", snapshot: { status: "exited", exitCode: 7, pid: null } },
      ]);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
      expect(process.resizeCalls).toEqual([]);
      expect(process.writes).toEqual([]);
      expect(process.killSignals).toEqual([]);
      expect(missingEvents).toEqual([]);
    }),
  );

  it.effect("drains pending saves of evicted terminals before thread-wide history erase", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, { maxRetainedInactiveSessions: 0 });
      yield* manager.open(openInput({ terminalId: "term-evicted" }));
      const firstProcess = ptyAdapter.processes[0]!;
      const outputSeen = yield* Deferred.make<void>();
      const unsub = yield* manager.subscribe((event) =>
        event.type === "output"
          ? Deferred.succeed(outputSeen, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      firstProcess.emitData("stale-secret");
      yield* Deferred.await(outputSeen);
      unsub();

      const exited = yield* Deferred.make<void>();
      const unsubExit = yield* manager.subscribe((event) =>
        event.type === "exited"
          ? Deferred.succeed(exited, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      firstProcess.emitExit({ exitCode: 0, signal: 0 });
      yield* Deferred.await(exited);
      unsubExit();

      // The exited session was evicted. Its last save may still be in flight.
      yield* manager.open(openInput({ threadId: "thread-other", terminalId: "term-other" }));

      // Close thread-1 with deleteHistory; the evicted terminal's pending save must drain before erase.
      yield* manager.close({ threadId: "thread-1", deleteHistory: true });

      // Reopening term-evicted must not resurrect erased text.
      const reopened = yield* manager.open(openInput({ terminalId: "term-evicted" }));
      expect(reopened.history).toBe("");
    }),
  );

  it.effect(
    "keeps persisting terminal output when close is interrupted before removing the session",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const writeStarted = yield* Deferred.make<void>();
        const releaseWrite = yield* Deferred.make<void>();
        yield* Effect.addFinalizer(() => Deferred.succeed(releaseWrite, undefined));
        let blockClosePersist = false;
        const { manager, ptyAdapter } = yield* createManager().pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.FileSystem.of({
              ...fs,
              writeFileString: (filePath, data, options) =>
                Effect.gen(function* () {
                  if (blockClosePersist) {
                    blockClosePersist = false;
                    yield* Deferred.succeed(writeStarted, undefined);
                    yield* Deferred.await(releaseWrite);
                  }
                  return yield* fs.writeFileString(filePath, data, options);
                }),
            }),
          ),
        );
        const exitOnKill = (process: FakePtyProcess) => {
          process.onKill = () => process.emitExit({ exitCode: 0, signal: 0 });
        };
        yield* manager.open(openInput());
        const process = ptyAdapter.processes[0]!;
        exitOnKill(process);
        const oldSeen = yield* Deferred.make<void>();
        const unsubOld = yield* manager.subscribe((event) =>
          event.type === "output" && event.data.includes("OLD")
            ? Deferred.succeed(oldSeen, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        process.emitData("OLD");
        yield* Deferred.await(oldSeen);
        unsubOld();

        blockClosePersist = true;
        const closing = yield* manager
          .close({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(writeStarted);
        const interrupting = yield* Fiber.interrupt(closing).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.succeed(releaseWrite, undefined);
        yield* Fiber.join(interrupting);
        expect(Exit.hasInterrupts(yield* Fiber.await(closing))).toBe(true);

        // The session is still registered as exited, so reopening reuses its history with a new PTY.
        yield* manager.open(openInput());
        const reopenedProcess = ptyAdapter.processes[1]!;
        exitOnKill(reopenedProcess);
        const newSeen = yield* Deferred.make<void>();
        const unsubNew = yield* manager.subscribe((event) =>
          event.type === "output" && event.data.includes("NEW")
            ? Deferred.succeed(newSeen, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        reopenedProcess.emitData("NEW");
        yield* Deferred.await(newSeen);
        unsubNew();

        yield* manager.close({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID });
        const reopened = yield* manager.open(openInput());
        exitOnKill(ptyAdapter.processes[2]!);
        expect(reopened.history).toBe("NEW");
      }).pipe(Effect.provide(TestClock.layer())),
  );

  // Native mobile terminals answer queries with ordinary writes, not marked replies.
  it.effect("does not resend a query another viewer answered with an unmarked write", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const input = openInput();
      yield* manager.open(input);
      const process = ptyAdapter.processes[0]!;
      const query = "\u001b]11;?\u001b\\";
      const emitAndWait = Effect.fnUntraced(function* (data: string) {
        const seen = yield* Deferred.make<void>();
        const stop = yield* manager.subscribe((event) =>
          event.type === "output" && event.data === data
            ? Deferred.succeed(seen, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        process.emitData(data);
        yield* Deferred.await(seen).pipe(Effect.ensuring(Effect.sync(stop)));
      });
      const pullUntil = Effect.fnUntraced(function* <E>(
        pull: Effect.Effect<ReadonlyArray<TerminalAttachStreamEvent>, E>,
        done: (event: TerminalAttachStreamEvent) => boolean,
      ) {
        const events: TerminalAttachStreamEvent[] = [];
        while (!events.some(done)) events.push(...(yield* pull));
        return events;
      });
      const output = (text: string) => (event: TerminalAttachStreamEvent) =>
        event.type === "output" && event.data.includes(text);

      const mobile = yield* Stream.toPull(manager.attachOutputStream(input, "mobile"));
      const web = yield* Stream.toPull(
        manager.attachOutputStream({ ...input, maxHistoryBytes: 1024 }, "web"),
      );
      const snapshot = (event: TerminalAttachStreamEvent) => event.type === "snapshot";
      yield* pullUntil(mobile, snapshot);
      yield* pullUntil(web, snapshot);
      yield* emitAndWait("hello\n");
      yield* pullUntil(mobile, output("hello"));
      yield* pullUntil(web, output("hello"));

      yield* emitAndWait(query);
      yield* pullUntil(mobile, output(query));
      yield* manager.write(
        {
          threadId: input.threadId,
          terminalId: input.terminalId,
          data: "\u001b]11;rgb:0/0/0\u001b\\",
        },
        "mobile",
      );
      const flood = "x".repeat(1024 * 1024);
      for (let chunk = 0; chunk < 9; chunk += 1) yield* emitAndWait(`${chunk}${flood}`);

      const recovered = yield* pullUntil(web, snapshot);
      yield* emitAndWait("done");
      recovered.push(...(yield* pullUntil(web, output("done"))));
      expect(recovered.some(output(query))).toBe(false);
    }),
  );

  it.effect("does not resend queries a viewer missed while detached", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const input = openInput();
      yield* manager.open(input);
      const process = ptyAdapter.processes[0]!;
      const emitAndWait = Effect.fnUntraced(function* (data: string) {
        const seen = yield* Deferred.make<void>();
        const stop = yield* manager.subscribe((event) =>
          event.type === "output" && event.data === data
            ? Deferred.succeed(seen, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        process.emitData(data);
        yield* Deferred.await(seen).pipe(Effect.ensuring(Effect.sync(stop)));
      });
      const attach = Effect.fnUntraced(function* (
        extra: { readonly afterSequence?: number; readonly sessionGeneration?: string } = {},
      ) {
        const events: TerminalAttachStreamEvent[] = [];
        const stop = yield* manager.attachStream(
          { ...input, ...extra },
          (event) => Effect.sync(() => events.push(event)),
          undefined,
          "viewer",
        );
        stop();
        return events;
      });

      yield* emitAndWait("hello\n");
      const [first] = yield* attach();
      if (first?.type !== "snapshot") throw new Error("Expected snapshot");
      yield* emitAndWait("\u001b]11;?\u001b\\$ prompt");

      const events = yield* attach({
        afterSequence: first.snapshot.sequence!,
        sessionGeneration: first.snapshot.sessionGeneration!,
      });
      expect(events.map((event) => event.type)).toEqual(["snapshot"]);
    }),
  );

  it.effect(
    "replays only missed output for incremental attach and observe, falling back on reset or eviction",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager(50, { historyByteLimit: 64 });
        const input = openInput();
        yield* manager.open(input);
        const process = ptyAdapter.processes[0]!;
        const emitAndWait = Effect.fnUntraced(function* (data: string) {
          const seen = yield* Deferred.make<number>();
          const stop = yield* manager.subscribe((event) =>
            event.type === "output" && event.data === data
              ? Deferred.succeed(seen, event.sequence ?? 0).pipe(Effect.asVoid)
              : Effect.void,
          );
          process.emitData(data);
          return yield* Deferred.await(seen).pipe(Effect.ensuring(Effect.sync(stop)));
        });

        const seqInitial = yield* emitAndWait("initial-history\n");

        const attachOnce = Effect.fnUntraced(function* (
          extra: {
            readonly afterSequence?: number;
            readonly sessionGeneration?: string;
          } = {},
        ) {
          const events: TerminalAttachStreamEvent[] = [];
          const stop = yield* manager.attachStream({ ...input, ...extra }, (event) =>
            Effect.sync(() => {
              events.push(event);
            }),
          );
          stop();
          const first = events[0];
          if (first?.type !== "snapshot") throw new Error("Expected snapshot");
          return first.snapshot;
        });

        const full = yield* attachOnce();
        expect(full.history).toBe("initial-history\n");
        expect(full.incremental).toBeUndefined();
        expect(full.sessionGeneration).toEqual(expect.any(String));
        expect(full.sequence).toBe(seqInitial);
        const gen1 = full.sessionGeneration!;

        // Caught up: 0 bytes replayed.
        const caughtUp = yield* attachOnce({
          afterSequence: seqInitial,
          sessionGeneration: gen1,
        });
        expect(caughtUp.incremental).toBe(true);
        expect(caughtUp.history).toBe("");
        expect(caughtUp.sequence).toBe(seqInitial);

        // New output after cursor: replays only the delta for both attach and observe.
        yield* emitAndWait("delta-1\n");
        const seqDelta = yield* emitAndWait("delta-2\n");
        const incremental = yield* attachOnce({
          afterSequence: seqInitial,
          sessionGeneration: gen1,
        });
        expect(incremental.incremental).toBe(true);
        expect(incremental.history).toBe("delta-1\ndelta-2\n");
        expect(incremental.sequence).toBe(seqDelta);

        const observedEvents: TerminalAttachStreamEvent[] = [];
        const stopObserve = yield* manager.observeStream(
          {
            threadId: input.threadId,
            terminalId: input.terminalId,
            afterSequence: seqInitial,
            sessionGeneration: gen1,
          },
          (event) => Effect.sync(() => observedEvents.push(event)),
        );
        stopObserve();
        expect(observedEvents[0]).toMatchObject({
          type: "snapshot",
          snapshot: {
            incremental: true,
            history: "delta-1\ndelta-2\n",
            sequence: seqDelta,
            sessionGeneration: gen1,
          },
        });

        // Wrong generation falls back to full snapshot.
        const wrongGen = yield* attachOnce({
          afterSequence: seqInitial,
          sessionGeneration: "stale-generation",
        });
        expect(wrongGen.incremental).toBeUndefined();
        expect(wrongGen.history).toBe("initial-history\ndelta-1\ndelta-2\n");

        // Delta exceeding maxHistoryBytes falls back to bounded full snapshot in both attach and observe.
        const boundedPull = yield* Stream.toPull(
          manager.attachOutputStream(
            { ...input, afterSequence: seqInitial, sessionGeneration: gen1, maxHistoryBytes: 4 },
            "bounded-inc",
          ),
        );
        const [boundedEvent] = yield* boundedPull;
        expect(boundedEvent).toMatchObject({
          type: "snapshot",
          snapshot: { history: "a-2\n" },
        });
        if (boundedEvent?.type === "snapshot") {
          expect(boundedEvent.snapshot.incremental).toBeUndefined();
        }

        const boundedObserved: TerminalAttachStreamEvent[] = [];
        const stopBoundedObserve = yield* manager.observeStream(
          {
            threadId: input.threadId,
            terminalId: input.terminalId,
            afterSequence: seqInitial,
            sessionGeneration: gen1,
            maxHistoryBytes: 4,
          },
          (event) => Effect.sync(() => boundedObserved.push(event)),
        );
        stopBoundedObserve();
        expect(boundedObserved[0]).toMatchObject({
          type: "snapshot",
          snapshot: { history: "a-2\n" },
        });
        if (boundedObserved[0]?.type === "snapshot") {
          expect(boundedObserved[0].snapshot.incremental).toBeUndefined();
        }

        // Overflow recovery (resyncStream) always sends a non-incremental snapshot bounded by maxHistoryBytes.
        const resyncEvents: TerminalAttachStreamEvent[] = [];
        const stopResync = yield* manager.resyncStream(
          {
            threadId: input.threadId,
            terminalId: input.terminalId,
            afterSequence: seqDelta,
            sessionGeneration: gen1,
            maxHistoryBytes: 4,
          },
          (event) => Effect.sync(() => resyncEvents.push(event)),
        );
        stopResync();
        expect(resyncEvents[0]).toMatchObject({
          type: "snapshot",
          snapshot: { history: "a-2\n", sequence: seqDelta, sessionGeneration: gen1 },
        });
        if (resyncEvents[0]?.type === "snapshot") {
          expect(resyncEvents[0].snapshot.incremental).toBeUndefined();
        }

        // Eviction past the 64-byte delta ring falls back to full snapshot.
        yield* emitAndWait("x".repeat(40));
        const seqAfterOverflow = yield* emitAndWait("y".repeat(40));
        const evicted = yield* attachOnce({
          afterSequence: seqInitial,
          sessionGeneration: gen1,
        });
        expect(evicted.incremental).toBeUndefined();
        expect(evicted.history.endsWith("y".repeat(40))).toBe(true);
        const caughtUpAfterOverflow = yield* attachOnce({
          afterSequence: seqAfterOverflow,
          sessionGeneration: gen1,
        });
        expect(caughtUpAfterOverflow.incremental).toBe(true);
        expect(caughtUpAfterOverflow.history).toBe("");

        // Clear rotates sessionGeneration so stale cursors always receive a clean full reset.
        yield* manager.clear({ threadId: input.threadId, terminalId: input.terminalId });
        yield* emitAndWait("after-clear\n");
        const afterClear = yield* attachOnce({
          afterSequence: seqAfterOverflow,
          sessionGeneration: gen1,
        });
        expect(afterClear.incremental).toBeUndefined();
        expect(afterClear.history).toBe("after-clear\n");
        expect(afterClear.sessionGeneration).not.toBe(gen1);
      }),
  );

  it.effect(
    "falls back to a full snapshot when afterSequence lands inside an unfinished escape sequence",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        const input = openInput();
        const opened = yield* manager.open(input);
        const gen = opened.sessionGeneration!;
        const process = ptyAdapter.processes[0]!;
        const emitAndWait = Effect.fnUntraced(function* (data: string) {
          const seen = yield* Deferred.make<number>();
          const stop = yield* manager.subscribe((event) =>
            event.type === "output" && event.data === data
              ? Deferred.succeed(seen, event.sequence ?? 0).pipe(Effect.asVoid)
              : Effect.void,
          );
          process.emitData(data);
          return yield* Deferred.await(seen).pipe(Effect.ensuring(Effect.sync(stop)));
        });

        yield* emitAndWait("before");
        const seqPending = yield* emitAndWait("\u001b[3");
        const seqDone = yield* emitAndWait("1mred\n");

        const eventsPending: TerminalAttachStreamEvent[] = [];
        const stopPending = yield* manager.attachStream(
          { ...input, afterSequence: seqPending, sessionGeneration: gen },
          (event) => Effect.sync(() => eventsPending.push(event)),
        );
        stopPending();
        expect(eventsPending[0]).toMatchObject({
          type: "snapshot",
          snapshot: { history: "before\u001b[31mred\n" },
        });
        if (eventsPending[0]?.type === "snapshot") {
          expect(eventsPending[0].snapshot.incremental).toBeUndefined();
        }

        const eventsDone: TerminalAttachStreamEvent[] = [];
        const stopDone = yield* manager.attachStream(
          { ...input, afterSequence: seqDone, sessionGeneration: gen },
          (event) => Effect.sync(() => eventsDone.push(event)),
        );
        stopDone();
        expect(eventsDone[0]).toMatchObject({
          type: "snapshot",
          snapshot: { history: "", incremental: true, sequence: seqDone },
        });
      }),
  );

  it.effect(
    "replays missed output when activity bumps eventSequence and returns empty incremental delta once caught up on output",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        const input = openInput();
        const opened = yield* manager.open(input);
        const gen = opened.sessionGeneration!;
        const process = ptyAdapter.processes[0]!;
        const emitAndWait = Effect.fnUntraced(function* (data: string) {
          const seen = yield* Deferred.make<number>();
          const stop = yield* manager.subscribe((event) =>
            event.type === "output" && event.data === data
              ? Deferred.succeed(seen, event.sequence ?? 0).pipe(Effect.asVoid)
              : Effect.void,
          );
          process.emitData(data);
          return yield* Deferred.await(seen).pipe(Effect.ensuring(Effect.sync(stop)));
        });
        const attachOnce = Effect.fnUntraced(function* (afterSequence: number) {
          const events: TerminalAttachStreamEvent[] = [];
          const stop = yield* manager.attachStream(
            { ...input, afterSequence, sessionGeneration: gen },
            (event) => Effect.sync(() => events.push(event)),
          );
          stop();
          const first = events[0];
          if (first?.type !== "snapshot") throw new Error("Expected snapshot");
          return first.snapshot;
        });

        const seqBefore = yield* emitAndWait("before\n");
        const seqOutput = yield* emitAndWait("during-race\n");
        // Resize emits an activity event that advances session.eventSequence past seqOutput.
        yield* manager.resize({
          threadId: input.threadId,
          terminalId: input.terminalId,
          cols: 120,
          rows: 40,
        });

        // A client that kept afterSequence at seqBefore (ignoring activity) receives the missed output.
        const missed = yield* attachOnce(seqBefore);
        expect(missed.incremental).toBe(true);
        expect(missed.history).toBe("during-race\n");
        expect(missed.sequence).toBeGreaterThan(seqOutput);

        // A client that already received seqOutput (without advancing on activity) replays 0 bytes.
        const caughtUp = yield* attachOnce(seqOutput);
        expect(caughtUp.incremental).toBe(true);
        expect(caughtUp.history).toBe("");
        expect(caughtUp.sequence).toBe(missed.sequence);
      }),
  );

  const emitAndWaitOutput = (
    manager: TerminalManager.TerminalManager["Service"],
    process: FakePtyProcess,
    data: string,
  ) =>
    Effect.gen(function* () {
      const seen = yield* Deferred.make<number>();
      const stop = yield* manager.subscribe((event) =>
        event.type === "output" && event.data === data
          ? Deferred.succeed(seen, event.sequence ?? 0).pipe(Effect.asVoid)
          : Effect.void,
      );
      process.emitData(data);
      return yield* Deferred.await(seen).pipe(Effect.ensuring(Effect.sync(stop)));
    });

  const attachSnapshot = (
    manager: TerminalManager.TerminalManager["Service"],
    input: Parameters<TerminalManager.TerminalManager["Service"]["attachStream"]>[0],
  ) =>
    Effect.gen(function* () {
      const events: TerminalAttachStreamEvent[] = [];
      const stop = yield* manager.attachStream(input, (event) =>
        Effect.sync(() => {
          events.push(event);
        }),
      );
      stop();
      const first = events[0];
      if (first?.type !== "snapshot") throw new Error("Expected snapshot");
      return { events, snapshot: first.snapshot };
    });

  it.effect(
    "nudges a redraw without emitting an activity event when attaching to a truncated alternate-screen terminal at the same size",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter, getEvents } = yield* createManager(5_000, {
          processKillGraceMs: 0,
        });
        const input = openInput({ cols: 100, rows: 24 });
        const opened = yield* manager.open(input);
        const process = ptyAdapter.processes[0]!;

        yield* emitAndWaitOutput(manager, process, "\u001b[?1049h\u001b[2J");
        const seqBefore = yield* emitAndWaitOutput(
          manager,
          process,
          "x".repeat(DEFAULT_MAX_TERMINAL_BUFFER_BYTES + 1_024),
        );

        const attach = yield* attachSnapshot(manager, {
          ...input,
          maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
        });
        expect(attach.snapshot.sequence).toBe(seqBefore);
        expect(process.resizeCalls).toEqual([{ cols: 99, rows: 24 }]);

        yield* TestClock.adjust("50 millis");
        expect(process.resizeCalls).toEqual([
          { cols: 99, rows: 24 },
          { cols: 100, rows: 24 },
        ]);
        const events = yield* getEvents;
        expect(events.filter((event) => event.type === "activity")).toEqual([]);

        // resyncStream also triggers a redraw after the cooldown expires.
        yield* TestClock.adjust("1 second");
        const resynced: TerminalAttachStreamEvent[] = [];
        const stopResync = yield* manager.resyncStream(
          {
            threadId: input.threadId,
            terminalId: input.terminalId,
            maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
          },
          (event) =>
            Effect.sync(() => {
              resynced.push(event);
            }),
        );
        stopResync();
        const resyncFirst = resynced[0];
        if (resyncFirst?.type !== "snapshot") throw new Error("Expected snapshot");
        expect(resyncFirst.snapshot.sequence).toBe(seqBefore);
        expect(process.resizeCalls).toEqual([
          { cols: 99, rows: 24 },
          { cols: 100, rows: 24 },
          { cols: 99, rows: 24 },
        ]);
        yield* TestClock.adjust("50 millis");
        expect(process.resizeCalls).toEqual([
          { cols: 99, rows: 24 },
          { cols: 100, rows: 24 },
          { cols: 99, rows: 24 },
          { cols: 100, rows: 24 },
        ]);
        const observedAfter: TerminalAttachStreamEvent[] = [];
        const stopObservedAfter = yield* manager.observeStream(
          {
            threadId: input.threadId,
            terminalId: input.terminalId,
            maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
          },
          (event) =>
            Effect.sync(() => {
              observedAfter.push(event);
            }),
        );
        stopObservedAfter();
        const observedFirst = observedAfter[0];
        if (observedFirst?.type !== "snapshot") throw new Error("Expected snapshot");
        expect(observedFirst.snapshot.sequence).toBe(seqBefore);
        expect((yield* getEvents).filter((event) => event.type === "activity")).toEqual([]);
        expect(opened.cols).toBe(100);
        expect(opened.rows).toBe(24);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "nudges a redraw when attaching to a truncated main-screen terminal with a running subprocess",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager(5_000, {
          processKillGraceMs: 0,
          subprocessPollIntervalMs: 1_000,
          subprocessInspector: () =>
            Effect.succeed({
              hasRunningSubprocess: true,
              childCommand: "claude",
              processIds: [9001],
            }),
        });
        const input = openInput({ cols: 80, rows: 24 });
        yield* manager.open(input);
        const process = ptyAdapter.processes[0]!;
        yield* TestClock.adjust("1 second");
        yield* emitAndWaitOutput(
          manager,
          process,
          "y".repeat(DEFAULT_MAX_TERMINAL_BUFFER_BYTES + 1_024),
        );

        yield* attachSnapshot(manager, {
          ...input,
          maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
        });
        expect(process.resizeCalls).toEqual([{ cols: 79, rows: 24 }]);
        yield* TestClock.adjust("50 millis");
        expect(process.resizeCalls).toEqual([
          { cols: 79, rows: 24 },
          { cols: 80, rows: 24 },
        ]);
        yield* manager.close({ threadId: input.threadId });
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "skips redraw nudges when history is complete, cleared, idle, incremental, observed, or resized",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager(5_000, { processKillGraceMs: 0 });
        const input = openInput({ cols: 100, rows: 24 });
        const opened = yield* manager.open(input);
        const process = ptyAdapter.processes[0]!;
        const gen = opened.sessionGeneration!;
        const big = "z".repeat(DEFAULT_MAX_TERMINAL_BUFFER_BYTES + 1_024);

        // Idle shell with truncated output does not nudge.
        yield* emitAndWaitOutput(manager, process, big);
        yield* attachSnapshot(manager, {
          ...input,
          maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
        });
        expect(process.resizeCalls).toEqual([]);

        // Entered then exited alternate screen without a subprocess does not nudge.
        yield* emitAndWaitOutput(manager, process, "\u001b[?1049h");
        yield* emitAndWaitOutput(manager, process, big);
        yield* emitAndWaitOutput(manager, process, "\u001b[?1049l");
        yield* attachSnapshot(manager, {
          ...input,
          maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
        });
        expect(process.resizeCalls).toEqual([]);

        // Active alternate screen with <= maxHistoryBytes total output does not nudge.
        yield* manager.clear({ threadId: input.threadId, terminalId: input.terminalId });
        yield* emitAndWaitOutput(
          manager,
          process,
          `\u001b[?1049h${"a".repeat(DEFAULT_MAX_TERMINAL_BUFFER_BYTES - 16)}`,
        );
        yield* attachSnapshot(manager, {
          ...input,
          maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
        });
        expect(process.resizeCalls).toEqual([]);

        // Truncated alternate screen with a full-screen clear inside the tail does not nudge.
        yield* emitAndWaitOutput(manager, process, big);
        yield* emitAndWaitOutput(manager, process, "\u001b[2Jafter-clear");
        const clearedAttach = yield* attachSnapshot(manager, {
          ...input,
          maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
        });
        expect(process.resizeCalls).toEqual([]);

        // Truncated without clear in tail, but incremental attach does not nudge.
        const seqAfterBig = yield* emitAndWaitOutput(manager, process, big);
        const inc = yield* attachSnapshot(manager, {
          ...input,
          afterSequence: seqAfterBig,
          sessionGeneration: clearedAttach.snapshot.sessionGeneration ?? gen,
          maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
        });
        expect(inc.snapshot.incremental).toBe(true);
        expect(process.resizeCalls).toEqual([]);

        // observeStream never nudges.
        const stopObserve = yield* manager.observeStream(
          {
            threadId: input.threadId,
            terminalId: input.terminalId,
            maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
          },
          () => Effect.void,
        );
        stopObserve();
        expect(process.resizeCalls).toEqual([]);

        // Attaching at a different grid size resizes directly without an extra nudge.
        yield* attachSnapshot(manager, {
          ...input,
          cols: 90,
          rows: 24,
          maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
        });
        yield* TestClock.adjust("50 millis");
        expect(process.resizeCalls).toEqual([{ cols: 90, rows: 24 }]);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "handles split alt-screen escapes, single-column grids, cooldown, resize cancellation, and throwing resize",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager(5_000, { processKillGraceMs: 0 });
        const input = openInput({ cols: 1, rows: 24 });
        yield* manager.open(input);
        const process = ptyAdapter.processes[0]!;

        // Split alternate-screen escape across two chunks still arms tracking; cols === 1 nudges to 2.
        yield* emitAndWaitOutput(manager, process, "\u001b[?104");
        yield* emitAndWaitOutput(manager, process, "9h");
        yield* emitAndWaitOutput(
          manager,
          process,
          "q".repeat(DEFAULT_MAX_TERMINAL_BUFFER_BYTES + 1_024),
        );

        yield* attachSnapshot(manager, {
          ...input,
          maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
        });
        expect(process.resizeCalls).toEqual([{ cols: 2, rows: 24 }]);

        // Rapid second attach within the 1s cooldown does not nudge again.
        yield* attachSnapshot(manager, {
          ...input,
          maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
        });
        expect(process.resizeCalls).toEqual([{ cols: 2, rows: 24 }]);

        yield* TestClock.adjust("50 millis");
        expect(process.resizeCalls).toEqual([
          { cols: 2, rows: 24 },
          { cols: 1, rows: 24 },
        ]);

        // User resize during the 50ms restore window cancels the pending restore.
        yield* TestClock.adjust("1 second");
        yield* attachSnapshot(manager, {
          ...input,
          maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
        });
        expect(process.resizeCalls).toEqual([
          { cols: 2, rows: 24 },
          { cols: 1, rows: 24 },
          { cols: 2, rows: 24 },
        ]);
        yield* manager.resize({
          threadId: input.threadId,
          terminalId: input.terminalId,
          cols: 40,
          rows: 12,
        });
        yield* TestClock.adjust("50 millis");
        expect(process.resizeCalls).toEqual([
          { cols: 2, rows: 24 },
          { cols: 1, rows: 24 },
          { cols: 2, rows: 24 },
          { cols: 40, rows: 12 },
        ]);

        // A throwing process.resize does not fail attachStream.
        yield* TestClock.adjust("1 second");
        const originalResize = process.resize.bind(process);
        process.resize = () => {
          throw new Error("resize boom");
        };
        const afterThrow = yield* attachSnapshot(manager, {
          ...input,
          cols: 40,
          rows: 12,
          maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
        });
        expect(afterThrow.snapshot.cols).toBe(40);
        expect(afterThrow.snapshot.rows).toBe(12);
        process.resize = originalResize;

        // A throwing nudge must not arm the cooldown, so the next attach nudges immediately.
        yield* attachSnapshot(manager, {
          ...input,
          cols: 40,
          rows: 12,
          maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
        });
        expect(process.resizeCalls).toEqual([
          { cols: 2, rows: 24 },
          { cols: 1, rows: 24 },
          { cols: 2, rows: 24 },
          { cols: 40, rows: 12 },
          { cols: 39, rows: 12 },
        ]);
        yield* TestClock.adjust("50 millis");
        expect(process.resizeCalls).toEqual([
          { cols: 2, rows: 24 },
          { cols: 1, rows: 24 },
          { cols: 2, rows: 24 },
          { cols: 40, rows: 12 },
          { cols: 39, rows: 12 },
          { cols: 40, rows: 12 },
        ]);
      }).pipe(Effect.provide(TestClock.layer())),
  );
});
