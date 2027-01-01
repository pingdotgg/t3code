import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as CheckpointShadowRepo from "../vcs/checkpointShadowRepo.ts";
import * as Digest from "effect/crypto/Digest";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  layerTaskFoldersWithGit,
  taskFoldersTestProjectId as projectId,
  type TaskFoldersTestState,
} from "../workspace/TaskFolders.testkit.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as CheckpointCaptureService from "./CheckpointCaptureService.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { makeProviderThread, makeRun, makeThread } from "../../testkit/PersistenceFixtures.ts";
import { makeRollbackAdapter, makeRootTurnNode } from "../../testkit/CheckpointFixtures.ts";

const threadId = ThreadId.make("thread:task-folder-rewind");
const providerThreadId = ProviderThreadId.make("provider-thread:task-folder-rewind");
const providerInstanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "test" };
const branch = "feature/rewind";

interface Options {
  /** The project folder is a repository, so the task folder checks it out; otherwise it is linked. */
  readonly projectIsRepository: boolean;
  /** The thread works in a plain worktree of the project, with `child` as a submodule. */
  readonly submodule?: true;
}

/** What the test supplies before the layer is built; the last commit's events land in `committed`. */
interface State extends TaskFoldersTestState {
  readonly committed: Array<OrchestrationV2DomainEvent>;
  onRollbackThread?: () => Effect.Effect<void>;
}

const layerFor = (state: State) => {
  const layerNode = NodeServices.layer;
  const layerConfig = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const base = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-rewind-worktrees-" }),
      );
      const real = path.join(base, "real");
      yield* fileSystem.makeDirectory(real);
      return { ...config, worktreesDir: real };
    }),
  ).pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-rewind-" })),
    Layer.provide(layerNode),
  );
  const layerGit = GitVcsDriver.layer.pipe(
    Layer.provideMerge(layerConfig),
    Layer.provideMerge(layerNode),
  );
  const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(Layer.provide(layerGit));
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerProjects = ProjectStore.layer.pipe(Layer.provide(layerDatabase));
  const layerRuntime = ProviderReplayHarness.layerWithRegistry(
    { name: "checkpoint-rollback-task-folder" },
    ProviderAdapterRegistry.layerFromAdapters([
      makeRollbackAdapter({
        instanceId: providerInstanceId,
        driver,
        onRollbackThread: () => state.onRollbackThread?.() ?? Effect.void,
      }),
    ]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      settings: {
        providerInstances: {
          [providerInstanceId]: { driver, enabled: true },
        },
      },
    },
  ).pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerNode));
  const layerVcs = VcsDriverRegistry.layer.pipe(
    Layer.provide(VcsProcess.layer.pipe(Layer.provide(layerNode))),
    Layer.provide(layerConfig),
  );
  const layerCheckpointStore = CheckpointStore.layer.pipe(
    Layer.provide(layerVcs),
    Layer.provide(layerNode),
  );
  const layerCheckpoints = Layer.fresh(CheckpointService.layer).pipe(
    Layer.provide(
      Layer.mergeAll(
        IdAllocator.layer,
        layerNode,
        layerCheckpointStore,
        WorkspaceFolders.layer.pipe(
          Layer.provide(Layer.mergeAll(layerProjects, layerTaskFolders, layerGit)),
        ),
      ),
    ),
  );
  const { committed } = state;
  const layerEventSink = Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const realSink = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...realSink,
        commitCommand: (input) =>
          realSink.commitCommand(input).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                committed.splice(0, committed.length, ...input.events);
              }),
            ),
          ),
        write: (input) =>
          realSink.write(input).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                committed.splice(0, committed.length, ...input.events);
              }),
            ),
          ),
      });
    }),
  ).pipe(Layer.provide(layerRuntime));
  const layerWorkflow = GitWorkflow.layerGitOnly.pipe(
    Layer.provide(layerVcs),
    Layer.provide(layerGit),
    Layer.provide(layerNode),
  );
  return Layer.mergeAll(
    layerGit,
    layerTaskFolders,
    layerRuntime,
    layerCheckpoints,
    IdAllocator.layer,
    Layer.fresh(CheckpointCaptureService.layer).pipe(
      Layer.provide(
        Layer.mergeAll(
          layerRuntime,
          layerCheckpoints,
          layerEventSink,
          IdAllocator.layer,
          ThreadCommandExecutor.layer,
        ),
      ),
    ),
    Layer.fresh(CheckpointRollbackService.layer).pipe(
      Layer.provide(
        Layer.mergeAll(
          layerRuntime,
          layerCheckpoints,
          layerEventSink,
          layerWorkflow,
          IdAllocator.layer,
          layerProjects,
          layerTaskFolders,
          layerConfig,
          layerNode,
          ServerSettings.layerTest(),
          ThreadCommandExecutor.layer,
        ),
      ),
    ),
  ).pipe(Layer.provideMerge(NodeCrypto.layer));
};

/**
 * A worktree thread of a project tracking the `api` and `web` repositories, on real Git. `api`
 * sits inside the project folder and `web` beside it.
 */
const taskFolderThread = Effect.fn(function* (state: State, options: Options) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const checkpoints = yield* CheckpointService.CheckpointServiceV2;
  const capture = yield* CheckpointCaptureService.CheckpointCaptureServiceV2;
  const rollbacks = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const { committed } = state;
  const now = yield* DateTime.now;
  const tmp = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-rewind-" }),
  );
  const run = (cwd: string, ...args: ReadonlyArray<string>) =>
    git.execute({ operation: "rewind-test", cwd, args }).pipe(
      Effect.map((result) => result.stdout.trim()),
      Effect.orDie,
    );
  const digest = yield* Digest.Digest;
  const { checkpointReposDir } = yield* ServerConfig.ServerConfig;
  const runCheckpoint = (cwd: string, ...args: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const common = yield* run(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");
      const shadow = yield* CheckpointShadowRepo.shadowRepoFor(
        digest,
        path,
        checkpointReposDir,
        yield* fileSystem.realPath(common),
      );
      return yield* run(
        shadow.repoDir,
        ...CheckpointShadowRepo.gitDirArgs(shadow.repoDir),
        ...args,
      );
    }).pipe(Effect.orDie);
  const write = (file: string, contents: string) =>
    fileSystem
      .makeDirectory(path.dirname(file), { recursive: true })
      .pipe(Effect.andThen(fileSystem.writeFileString(file, contents)), Effect.orDie);
  const read = (file: string) =>
    fileSystem.readFileString(file).pipe(Effect.orElseSucceed(() => null));
  const repository = Effect.fnUntraced(function* (folder: string) {
    yield* write(path.join(folder, "README.md"), "start\n");
    yield* run(folder, "init", "-b", "main");
    yield* run(folder, "config", "user.email", "rewind@example.test");
    yield* run(folder, "config", "user.name", "Rewind");
    yield* run(folder, "add", ".");
    yield* run(folder, "commit", "-m", "initial");
  });
  const shop = path.join(tmp, "shop");
  yield* write(path.join(shop, "AGENTS.md"), "rules\n");
  if (options.projectIsRepository) yield* repository(shop);
  yield* repository(path.join(shop, "api"));
  yield* repository(path.join(tmp, "web"));
  state.workspaceRoot = shop;
  state.trackedFolders = [
    { path: path.join(shop, "api"), name: "api" },
    { path: path.join(tmp, "web"), name: "web" },
  ];
  const plan = yield* taskFolders.plan({ projectId });
  // On the live clock a new worktree swaps in a refreshed index a second later, briefly holding
  // index.lock; a rewind landing then fails. The test clock keeps that refresh in the foreground.
  const { taskFolder } = yield* taskFolders
    .create({
      plan: plan!,
      branch,
      projectStart: { refName: "main", baseRefName: "main" },
      startFromOrigin: false,
      projectCommands: "permitted",
    })
    .pipe(Effect.provide(TestClock.layer()));
  let worktreePath = taskFolder.projectPath;
  if (options.submodule) {
    const allowFile = ["-c", "protocol.file.allow=always"];
    yield* repository(path.join(tmp, "library"));
    yield* run(shop, ...allowFile, "submodule", "add", path.join(tmp, "library"), "child");
    yield* run(shop, "commit", "-m", "add child");
    worktreePath = path.join(tmp, "worktree");
    yield* run(shop, "worktree", "add", "-b", "feature/submodule", worktreePath);
    yield* run(worktreePath, ...allowFile, "submodule", "update", "--init");
  }
  const folders = {
    shop: worktreePath,
    api: path.join(worktreePath, "api"),
    web: path.join(taskFolder.root, "web"),
  };

  const rootScope = yield* checkpoints.prepareRootRunScope({
    threadId,
    runId: RunId.make("run:rewind:1"),
    rootNodeId: NodeId.make("node:rewind:1"),
    providerThreadId,
    cwd: worktreePath,
    createdAt: now,
  });
  let sequence = 0;
  type EventInput<Event = OrchestrationV2DomainEvent> = Event extends OrchestrationV2DomainEvent
    ? Omit<Event, "id" | "occurredAt" | "threadId">
    : never;
  const apply = (event: EventInput) =>
    store
      .apply({
        ...event,
        id: EventId.make(`event:rewind:${sequence++}`),
        threadId,
        occurredAt: now,
      } as OrchestrationV2DomainEvent)
      .pipe(Effect.orDie);
  yield* apply({
    type: "thread.created",
    payload: makeThread(threadId, now, {
      projectId,
      title: "Rewind",
      providerInstanceId,
      modelSelection,
      branch,
      worktreePath,
      activeProviderThreadId: providerThreadId,
    }),
  });
  yield* apply({
    type: "provider-thread.updated",
    payload: makeProviderThread(threadId, providerThreadId, now, {
      driver,
      providerInstanceId,
      providerSessionId: ProviderSessionId.make("provider-session:rewind"),
    }),
  });
  yield* apply({ type: "checkpoint-scope.created", payload: rootScope });

  /** One turn: baseline, the turn's edits, then the capture. Returns the files each folder recorded. */
  const turn = Effect.fnUntraced(function* (ordinal: number, edits: Effect.Effect<void>) {
    const key = String(ordinal);
    const runId = RunId.make(`run:rewind:${key}`);
    const nodeId = NodeId.make(`node:rewind:${key}`);
    const attemptId = RunAttemptId.make(`attempt:rewind:${key}`);
    const turnId = ProviderTurnId.make(`turn:rewind:${key}`);
    yield* apply({
      type: "run.created",
      payload: makeRun(threadId, runId, now, {
        ordinal,
        providerInstanceId,
        modelSelection,
        providerThreadId,
        userMessageId: MessageId.make(`message:rewind:${key}`),
        rootNodeId: nodeId,
        activeAttemptId: attemptId,
        status: "waiting",
      }),
    });
    yield* apply({
      type: "node.updated",
      payload: {
        ...makeRootTurnNode(threadId, runId, nodeId, rootScope.id, providerThreadId, now, {
          status: "waiting",
        }),
        providerTurnId: turnId,
      },
    });
    yield* apply({
      type: "run-attempt.created",
      runId,
      payload: {
        id: attemptId,
        runId,
        attemptOrdinal: 1,
        rootNodeId: nodeId,
        providerInstanceId,
        providerThreadId,
        providerTurnId: turnId,
        reason: "initial",
        status: "completed",
        startedAt: now,
        completedAt: now,
      },
    });
    yield* apply({
      type: "provider-turn.updated",
      payload: {
        id: turnId,
        providerThreadId,
        nodeId,
        runAttemptId: attemptId,
        nativeTurnRef: { driver, nativeId: `native-turn:${key}`, strength: "strong" },
        ordinal,
        status: "completed",
        startedAt: now,
        completedAt: now,
      },
    });
    yield* checkpoints
      .captureBaseline({
        scope: rootScope,
        ordinalWithinScope: ordinal - 1,
        thread: { projectId, worktreePath },
      })
      .pipe(Effect.orDie);
    yield* edits;
    yield* capture.execute({ threadId, runId, scopeId: rootScope.id }).pipe(Effect.orDie);
    const scopes = yield* recordedScopes;
    return Object.fromEntries(
      committed.flatMap((event) =>
        event.type === "checkpoint.captured" && event.payload.runId !== null
          ? [
              [
                scopes.get(event.payload.scopeId) ?? "shop",
                event.payload.files.map((file) => file.path),
              ],
            ]
          : [],
      ),
    );
  });
  const records = store
    .getThreadRecords(threadId, ["runs", "checkpoints", "checkpointScopes"])
    .pipe(Effect.orDie);
  const recordedScopes = records.pipe(
    Effect.map(
      ({ checkpointScopes }) =>
        new Map(
          checkpointScopes.flatMap((scope) =>
            scope.label === undefined ? [] : [[scope.id, scope.label] as const],
          ),
        ),
    ),
  );
  /** Rewinds to the end of run `ordinal`, restoring files. */
  const rewind = Effect.fnUntraced(function* (
    ordinal: number,
    requestId?: CommandId,
    requestedAt?: DateTime.Utc,
  ) {
    const checkpointId = yield* ids.allocate
      .checkpoint({ checkpointScopeId: rootScope.id, name: String(ordinal) })
      .pipe(Effect.orDie);
    yield* rollbacks.execute({
      threadId,
      providerThreadId,
      checkpointId,
      scopeId: rootScope.id,
      ...(requestId === undefined ? {} : { requestId }),
      ...(requestedAt === undefined ? {} : { requestedAt }),
    });
  });
  /** Run statuses by ordinal, and each folder's checkpoint statuses by ordinal. */
  const recorded = Effect.gen(function* () {
    const { runs, checkpoints: all } = yield* records;
    const scopes = yield* recordedScopes;
    const statuses: Record<string, Record<number, string>> = {};
    for (const checkpoint of all) {
      (statuses[scopes.get(checkpoint.scopeId) ?? "shop"] ??= {})[checkpoint.ordinalWithinScope] =
        checkpoint.status;
    }
    return {
      runs: runs.toSorted((left, right) => left.ordinal - right.ordinal).map((run) => run.status),
      checkpoints: statuses,
    };
  });
  return {
    path,
    fileSystem,
    run,
    runCheckpoint,
    write,
    read,
    folders,
    taskFolder,
    turn,
    rewind,
    onRollbackThread: (hook: () => Effect.Effect<void>) => {
      state.onRollbackThread = hook;
    },
    recorded,
    records,
    apply,
  };
});

const withThread = <A, E>(
  options: Options,
  test: (
    thread: Effect.Success<ReturnType<typeof taskFolderThread>>,
  ) => Effect.Effect<A, E, Layer.Success<ReturnType<typeof layerFor>>>,
) => {
  const state: State = { workspaceRoot: "/unset", trackedFolders: [], thread: null, committed: [] };
  return taskFolderThread(state, options).pipe(
    Effect.flatMap(test),
    Effect.provide(layerFor(state)),
    Effect.scoped,
  );
};

it.live("rewinds the project folder and every repository a discarded turn changed", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read } = thread;
      const file = (folder: keyof typeof folders, name = "a.txt") =>
        path.join(folders[folder], name);
      yield* thread.turn(
        1,
        Effect.all([write(file("shop"), "1"), write(file("api"), "1"), write(file("web"), "1")]),
      );
      yield* thread.turn(2, Effect.all([write(file("shop"), "2"), write(file("api"), "2")]));
      yield* thread.turn(
        3,
        Effect.all([
          write(file("shop", "new.txt"), "3"),
          write(file("api", "new.txt"), "3"),
          write(file("web"), "3"),
        ]),
      );

      yield* thread.rewind(1);

      assert.deepEqual(
        yield* Effect.all([
          read(file("shop")),
          read(file("shop", "new.txt")),
          read(file("api")),
          read(file("api", "new.txt")),
          read(file("web")),
        ]),
        ["1", null, "1", null, "1"],
      );
      // The project folder's restore left the worktree inside it checked out.
      assert.equal(yield* thread.run(folders.api, "rev-parse", "--abbrev-ref", "HEAD"), branch);
      const recorded = yield* thread.recorded;
      assert.deepEqual(recorded.runs, ["completed", "rolled_back", "rolled_back"]);
      assert.deepEqual(recorded.checkpoints, {
        shop: { 0: "ready", 1: "ready", 2: "stale", 3: "stale" },
        api: { 0: "ready", 1: "ready", 2: "stale", 3: "stale" },
        web: { 0: "ready", 1: "ready", 2: "stale", 3: "stale" },
      });

      // The next turn starts from what the rewind restored, in every folder.
      assert.deepEqual(yield* thread.turn(4, write(file("api"), "again")), {
        shop: [],
        api: ["a.txt"],
      });
    }),
  ),
);

it.live("rewinds a linked project folder's repositories to how each was before the turn", () =>
  withThread({ projectIsRepository: false }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read } = thread;
      yield* thread.turn(1, write(path.join(folders.api, "a.txt"), "1"));
      yield* thread.turn(2, write(path.join(folders.api, "a.txt"), "2"));
      // The first turn to change web: it has no checkpoint at the turn the rewind goes back to.
      yield* thread.turn(3, write(path.join(folders.web, "a.txt"), "3"));
      assert.deepEqual((yield* thread.recorded).checkpoints, {
        shop: { 0: "missing", 1: "missing", 2: "missing", 3: "missing" },
        api: { 0: "ready", 1: "ready", 2: "ready" },
        web: { 2: "ready", 3: "ready" },
      });

      yield* thread.rewind(1);

      assert.deepEqual(
        yield* Effect.all([
          read(path.join(folders.api, "a.txt")),
          read(path.join(folders.web, "a.txt")),
          read(path.join(folders.web, "README.md")),
          read(path.join(folders.shop, "AGENTS.md")),
        ]),
        ["1", null, "start\n", "rules\n"],
      );
      assert.deepEqual((yield* thread.recorded).runs, ["completed", "rolled_back", "rolled_back"]);
      // A turn that changes only web lists web's file alone, against what the rewind left.
      assert.deepEqual(yield* thread.turn(4, write(path.join(folders.web, "b.txt"), "again")), {
        shop: [],
        web: ["b.txt"],
      });
    }),
  ),
);

it.live("names the repositories a rewind could not restore when a baseline is lost", () =>
  withThread({ projectIsRepository: false }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read } = thread;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      yield* thread.turn(1, write(path.join(folders.api, "a.txt"), "1"));
      yield* thread.turn(2, write(path.join(folders.api, "a.txt"), "2"));
      yield* thread.turn(3, write(path.join(folders.web, "a.txt"), "3"));
      // web's only record of how it was before turn 3 is lost.
      const { checkpoints, checkpointScopes } = yield* thread.records;
      const web = checkpointScopes.find((scope) => scope.label === "web")!;
      const baseline = checkpoints.find(
        (checkpoint) => checkpoint.scopeId === web.id && checkpoint.runId === null,
      )!;
      yield* thread.apply({
        type: "checkpoint.captured",
        nodeId: baseline.nodeId,
        payload: { ...baseline, status: "missing" },
      });
      const ran = checkpoints.find(
        (checkpoint) => checkpoint.scopeId === web.id && checkpoint.runId !== null,
      )!;
      yield* thread.apply({
        type: "checkpoint.captured",
        nodeId: ran.nodeId,
        payload: { ...ran, status: "ready" },
      });
      const requestId = CommandId.make("command:rewind:unrestored");

      yield* thread.rewind(1, requestId);

      assert.deepEqual(
        yield* Effect.all([
          read(path.join(folders.api, "a.txt")),
          read(path.join(folders.web, "a.txt")),
        ]),
        ["1", "3"],
      );
      assert.deepEqual((yield* store.getThread(threadId)).rollbackUnrestored, {
        requestId,
        repositories: ["web"],
      });
    }),
  ),
);

it.live("puts restored folders back when a later folder's restore fails", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read, taskFolder } = thread;
      const edit = (contents: string) =>
        Effect.all([
          write(path.join(folders.shop, "a.txt"), contents),
          write(path.join(folders.api, "a.txt"), contents),
          write(path.join(folders.web, "a.txt"), contents),
        ]);
      yield* thread.turn(1, edit("1"));
      yield* thread.turn(2, edit("2"));
      // Repositories restore in the order the task folder lists them: the last one's fails.
      const last = taskFolder.repositories.at(-1)!.worktreePath;
      const lock = path.resolve(
        last,
        yield* thread.run(last, "rev-parse", "--git-path", "index.lock"),
      );
      // Staged for a commit, then edited again.
      for (const cwd of Object.values(folders)) {
        yield* write(path.join(cwd, "staged.txt"), "staged");
        yield* thread.run(cwd, "add", "a.txt", "staged.txt");
        yield* write(path.join(cwd, "staged.txt"), "edited");
      }
      const staging = Effect.forEach(Object.values(folders), (cwd) =>
        Effect.all([
          thread.run(cwd, "ls-files", "--stage"),
          thread.run(cwd, "status", "--porcelain"),
        ]),
      );
      const before = yield* staging;
      // Inject the lock after preflight validation passes so checkpoints.restore hits it partway.
      let rollbackRan = false;
      thread.onRollbackThread(() =>
        Effect.sync(() => {
          rollbackRan = true;
        }).pipe(Effect.andThen(write(lock, ""))),
      );

      const failed = yield* thread.rewind(1).pipe(Effect.flip);

      assert.isTrue(rollbackRan);
      assert.equal(failed.reason, "unexpected-failure");
      assert.deepEqual(
        yield* Effect.all([
          read(path.join(folders.shop, "a.txt")),
          read(path.join(folders.api, "a.txt")),
          read(path.join(folders.web, "a.txt")),
        ]),
        ["2", "2", "2"],
      );
      assert.deepEqual(yield* staging, before);
      const recorded = yield* thread.recorded;
      assert.deepEqual(recorded.runs, ["completed", "completed"]);
      assert.deepEqual(recorded.checkpoints.api, { 0: "ready", 1: "ready", 2: "ready" });
    }),
  ),
);

it.live("a failed rewind keeps edits made after an earlier rewind that could not be undone", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read, fileSystem } = thread;
      const file = path.join(folders.web, "a.txt");
      const newer = path.join(folders.web, "b.txt");
      const lockOf = (cwd: string) =>
        thread
          .run(cwd, "rev-parse", "--git-path", "index.lock")
          .pipe(Effect.map((lock) => path.resolve(cwd, lock)));
      const webLock = yield* lockOf(folders.web);
      const apiLock = yield* lockOf(folders.api);
      const edit = (contents: string) =>
        Effect.all([write(file, contents), write(path.join(folders.api, "a.txt"), contents)]);
      yield* thread.turn(1, edit("1"));
      yield* thread.turn(2, edit("2"));
      // Locked after preflight, web can be neither restored nor put back.
      thread.onRollbackThread(() => write(webLock, ""));
      yield* thread.rewind(1, CommandId.make("command:rewind:first")).pipe(Effect.flip);
      yield* fileSystem.remove(webLock);
      assert.equal(yield* read(file), "2");

      yield* write(file, "newer edit");
      yield* write(newer, "newer file");
      thread.onRollbackThread(() => write(apiLock, ""));
      yield* thread.rewind(1, CommandId.make("command:rewind:second")).pipe(Effect.flip);

      assert.deepEqual(yield* Effect.all([read(file), read(newer)]), ["newer edit", "newer file"]);

      // The first attempt's snapshot stays until a rewind succeeds.
      const preRewindFiles = thread
        .runCheckpoint(folders.web, "for-each-ref", "--format=%(refname)", "refs/t3")
        .pipe(
          Effect.map((refs) => refs.split("\n").filter((ref) => ref.includes("/pre-rewind"))),
          Effect.flatMap(
            Effect.forEach((ref) => thread.runCheckpoint(folders.web, "show", `${ref}:a.txt`)),
          ),
        );
      assert.deepEqual(yield* preRewindFiles, ["2"]);
      yield* fileSystem.remove(apiLock);
      thread.onRollbackThread(() => Effect.void);
      yield* thread.rewind(1, CommandId.make("command:rewind:third"));
      assert.deepEqual(yield* Effect.all([read(file), read(newer)]), ["1", null]);
      assert.deepEqual(yield* preRewindFiles, []);
    }),
  ),
);

/** A repository's file after a rewind left it partly restored and a second rewind failed. */
const fileAfterSecondFailure = (options: {
  readonly firstByOlderServer: boolean;
  readonly secondIsNewRequest: boolean;
}) =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, write, read, fileSystem, taskFolder } = thread;
      // Repositories restore in the order the task folder lists them, and that order varies. The
      // second rewind has to reach the first one before it fails on the last.
      const first = taskFolder.repositories[0]!.worktreePath;
      const last = taskFolder.repositories.at(-1)!.worktreePath;
      const file = path.join(first, "a.txt");
      const lockOf = (cwd: string) =>
        thread
          .run(cwd, "rev-parse", "--git-path", "index.lock")
          .pipe(Effect.map((lock) => path.resolve(cwd, lock)));
      const firstLock = yield* lockOf(first);
      const lastLock = yield* lockOf(last);
      const edit = (contents: string) =>
        Effect.all([write(file, contents), write(path.join(last, "a.txt"), contents)]);
      yield* thread.turn(1, edit("1"));
      yield* thread.turn(2, edit("2"));
      const requestId = CommandId.make("command:rewind:retried");
      const requestedAt = yield* DateTime.now;
      thread.onRollbackThread(() => write(firstLock, ""));
      // Older servers named the snapshot without the request, as a rewind without an id does.
      yield* thread
        .rewind(1, options.firstByOlderServer ? undefined : requestId, requestedAt)
        .pipe(Effect.flip);
      yield* fileSystem.remove(firstLock);

      // Stands in for a folder the first attempt left partly restored.
      yield* write(file, "partly restored");
      thread.onRollbackThread(() => write(lastLock, ""));
      yield* thread
        .rewind(
          1,
          requestId,
          options.secondIsNewRequest ? DateTime.add(requestedAt, { minutes: 1 }) : requestedAt,
        )
        .pipe(Effect.flip);

      return yield* read(file);
    }),
  );

it.live("a retried rewind puts back the files from before its first attempt", () =>
  Effect.gen(function* () {
    const contents = yield* fileAfterSecondFailure({
      firstByOlderServer: false,
      secondIsNewRequest: false,
    });
    assert.equal(contents, "2");
  }),
);

it.live("a rewind replayed after a server update puts back the files from before it began", () =>
  Effect.gen(function* () {
    const contents = yield* fileAfterSecondFailure({
      firstByOlderServer: true,
      secondIsNewRequest: false,
    });
    assert.equal(contents, "2");
  }),
);

it.live("a new rewind does not put back a snapshot an older server's failed rewind left", () =>
  Effect.gen(function* () {
    const contents = yield* fileAfterSecondFailure({
      firstByOlderServer: true,
      secondIsNewRequest: true,
    });
    assert.equal(contents, "partly restored");
  }),
);

it.live("restores a task folder storage cleanup removed before rewinding it", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read, taskFolder, fileSystem } = thread;
      const taskFolders = yield* TaskFolders.TaskFolders;
      const edit = (contents: string) =>
        Effect.all([
          write(path.join(folders.api, "a.txt"), contents),
          write(path.join(folders.web, "a.txt"), contents),
        ]);
      yield* thread.turn(1, edit("1"));
      yield* thread.turn(2, edit("2"));
      yield* thread.run(folders.api, "switch", "-c", "feature/api");
      const removal = yield* taskFolders.remove({
        root: taskFolder.root,
        force: true,
        forget: false,
        resumeBranch: branch,
        projectCommands: "permitted",
      });
      assert.deepEqual(removal.kept, []);
      assert.isFalse(yield* fileSystem.exists(taskFolder.root));

      yield* thread.rewind(1);

      assert.deepEqual(
        yield* Effect.all([
          read(path.join(folders.shop, "AGENTS.md")),
          read(path.join(folders.api, "a.txt")),
          read(path.join(folders.web, "a.txt")),
        ]),
        ["rules\n", "1", "1"],
      );
      assert.equal(yield* thread.run(folders.web, "rev-parse", "--abbrev-ref", "HEAD"), branch);
      assert.equal(
        yield* thread.run(folders.api, "rev-parse", "--abbrev-ref", "HEAD"),
        "feature/api",
      );
      assert.equal(
        yield* thread.run(folders.api, "for-each-ref", "refs/t3/removed-worktrees/"),
        "",
      );
    }),
  ),
);

it.live("a second rewind does not name a repository the first rewind already restored", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read } = thread;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      yield* thread.turn(1, write(path.join(folders.api, "a.txt"), "1"));
      yield* thread.turn(2, write(path.join(folders.web, "a.txt"), "2"));
      yield* thread.rewind(0, CommandId.make("command:rewind:first"));
      assert.isUndefined((yield* store.getThread(threadId)).rollbackUnrestored);
      yield* thread.turn(3, write(path.join(folders.api, "a.txt"), "3"));

      yield* thread.rewind(0, CommandId.make("command:rewind:second"));

      assert.deepEqual(
        yield* Effect.all([
          read(path.join(folders.api, "a.txt")),
          read(path.join(folders.web, "a.txt")),
        ]),
        [null, null],
      );
      assert.isUndefined((yield* store.getThread(threadId)).rollbackUnrestored);
    }),
  ),
);

it.live("a rewind marks a discarded turn's failed repository snapshot stale", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write } = thread;
      yield* thread.turn(1, write(path.join(folders.api, "a.txt"), "1"));
      yield* thread.turn(2, write(path.join(folders.web, "a.txt"), "2"));
      // web's snapshot of turn 2 failed to capture.
      const { checkpoints, checkpointScopes } = yield* thread.records;
      const web = checkpointScopes.find((scope) => scope.label === "web")!;
      const ran = checkpoints.find(
        (checkpoint) => checkpoint.scopeId === web.id && checkpoint.runId !== null,
      )!;
      yield* thread.apply({
        type: "checkpoint.captured",
        nodeId: ran.nodeId,
        payload: { ...ran, status: "error" },
      });

      yield* thread.rewind(1);

      assert.equal((yield* thread.recorded).checkpoints.web?.[2], "stale");
    }),
  ),
);

it.live("a rewind marks a linked project folder's discarded root checkpoints stale", () =>
  withThread({ projectIsRepository: false }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write } = thread;
      yield* thread.turn(1, write(path.join(folders.api, "a.txt"), "1"));
      yield* thread.turn(2, write(path.join(folders.api, "a.txt"), "2"));
      yield* thread.turn(3, write(path.join(folders.api, "a.txt"), "3"));

      yield* thread.rewind(1);

      assert.deepEqual((yield* thread.recorded).checkpoints.shop, {
        0: "missing",
        1: "missing",
        2: "stale",
        3: "stale",
      });
    }),
  ),
);

it.live("a plain worktree's rewind names a submodule whose snapshot was refused", () =>
  withThread({ projectIsRepository: true, submodule: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read } = thread;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const child = path.join(folders.shop, "child");
      const files = [path.join(folders.shop, "a.txt"), path.join(child, "a.txt")] as const;
      const edit = (contents: string) =>
        Effect.forEach(files, (file) => write(file, contents), { discard: true });
      const contents = Effect.forEach(files, read);
      yield* thread.turn(1, edit("1"));
      yield* thread.turn(2, edit("2"));
      // As a refused capture leaves it: an error on record, and no ref in the submodule.
      const { checkpoints, checkpointScopes } = yield* thread.records;
      const childScope = checkpointScopes.find((scope) => scope.label === "child")!;
      for (const checkpoint of checkpoints) {
        if (checkpoint.ordinalWithinScope !== 2) continue;
        yield* thread.runCheckpoint(child, "update-ref", "-d", checkpoint.ref);
        if (checkpoint.scopeId !== childScope.id) continue;
        yield* thread.apply({
          type: "checkpoint.captured",
          nodeId: checkpoint.nodeId,
          payload: { ...checkpoint, status: "error", files: [] },
        });
      }
      yield* thread.turn(3, edit("3"));
      const requestId = CommandId.make("command:rewind:submodule");

      yield* thread.rewind(2, requestId);

      assert.deepEqual(yield* contents, ["2", "3"]);
      assert.deepEqual((yield* store.getThread(threadId)).rollbackUnrestored, {
        requestId,
        repositories: ["child"],
      });

      yield* thread.rewind(1);

      assert.deepEqual(yield* contents, ["1", "1"]);
    }),
  ),
);

it.live(
  "a plain worktree's rewind completes when a submodule's snapshots went with its checkout",
  () =>
    withThread({ projectIsRepository: true, submodule: true }, (thread) =>
      Effect.gen(function* () {
        const { path, folders, write, read } = thread;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const child = path.join(folders.shop, "child");
        const files = [path.join(folders.shop, "a.txt"), path.join(child, "a.txt")] as const;
        const edit = (contents: string) =>
          Effect.forEach(files, (file) => write(file, contents), { discard: true });
        yield* thread.turn(1, edit("1"));
        yield* thread.turn(2, edit("2"));
        for (const { ref } of (yield* thread.records).checkpoints) {
          yield* thread.runCheckpoint(child, "update-ref", "-d", ref);
        }
        const requestId = CommandId.make("command:rewind:recreated");

        yield* thread.rewind(1, requestId);

        assert.deepEqual(yield* Effect.forEach(files, read), ["1", "2"]);
        assert.deepEqual((yield* store.getThread(threadId)).rollbackUnrestored, {
          requestId,
          repositories: ["child"],
        });
      }),
    ),
);

it.live("a plain worktree's rewind restores a submodule its own records missed a turn of", () =>
  withThread({ projectIsRepository: true, submodule: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read } = thread;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const file = path.join(folders.shop, "child", "README.md");
      yield* thread.turn(1, write(path.join(folders.shop, "a.txt"), "1"));
      yield* thread.turn(2, write(file, "two\n"));
      yield* thread.turn(3, write(file, "three\n"));
      // A restart during turn 2 leaves only the baseline turn 3 took.
      const { checkpoints, checkpointScopes } = yield* thread.records;
      const childScope = checkpointScopes.find((scope) => scope.label === "child")!;
      for (const checkpoint of checkpoints) {
        if (checkpoint.scopeId !== childScope.id || checkpoint.ordinalWithinScope === 3) continue;
        yield* thread.apply({
          type: "checkpoint.captured",
          nodeId: checkpoint.nodeId,
          payload:
            checkpoint.ordinalWithinScope === 2
              ? { ...checkpoint, runId: null }
              : { ...checkpoint, status: "stale" },
        });
      }

      yield* thread.rewind(1, CommandId.make("command:rewind:gap"));

      assert.equal(yield* read(file), "start\n");
      assert.isUndefined((yield* store.getThread(threadId)).rollbackUnrestored);
    }),
  ),
);

it.live("a plain worktree's rewind is refused while a submodule it would restore is locked", () =>
  withThread({ projectIsRepository: true, submodule: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read } = thread;
      const child = path.join(folders.shop, "child");
      const files = [path.join(folders.shop, "a.txt"), path.join(child, "a.txt")] as const;
      const edit = (contents: string) =>
        Effect.forEach(files, (file) => write(file, contents), { discard: true });
      yield* thread.turn(1, edit("1"));
      yield* thread.turn(2, edit("2"));
      const lock = yield* thread.run(child, "rev-parse", "--git-path", "index.lock");
      yield* write(path.resolve(child, lock), "");

      yield* thread.rewind(1).pipe(Effect.flip);

      assert.deepEqual(yield* Effect.forEach(files, read), ["2", "2"]);
      assert.deepEqual((yield* thread.recorded).runs, ["completed", "completed"]);
    }),
  ),
);
