import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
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
}

/** What the test supplies before the layer is built; the last commit's events land in `committed`. */
interface State extends TaskFoldersTestState {
  readonly committed: Array<OrchestrationV2DomainEvent>;
  readonly rollbackCalls?: Array<ProviderAdapter.ProviderAdapterRollbackThreadInput>;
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
        onRollbackThread: (input) =>
          Effect.sync(() => {
            state.rollbackCalls?.push(input);
          }),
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
  const worktreePath = taskFolder.projectPath;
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
  const rewind = Effect.fnUntraced(function* (ordinal: number, requestId?: CommandId) {
    const checkpointId = yield* ids.allocate
      .checkpoint({ checkpointScopeId: rootScope.id, name: String(ordinal) })
      .pipe(Effect.orDie);
    yield* rollbacks.execute({
      threadId,
      providerThreadId,
      checkpointId,
      scopeId: rootScope.id,
      ...(requestId === undefined ? {} : { requestId }),
    });
  });
  const checkpointIdFor = (ordinal: number) =>
    ids.allocate
      .checkpoint({ checkpointScopeId: rootScope.id, name: String(ordinal) })
      .pipe(Effect.orDie);
  const preview = Effect.fnUntraced(function* (ordinal: number) {
    const checkpointId = yield* checkpointIdFor(ordinal);
    return yield* rollbacks.previewScopedRollback({
      threadId,
      scopeId: rootScope.id,
      checkpointId,
    });
  });
  const rewindScoped = Effect.fnUntraced(function* (
    ordinal: number,
    scopedRestore: Parameters<typeof rollbacks.execute>[0]["scopedRestore"],
    requestId?: CommandId,
  ) {
    const checkpointId = yield* checkpointIdFor(ordinal);
    yield* rollbacks.execute({
      threadId,
      providerThreadId,
      checkpointId,
      scopeId: rootScope.id,
      restoreFiles: true,
      ...(scopedRestore === undefined ? {} : { scopedRestore }),
      ...(requestId === undefined ? {} : { requestId }),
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
    write,
    read,
    folders,
    taskFolder,
    turn,
    rewind,
    checkpointIdFor,
    preview,
    rewindScoped,
    recorded,
    records,
    apply,
  };
});

const withThread = <A, E>(
  options: Options,
  test: (
    thread: Effect.Success<ReturnType<typeof taskFolderThread>>,
    state: State,
  ) => Effect.Effect<A, E, Layer.Success<ReturnType<typeof layerFor>>>,
) => {
  const state: State = {
    workspaceRoot: "/unset",
    trackedFolders: [],
    thread: null,
    committed: [],
    rollbackCalls: [],
  };
  return taskFolderThread(state, options).pipe(
    Effect.flatMap((thread) => test(thread, state)),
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
      yield* write(lock, "");

      const failed = yield* thread.rewind(1).pipe(Effect.flip);

      assert.equal(failed.reason, "unexpected-failure");
      assert.deepEqual(
        yield* Effect.all([
          read(path.join(folders.shop, "a.txt")),
          read(path.join(folders.api, "a.txt")),
          read(path.join(folders.web, "a.txt")),
        ]),
        ["2", "2", "2"],
      );
      const recorded = yield* thread.recorded;
      assert.deepEqual(recorded.runs, ["completed", "completed"]);
      assert.deepEqual(recorded.checkpoints.api, { 0: "ready", 1: "ready", 2: "ready" });
    }),
  ),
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
      const removal = yield* taskFolders.remove({
        root: taskFolder.root,
        force: true,
        forget: false,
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

it.live("previews scoped rollback grouped by repository and flags missing latest checkpoints", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write } = thread;
      yield* thread.turn(
        1,
        Effect.all([
          write(path.join(folders.shop, "root.txt"), "1"),
          write(path.join(folders.api, "api.txt"), "1"),
          write(path.join(folders.web, "web.txt"), "1"),
        ]),
      );
      yield* thread.turn(
        2,
        Effect.all([
          write(path.join(folders.shop, "root.txt"), "2"),
          write(path.join(folders.api, "api.txt"), "2"),
          write(path.join(folders.web, "web.txt"), "2"),
        ]),
      );

      const preview = yield* thread.preview(1);
      assert.isTrue(preview.available, JSON.stringify(preview));
      assert.sameDeepMembers(
        preview.scopes.map((scope) => ({
          relativePath: scope.relativePath,
          files: scope.files.map((file) => ({
            path: file.path,
            action: file.action,
            conflicted: file.conflicted,
          })),
        })),
        [
          {
            relativePath: undefined,
            files: [{ path: "root.txt", action: "restore", conflicted: false }],
          },
          {
            relativePath: "api",
            files: [{ path: "api.txt", action: "restore", conflicted: false }],
          },
          {
            relativePath: "../web",
            files: [{ path: "web.txt", action: "restore", conflicted: false }],
          },
        ],
      );

      // Corrupting the latest root checkpoint blocks scoped preview instead of guessing paths.
      const { checkpoints, checkpointScopes } = yield* thread.records;
      const rootScope = checkpointScopes.find((scope) => scope.repositoryPath === undefined)!;
      const latestRoot = checkpoints.find(
        (checkpoint) => checkpoint.scopeId === rootScope.id && checkpoint.ordinalWithinScope === 2,
      )!;
      yield* thread.apply({
        type: "checkpoint.captured",
        nodeId: latestRoot.nodeId,
        payload: { ...latestRoot, status: "error" },
      });

      const blocked = yield* thread.preview(1);
      assert.isFalse(blocked.available);
      assert.equal(blocked.blockedReason, "missing-latest-checkpoint");
    }),
  ),
);

it.live(
  "rejects stale preview and active writer before provider rollback and keeps unrelated files on scoped revert",
  () =>
    withThread({ projectIsRepository: true }, (thread, state) =>
      Effect.gen(function* () {
        const { path, folders, write, read } = thread;
        const now = yield* DateTime.now;
        yield* thread.turn(1, write(path.join(folders.shop, "a.txt"), "1"));
        yield* thread.turn(2, write(path.join(folders.shop, "a.txt"), "2"));
        yield* write(path.join(folders.shop, "scratch.txt"), "keep me");

        const preview = yield* thread.preview(1);
        assert.isTrue(preview.available, JSON.stringify(preview));
        const rootScope = preview.scopes[0]!;
        const fileA = rootScope.files.find((file) => file.path === "a.txt")!;
        const scopedRestore = {
          scopes: [
            {
              scopeId: rootScope.scopeId,
              paths: [{ path: fileA.path, expectedStateHash: fileA.stateHash }],
            },
          ],
        } as const;

        // 1. Edit after preview -> stale-preview before provider rollback.
        yield* write(path.join(folders.shop, "a.txt"), "edited-after-preview");
        const staleError = yield* thread.rewindScoped(1, scopedRestore).pipe(Effect.flip);
        assert.equal(staleError.reason, "stale-preview");
        assert.equal(
          CheckpointRollbackService.rollbackFailureClientMessage(staleError),
          CheckpointStore.SCOPED_RESTORE_STALE_DETAIL,
        );
        assert.lengthOf(state.rollbackCalls ?? [], 0);
        assert.equal(yield* read(path.join(folders.shop, "a.txt")), "edited-after-preview");

        // 2. Refresh preview, start an active sibling thread in the same folder -> active-writer before provider rollback.
        const refreshed = yield* thread.preview(1);
        assert.isTrue(refreshed.available);
        const refreshedFileA = refreshed.scopes[0]!.files.find((file) => file.path === "a.txt")!;
        const refreshedRestore = {
          scopes: [
            {
              scopeId: refreshed.scopes[0]!.scopeId,
              paths: [{ path: refreshedFileA.path, expectedStateHash: refreshedFileA.stateHash }],
            },
          ],
        } as const;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const siblingId = ThreadId.make("thread:active-sibling");
        const siblingRunId = RunId.make("run:active-sibling");
        const siblingNodeId = NodeId.make("node:active-sibling");
        yield* store
          .apply({
            id: EventId.make("event:sibling:thread"),
            type: "thread.created",
            threadId: siblingId,
            occurredAt: now,
            payload: makeThread(siblingId, now, {
              projectId,
              title: "Sibling",
              providerInstanceId,
              modelSelection,
              worktreePath: folders.shop,
            }),
          })
          .pipe(Effect.orDie);
        yield* store
          .apply({
            id: EventId.make("event:sibling:run"),
            type: "run.created",
            threadId: siblingId,
            occurredAt: now,
            payload: makeRun(siblingId, siblingRunId, now, {
              ordinal: 1,
              providerInstanceId,
              modelSelection,
              userMessageId: MessageId.make("message:sibling:1"),
              rootNodeId: siblingNodeId,
              status: "running",
            }),
          })
          .pipe(Effect.orDie);

        const activeError = yield* thread.rewindScoped(1, refreshedRestore).pipe(Effect.flip);
        assert.equal(activeError.reason, "active-writer");
        assert.include(
          CheckpointRollbackService.rollbackFailureClientMessage(activeError),
          "running",
        );
        assert.lengthOf(state.rollbackCalls ?? [], 0);
        assert.equal(yield* read(path.join(folders.shop, "a.txt")), "edited-after-preview");

        // 3. Once the sibling finishes, scoped revert succeeds and preserves unrelated untracked files.
        yield* store
          .apply({
            id: EventId.make("event:sibling:done"),
            type: "run.updated",
            threadId: siblingId,
            occurredAt: now,
            payload: makeRun(siblingId, siblingRunId, now, {
              ordinal: 1,
              providerInstanceId,
              modelSelection,
              userMessageId: MessageId.make("message:sibling:1"),
              rootNodeId: siblingNodeId,
              status: "completed",
            }),
          })
          .pipe(Effect.orDie);

        yield* thread.rewindScoped(1, refreshedRestore);
        assert.lengthOf(state.rollbackCalls ?? [], 1);
        assert.equal(yield* read(path.join(folders.shop, "a.txt")), "1");
        assert.equal(yield* read(path.join(folders.shop, "scratch.txt")), "keep me");

        // Actionable message for scoped-restore-unavailable too.
        assert.equal(
          CheckpointRollbackService.rollbackFailureClientMessage(
            new CheckpointRollbackService.CheckpointRollbackExecutionError({
              reason: "scoped-restore-unavailable",
              threadId,
              providerThreadId,
              checkpointId: yield* thread.checkpointIdFor(1),
            }),
          ),
          CheckpointRollbackService.SCOPED_RESTORE_UNAVAILABLE_MESSAGE,
        );
      }),
    ),
);
