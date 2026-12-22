import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import {
  CommandId,
  EventId,
  GitCommandError,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ThreadWorkspaceRevision,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as WorkspaceProvisioner from "../workspace/WorkspaceProvisioner.ts";
import { workspaceFixture } from "../../testkit/workspaceFixtures.ts";
import {
  approveLayoutCommands,
  layerTaskFoldersWithGit,
  type TaskFoldersTestState,
} from "../workspace/TaskFolders.testkit.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const baseTestTextGeneration = TextGenerationOperations.fromRunner("Test", () =>
  Effect.die("unused"),
);

const projectId = ProjectId.make("project:launch-test");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;

const codexAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
};

interface LaunchFixtureOptions {
  readonly workspaceRoot: string;
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly taskFolders?: Layer.Layer<TaskFolders.TaskFolders>;
  readonly generateBranchName?: TextGeneration.TextGeneration["Service"]["generateBranchName"];
  readonly prepareWorkspace?: WorkspaceProvisioner.WorkspaceProvisioner["Service"]["prepare"];
  readonly serverSettings?: Parameters<typeof ServerSettings.layerTest>[0];
}

const makeLaunchFixture = (options: LaunchFixtureOptions) => {
  const project = {
    id: projectId,
    title: "Project",
    workspaceRoot: options.workspaceRoot,
    repositoryIdentity: null,
    faviconPath: null,
    defaultModelSelection: modelSelection,
    defaultThreadEnvMode: null,
    scripts: [],
    trackedFolders: [],
    pinnedAt: null,
    archivedAt: null,
    createdAt: "2026-06-20T00:00:00.000Z",
    updatedAt: "2026-06-20T00:00:00.000Z",
    deletedAt: null,
  } as const;

  const setupCalls: Array<ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput> = [];
  const closedTerminals: Array<Parameters<TerminalManager.TerminalManager["Service"]["close"]>[0]> =
    [];
  const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerDb = SqlitePersistence.layerMemory;
  const layerConfig = ServerConfig.layerTest(options.workspaceRoot, {
    prefix: "t3-launch-test-",
  }).pipe(Layer.provide(layerNode));
  const layerGit = GitVcsDriver.layer.pipe(
    Layer.provideMerge(layerConfig),
    Layer.provide(layerNode),
  );
  const layerVcsDriverRegistry = VcsDriverRegistry.layer.pipe(
    Layer.provide(VcsProcess.layer.pipe(Layer.provide(layerNode))),
    Layer.provide(layerConfig),
    Layer.provide(layerNode),
  );
  const layerGitWorkflow = GitWorkflow.layerGitOnly.pipe(
    Layer.provide(layerGit),
    Layer.provide(layerVcsDriverRegistry),
    Layer.provide(layerNode),
  );
  const layerCheckpointStore = CheckpointStore.layer.pipe(
    Layer.provide(layerGit),
    Layer.provide(layerVcsDriverRegistry),
    Layer.provide(layerNode),
  );
  const layerBaseTerminalManager = Layer.effect(
    TerminalManager.TerminalManager,
    Effect.flatMap(ServerConfig.ServerConfig, (config) =>
      TerminalManager.makeWithOptions({
        logsDir: config.terminalLogsDir,
        ptyAdapter: { spawn: () => Effect.die("unused pty") },
      }),
    ),
  ).pipe(Layer.provide(ProcessRunner.layer), Layer.provide(layerConfig), Layer.provide(layerNode));
  const layerTerminalManager = Layer.effect(
    TerminalManager.TerminalManager,
    Effect.map(TerminalManager.TerminalManager, (real) =>
      TerminalManager.TerminalManager.of({
        ...real,
        close: (input) =>
          Effect.sync(() => {
            closedTerminals.push(input);
          }).pipe(Effect.andThen(real.close(input))),
      }),
    ),
  ).pipe(Layer.provide(layerBaseTerminalManager));
  const layerServerSettings = ServerSettings.layerTest(options.serverSettings);
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-launch" },
    ProviderAdapterRegistry.layerFromAdapters([codexAdapter]),
    {
      databaseLayer: layerDb,
      runEffectWorker: false,
      ...(options.serverSettings === undefined ? {} : { settings: options.serverSettings }),
    },
  );
  const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDb));
  const layerOutbox = EffectOutbox.layer.pipe(Layer.provide(layerDb));
  const layerProjections = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layer),
    Layer.provide(layerDb),
  );
  const layerThreadManagement = Layer.fresh(ThreadManagement.layer).pipe(
    Layer.provide(Layer.mergeAll(layerOrchestrator, layerServerSettings, layerReceipts)),
  );
  const layerWorkspacePaths = WorkspacePaths.layer.pipe(
    Layer.provideMerge(T3ProjectFileLoader.layer),
    Layer.provideMerge(layerServerSettings),
    Layer.provideMerge(layerConfig),
    Layer.provideMerge(layerNode),
  );
  const layerProjectSupport = Layer.mergeAll(
    EventStore.layer,
    ProjectStore.layer,
    TurnItemPositionStore.layer,
    layerReceipts,
    layerOutbox,
    layerProjections,
    ThreadViewers.layer,
    RepositoryIdentityResolver.layer,
    ProjectFaviconResolver.layer,
    IdAllocator.layer,
  ).pipe(
    Layer.provideMerge(layerWorkspacePaths),
    Layer.provideMerge(layerDb),
    Layer.provideMerge(layerNode),
  );
  const layerProjectEventSink = EventSink.layerFromStores.pipe(
    Layer.provideMerge(layerProjectSupport),
  );
  const layerRealProjects = ProjectService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerProjectEventSink,
        ProjectEnrichmentService.layer.pipe(Layer.provide(layerProjectEventSink)),
        LegacyV1ThreadImporter.layer.pipe(Layer.provide(layerProjectEventSink)),
        layerConfig,
        layerServerSettings,
      ),
    ),
  );
  const layerProjects = Layer.effect(
    ProjectService.ProjectService,
    Effect.map(ProjectService.ProjectService, (real) =>
      ProjectService.ProjectService.of({
        ...real,
        getById: (id) => Effect.succeed(id === projectId ? Option.some(project) : Option.none()),
        getByWorkspaceRoot: () => Effect.succeedSome(project),
      }),
    ),
  ).pipe(Layer.provide(layerRealProjects));
  const layerSourceControlRepos = SourceControlRepositoryService.layer.pipe(
    Layer.provide(
      Layer.effect(
        SourceControlProviderRegistry.SourceControlProviderRegistry,
        SourceControlProviderRegistry.makeWithProviders([]),
      ).pipe(
        Layer.provide(
          Layer.mergeAll(
            layerVcsDriverRegistry,
            TestSourceControlHost.layer(),
            layerConfig,
            layerNode,
          ),
        ),
      ),
    ),
    Layer.provide(Layer.mergeAll(layerGit, layerConfig, layerNode)),
  );
  const layerWorktreeSetup = WorktreeSetupTracker.layer;
  const layerExternal = Layer.mergeAll(
    layerWorktreeSetup,
    layerGit,
    layerGitWorkflow,
    layerCheckpointStore,
    layerTerminalManager,
    ...(options.prepareWorkspace === undefined
      ? []
      : [
          Layer.succeed(WorkspaceProvisioner.WorkspaceProvisioner, {
            prepare: options.prepareWorkspace,
          }),
        ]),
    ProviderRegistry.layerEmpty,
    ProjectCloneTracker.layer.pipe(Layer.provide(layerSourceControlRepos)),
    layerProjects,
    Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
      runForThread: (input) => {
        setupCalls.push(input);
        return options.runSetup?.(input) ?? Effect.succeed({ status: "no-script" as const });
      },
    }),
    Layer.succeed(
      TextGeneration.TextGeneration,
      TextGeneration.TextGeneration.of({
        ...baseTestTextGeneration,
        generateThreadTitle: () => Effect.succeed({ title: "Generated title" }),
        generateBranchName:
          options.generateBranchName ?? (() => Effect.succeed({ branch: "generated-branch" })),
      }),
    ),
    options.taskFolders ??
      layerTaskFoldersWithGit({
        workspaceRoot: options.workspaceRoot,
        trackedFolders: [],
        thread: null,
      }).pipe(Layer.provide(layerGit), Layer.orDie),
    ManagedProjectFolders.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerConfig,
          layerProjects,
          layerWorkspacePaths,
          layerGit,
          layerGitWorkflow,
          layerNode,
        ),
      ),
    ),
  ).pipe(Layer.provideMerge(layerServerSettings));
  const layerLaunch = ThreadLaunch.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerOrchestrator,
        layerExternal,
        layerThreadManagement,
        layerReceipts,
        layerProjections,
        IdAllocator.layer,
      ).pipe(Layer.provideMerge(layerNode)),
    ),
  );
  return {
    setupCalls,
    closedTerminals,
    layer: Layer.mergeAll(
      layerLaunch,
      layerThreadManagement,
      layerOutbox,
      layerOrchestrator,
      layerExternal,
      ProjectStore.layer.pipe(Layer.provide(layerDb)),
    ).pipe(Layer.provideMerge(layerNode)),
  };
};

const makeGitRepo = Effect.fn("launchTest.makeGitRepo")(function* (prefix: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const tmp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix }));
  const repo = path.join(tmp, "repo");
  yield* fs.makeDirectory(repo);
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "launch@example.test"],
    ["config", "user.name", "Launch"],
    ["commit", "--allow-empty", "-m", "initial"],
  ]) {
    yield* git.execute({ operation: "launch-test", cwd: repo, args });
  }
  return { tmp, repo, git };
});

const withGitRepo = <A, E>(
  prefix: string,
  run: (ctx: {
    readonly tmp: string;
    readonly repo: string;
    readonly git: GitVcsDriver.GitVcsDriver["Service"];
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const ctx = yield* makeGitRepo(prefix);
    return yield* run(ctx);
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Effect.scoped,
  );

function launchInput(options: {
  readonly command: string;
  readonly thread?: string;
  readonly message?: string;
  readonly workspace?: ThreadLaunch.ThreadLaunchInput["workspaceStrategy"];
}): ThreadLaunch.ThreadLaunchInput {
  return {
    commandId: CommandId.make(options.command),
    ...(options.thread === undefined ? {} : { threadId: ThreadId.make(options.thread) }),
    projectId,
    title: "New thread",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    workspaceStrategy: options.workspace ?? { type: "root" },
    ...(options.message === undefined
      ? {}
      : {
          initialMessage: {
            messageId: MessageId.make(`${options.command}:message`),
            text: options.message,
            attachments: [],
          },
        }),
    createdBy: "user",
    creationSource: "web",
  };
}

const preparationSettled = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const initial = yield* threads.getThreadProjection(threadId);
    const initialStatus = initial.runs[0]?.status;
    if (
      initialStatus === "starting" ||
      initialStatus === "failed" ||
      initialStatus === "cancelled"
    ) {
      return initial;
    }
    yield* threads.streamStoredEventsFrom({ threadId }).pipe(
      Stream.filter((stored) => {
        if (stored.event.type !== "run.updated") return false;
        const status = stored.event.payload.status;
        return status === "starting" || status === "failed" || status === "cancelled";
      }),
      Stream.take(1),
      Stream.runDrain,
    );
    return yield* threads.getThreadProjection(threadId);
  });

it.live("bounds concurrent first launches to one thread per command and replays idempotently", () =>
  withGitRepo("launch-concurrent-", ({ repo }) =>
    Effect.gen(function* () {
      const setupEntered = yield* Deferred.make<void>();
      const allowSetup = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: () =>
          Deferred.succeed(setupEntered, undefined).pipe(
            Effect.andThen(Deferred.await(allowSetup)),
            Effect.as({ status: "no-script" as const }),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const request = launchInput({
          command: "command:launch:concurrent",
          message: "Race me",
          workspace: { type: "worktree", baseRef: "main" },
        });
        const results = yield* Effect.all(
          [launches.launch(request).pipe(Effect.exit), launches.launch(request).pipe(Effect.exit)],
          { concurrency: "unbounded" },
        );
        const winner = results.find(Exit.isSuccess);
        assert.isDefined(winner);
        const threadId = winner!.value.threadId;
        for (const result of results) {
          if (Exit.isSuccess(result)) {
            assert.equal(result.value.threadId, threadId);
            continue;
          }
          const error = Cause.findErrorOption(result.cause).pipe(Option.getOrThrow);
          assert.equal(error._tag, "ThreadLaunchError");
          const retried = yield* launches.launch(request);
          assert.equal(retried.threadId, threadId);
        }

        const replayed = yield* launches.launch(request);
        assert.equal(replayed.threadId, threadId);

        const listed = yield* threads.listProjectThreads({
          projectId,
          includeSubagents: false,
        });
        assert.equal(listed.length, 1);
        const projection = yield* threads.getThreadProjection(threadId);
        assert.equal(projection.messages.length, 1);
        assert.equal(projection.runs.length, 1);
        yield* Deferred.await(setupEntered);
        assert.equal(fixture.setupCalls.length, 1);
        yield* Deferred.succeed(allowSetup, undefined);
        const settled = yield* preparationSettled(threadId);
        assert.equal(settled.runs[0]?.status, "starting");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live("an agent's launch never starts work above the modes it asks for", () =>
  withGitRepo("launch-mode-ceiling-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const created = yield* launches.launch(
        launchInput({ command: "command:launch:narrowed-retry", thread: "thread:narrowed" }),
      );
      const failed = yield* launches
        .launch({
          ...launchInput({
            command: "command:launch:narrowed-retry",
            thread: "thread:narrowed",
            message: "Run this",
          }),
          runtimeMode: "approval-required",
          interactionMode: "plan",
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.flip);
      assert.equal(failed._tag, "ThreadLaunchError");
      if (failed._tag === "ThreadLaunchError") {
        assert.equal(failed.operation, "dispatch-message");
      }
      const projection = yield* threads.getThreadProjection(created.threadId);
      assert.equal(projection.runs.length, 0);
      assert.equal(projection.messages.length, 0);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live("a run asked for a result stores what its agent submits once it fits the schema", () =>
  withGitRepo("launch-output-schema-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo, runSetup: () => Effect.never });
    const outputSchema = {
      type: "object",
      properties: { verdict: { enum: ["merge", "fix-first"] } },
      required: ["verdict"],
    };
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const input = launchInput({
        command: "command:output:launch",
        thread: "thread:output",
        message: "Review it",
        workspace: { type: "worktree", baseRef: "main" },
      });
      const launched = yield* launches.launch({
        ...input,
        initialMessage: { ...input.initialMessage!, outputSchema },
      });
      const submit = (command: string, json: string) =>
        threads.submitRunOutput({
          threadId: launched.threadId,
          commandId: CommandId.make(command),
          json,
        });

      const rejected = yield* submit("command:output:bad", '{"verdict":"maybe"}').pipe(Effect.flip);
      assert.equal(rejected._tag, "ThreadManagementRunOutputRejectedError");
      const unparsed = yield* submit("command:output:text", "merge").pipe(Effect.flip);
      assert.include(unparsed.message, "not valid JSON");

      const accepted = yield* submit("command:output:good", '{"verdict":"merge","note":"kept"}');
      const stored = (yield* threads.getThreadProjection(launched.threadId)).runs.find(
        (run) => run.id === accepted.runId,
      );
      assert.deepStrictEqual(stored?.outputSchema, outputSchema);
      assert.deepStrictEqual(stored?.output?.value, { verdict: "merge", note: "kept" });

      // Asking for a structured result queues instead of steering into an active run.
      const next = yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make("command:output:next"),
        threadId: launched.threadId,
        messageId: MessageId.make("message:output:next"),
        text: "Review it again",
        attachments: [],
        mode: "steer",
        outputSchema,
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.equal(next.delivery, "queued");
      assert.deepStrictEqual(next.run.outputSchema, outputSchema);
      assert.isUndefined(next.run.output);

      const unusable = yield* threads
        .sendToThread({
          projectId,
          commandId: CommandId.make("command:output:unusable"),
          threadId: launched.threadId,
          messageId: MessageId.make("message:output:unusable"),
          text: "Review it again",
          attachments: [],
          mode: "queue",
          outputSchema: { $ref: "#/$defs/Missing" },
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(unusable));
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live(
  "a worktree launch runs setup scripts and layout commands only with full-access permission",
  () =>
    withGitRepo("launch-layout-auth-", ({ tmp, repo }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const ran = path.join(tmp, "ran");
        yield* fs.writeFileString(
          path.join(repo, "t3.json"),
          JSON.stringify({
            worktreeLayout: {
              create: `echo create >> "${ran}" && git worktree add -q -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH"`,
            },
          }),
        );
        const state: TaskFoldersTestState = {
          workspaceRoot: repo,
          trackedFolders: [],
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(repo, { prefix: "t3-launch-layout-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );
        const readRan = fs.readFileString(ran).pipe(Effect.orElseSucceed(() => ""));

        yield* Effect.gen(function* () {
          yield* approveLayoutCommands;
          const fixture = makeLaunchFixture({
            workspaceRoot: repo,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            const threads = yield* ThreadManagement.ThreadManagementService;

            // Link below full access is refused before running the layout command.
            const limitedLink = yield* launches.launch({
              ...launchInput({
                command: "launch:limited-link",
                thread: "thread:limited-link",
                message: "Start",
                workspace: { type: "worktree", baseRef: "main", branch: "feature/limited-link" },
              }),
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: {
                sessionId: "mcp-session:linked",
                label: "Linked laptop",
                access: "auto-accept-edits",
              },
            });
            const limitedResult = yield* preparationSettled(limitedLink.threadId);
            assert.equal(limitedResult.runs[0]?.status, "failed");
            assert.isNull(limitedResult.thread.worktreePath);
            assert.equal(yield* readRan, "");

            // Agent asker below full access is also refused even when requesting full-access child.
            const askerId = ThreadId.make("thread:asker-auto");
            yield* threads.dispatch({
              type: "thread.create",
              commandId: CommandId.make("asker:auto"),
              threadId: askerId,
              projectId,
              title: "Asker",
              modelSelection,
              runtimeMode: "auto",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            const belowInput = launchInput({
              command: "launch:below-asker",
              thread: "thread:below-asker",
              message: "Start",
              workspace: { type: "worktree", baseRef: "main", branch: "feature/below-asker" },
            });
            const below = yield* launches.launch({
              ...belowInput,
              initialMessage: { ...belowInput.initialMessage!, senderThreadId: askerId },
              createdBy: "agent",
              creationSource: "mcp",
            });
            assert.equal((yield* preparationSettled(below.threadId)).runs[0]?.status, "failed");
            assert.equal(yield* readRan, "");

            // Full-access link runs both the approved layout command and setup script.
            const full = yield* launches.launch({
              ...launchInput({
                command: "launch:full",
                thread: "thread:full",
                message: "Start",
                workspace: { type: "worktree", baseRef: "main", branch: "feature/full" },
              }),
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: {
                sessionId: "mcp-session:linked",
                label: "Linked laptop",
                access: "full-access",
              },
            });
            const fullSettled = yield* preparationSettled(full.threadId);
            assert.equal(fullSettled.runs[0]?.status, "starting");
            assert.equal(yield* readRan, "create\n");
            assert.equal(fixture.setupCalls.length, 1);
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.live("a plain worktree checkout skips project setup scripts for links below full access", () =>
  withGitRepo("launch-plain-setup-auth-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const limited = yield* launches.launch({
        ...launchInput({
          command: "launch:plain-limited",
          thread: "thread:plain-limited",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/plain-limited" },
        }),
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "auto-accept-edits",
        },
      });
      assert.equal((yield* preparationSettled(limited.threadId)).runs[0]?.status, "starting");
      assert.equal(fixture.setupCalls.length, 0);

      const full = yield* launches.launch({
        ...launchInput({
          command: "launch:plain-full",
          thread: "thread:plain-full",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/plain-full" },
        }),
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "full-access",
        },
      });
      assert.equal((yield* preparationSettled(full.threadId)).runs[0]?.status, "starting");
      assert.equal(fixture.setupCalls.length, 1);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live(
  "cancels tracked worktree setup before provider work is released and cleans up the worktree",
  () =>
    withGitRepo("launch-cancel-setup-", ({ repo, git }) =>
      Effect.gen(function* () {
        const setupEntered = yield* Deferred.make<void>();
        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          runSetup: () =>
            Deferred.succeed(setupEntered, undefined).pipe(Effect.andThen(Effect.never)),
        });
        yield* Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const input = launchInput({
            command: "command:launch:cancel-setup",
            thread: "thread:cancel-setup",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          });
          const launched = yield* launches.launch(input);
          yield* Deferred.await(setupEntered);
          assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");
          assert.isTrue(yield* tracker.cancel(launched.threadId));
          assert.equal((yield* tracker.get(launched.threadId))?.phase, "cancelled");
          const projection = yield* threads.getThreadProjection(launched.threadId);
          assert.equal(projection.runs[0]?.status, "failed");
          assert.isNull(projection.thread.worktreePath);
          assert.isEmpty(
            yield* outbox.listByCommandId(CommandId.make(`${input.commandId}:release`)),
          );
          assert.notInclude(yield* git.listLocalBranchNames(repo), "generated-branch");
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
);

it.live("refuses a new worktree whose explicit branch already exists", () =>
  withGitRepo("launch-branch-exists-", ({ tmp, repo, git }) =>
    Effect.gen(function* () {
      const temporaryBranch = "t3code/0b5e7a1c-3f2d-4e8a-9b6c-1d2e3f4a5b6c";
      const command = (args: ReadonlyArray<string>) =>
        git.execute({ operation: "launch-test", cwd: repo, args });
      yield* command(["branch", "feature/idle"]);
      yield* command(["branch", temporaryBranch]);
      yield* command(["tag", "refs/heads/feature/tagged"]);
      yield* command(["worktree", "add", "-b", "feature/taken", `${tmp}/taken`]);

      const fixture = makeLaunchFixture({ workspaceRoot: repo });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const check = (branch: string, baseRef = "main") =>
          launches
            .checkWorktreeBase({
              projectId,
              workspaceStrategy: { type: "worktree", baseRef, branch },
            })
            .pipe(
              Effect.match({
                onSuccess: () => [branch, "accepted"],
                onFailure: (error) => [branch, error._tag],
              }),
            );
        assert.deepEqual(
          yield* Effect.forEach(
            ["feature/idle", "feature/taken", temporaryBranch, "feature/fresh", "feature/tagged"],
            (branch) => check(branch),
          ),
          [
            ["feature/idle", "ThreadLaunchBranchExistsError"],
            ["feature/taken", "ThreadLaunchBranchExistsError"],
            [temporaryBranch, "ThreadLaunchBranchExistsError"],
            ["feature/fresh", "accepted"],
            ["feature/tagged", "accepted"],
          ],
        );
        assert.deepEqual(yield* check("feature/taken", ":/initial"), [
          "feature/taken",
          "ThreadLaunchBranchExistsError",
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live("leaves delegated tasks out of the top-level project list", () =>
  withGitRepo("launch-list-filter-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const parent = yield* launches.launch(
        launchInput({
          command: "command:list:parent",
          thread: "thread:list-parent",
          message: "Hi",
        }),
      );
      const firstRun = (yield* threads.getThreadProjection(parent.threadId)).runs[0]!;
      yield* threads.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("command:list:delegate"),
        parentThreadId: parent.threadId,
        parentRunId: firstRun.id,
        parentNodeId: firstRun.rootNodeId!,
        task: "Subtask",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const listed = yield* threads.listProjectThreads({ projectId, includeSubagents: false });
      assert.deepEqual(
        listed.map((row) => row.id),
        [parent.threadId],
      );
    }).pipe(Effect.provide(fixture.layer));
  }),
);

function seedWorkspaceGroupProject(
  workspaceRoot: string,
  workspace: ThreadWorkspaceRevision,
  eventId: string,
) {
  return Effect.gen(function* () {
    const store = yield* ProjectStore.ProjectStoreV2;
    const now = "2026-06-20T00:00:00.000Z";
    yield* store.apply({
      sequence: 1,
      eventId: EventId.make(eventId),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: now,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Project",
        workspaceRoot,
        defaultModelSelection: modelSelection,
        scripts: [],
        createdAt: now,
        updatedAt: now,
        workspaceConfig: {
          version: 1,
          primaryRootId: workspace.primaryRootId,
          roots: workspace.bindings.map((binding) => ({
            id: binding.rootId,
            alias: binding.alias,
            description: binding.description,
            sourcePath: binding.sourcePathAtBind,
            accessIntent: binding.accessIntent,
            defaultSelected: true,
          })),
        },
      },
    });
  });
}

it.live("queues the first message during blocking worktree setup and starts it on release", () =>
  withGitRepo("launch-empty-queue-", ({ repo }) =>
    Effect.gen(function* () {
      const setupStarted = yield* Deferred.make<void>();
      const finishSetup = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: ({ worktreePath }) =>
          Effect.succeed({
            status: "started",
            scriptId: "prepare",
            scriptName: "Prepare",
            scriptCommand: "node setup.cjs",
            terminalId: "prepare-terminal",
            cwd: worktreePath,
            async: false,
            completion: Deferred.succeed(setupStarted, undefined).pipe(
              Effect.andThen(Deferred.await(finishSetup)),
              Effect.as({ exitCode: 0, durationMs: 0 }),
            ),
          }),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const { threadId } = yield* launches.launch({
          ...launchInput({
            command: "command:launch:empty-worktree",
            thread: "thread:launch:empty-worktree",
            workspace: { type: "worktree", baseRef: "main" },
          }),
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* Deferred.await(setupStarted);
        const sent = yield* threads.sendToThread({
          commandId: CommandId.make("command:launch:empty-worktree:during-setup"),
          projectId,
          threadId,
          messageId: MessageId.make("message:launch:empty-worktree:during-setup"),
          text: "Use the files prepared by setup",
          attachments: [],
          mode: "queue",
          createdBy: "agent",
          creationSource: "mcp",
        });
        assert.equal(sent.delivery, "queued");
        const queuedRun = (yield* threads.getThreadProjection(threadId)).runs[0];
        assert.equal(queuedRun?.status, "queued");

        const started = yield* threads
          .streamStoredEventsFrom({
            threadId,
            afterSequence: 0,
            eventType: "run.updated",
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.updated" &&
                stored.event.payload.id === queuedRun?.id &&
                stored.event.payload.status === "starting",
            ),
            Stream.runHead,
            Effect.forkChild,
          );
        yield* Deferred.succeed(finishSetup, undefined);
        assert.isTrue(Option.isSome(yield* Fiber.join(started)));
        assert.equal((yield* threads.getThreadProjection(threadId)).runs[0]?.status, "starting");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live("holds a message queued during empty worktree launch when blocking setup fails", () =>
  withGitRepo("launch-empty-queue-fail-", ({ repo }) =>
    Effect.gen(function* () {
      const setupStarted = yield* Deferred.make<void>();
      const failSetup = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: ({ worktreePath }) =>
          Effect.succeed({
            status: "started",
            scriptId: "prepare",
            scriptName: "Prepare",
            scriptCommand: "node setup.cjs",
            terminalId: "prepare-terminal",
            cwd: worktreePath,
            async: false,
            completion: Deferred.succeed(setupStarted, undefined).pipe(
              Effect.andThen(Deferred.await(failSetup)),
              Effect.as({ exitCode: 1, durationMs: 0 }),
            ),
          }),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const { threadId } = yield* launches.launch({
          ...launchInput({
            command: "command:launch:empty-worktree-blocking-fail",
            thread: "thread:launch:empty-worktree-blocking-fail",
            workspace: { type: "worktree", baseRef: "main" },
          }),
          createdBy: "user",
          creationSource: "web",
        });
        yield* Deferred.await(setupStarted);
        const sent = yield* threads.sendToThread({
          commandId: CommandId.make("command:launch:empty-worktree-blocking-fail:send"),
          projectId,
          threadId,
          messageId: MessageId.make("message:launch:empty-worktree-blocking-fail:send"),
          text: "Wait for setup",
          attachments: [],
          mode: "queue",
          createdBy: "user",
          creationSource: "web",
        });
        assert.equal(sent.delivery, "queued");
        const queuedRunId = (yield* threads.getThreadProjection(threadId)).runs[0]!.id;
        const held = yield* threads
          .streamStoredEventsFrom({
            threadId,
            afterSequence: 0,
            eventType: "run.updated",
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.updated" &&
                stored.event.payload.id === queuedRunId &&
                stored.event.payload.queueHeld === true,
            ),
            Stream.runHead,
            Effect.forkChild,
          );
        yield* Deferred.succeed(failSetup, undefined);
        assert.isTrue(Option.isSome(yield* Fiber.join(held)));
        const after = yield* threads.getThreadProjection(threadId);
        assert.equal(after.runs[0]?.status, "queued");
        assert.isTrue(after.runs[0]?.queueHeld);
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live(
  "keeps a message queued during blocking worktree setup out of the project checkout after cancellation",
  () =>
    withGitRepo("launch-empty-queue-cancel-", ({ repo, git }) =>
      Effect.gen(function* () {
        const setupStarted = yield* Deferred.make<void>();
        const finishSetup = yield* Deferred.make<void>();
        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          runSetup: ({ worktreePath }) =>
            Effect.succeed({
              status: "started",
              scriptId: "prepare",
              scriptName: "Prepare",
              scriptCommand: "node setup.cjs",
              terminalId: "prepare-terminal",
              cwd: worktreePath,
              async: false,
              completion: Deferred.succeed(setupStarted, undefined).pipe(
                Effect.andThen(Deferred.await(finishSetup)),
                Effect.as({ exitCode: 0, durationMs: 0 }),
              ),
            }),
        });
        yield* Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
          const { threadId } = yield* launches.launch({
            ...launchInput({
              command: "command:launch:empty-worktree-blocking-cancel",
              thread: "thread:launch:empty-worktree-blocking-cancel",
              workspace: { type: "worktree", baseRef: "main" },
            }),
            createdBy: "user",
            creationSource: "web",
          });
          yield* Deferred.await(setupStarted);
          const duringSetup = yield* threads.getThreadProjection(threadId);
          assert.isString(duringSetup.thread.worktreePath);

          const sent = yield* threads.sendToThread({
            commandId: CommandId.make("command:launch:empty-worktree-blocking-cancel:send"),
            projectId,
            threadId,
            messageId: MessageId.make("message:launch:empty-worktree-blocking-cancel:send"),
            text: "Do not start in the project checkout",
            attachments: [],
            mode: "queue",
            createdBy: "user",
            creationSource: "web",
          });
          assert.equal(sent.delivery, "queued");
          const queuedRunId = (yield* threads.getThreadProjection(threadId)).runs[0]!.id;

          const drainedOrStarted = yield* threads
            .streamStoredEventsFrom({ threadId, afterSequence: 0, eventType: "run.updated" })
            .pipe(
              Stream.filter(
                (stored) =>
                  stored.event.type === "run.updated" &&
                  stored.event.payload.id === queuedRunId &&
                  (stored.event.payload.queueHeld === true ||
                    stored.event.payload.status !== "queued"),
              ),
              Stream.runHead,
              Effect.forkChild,
            );
          assert.isTrue(yield* tracker.cancel(threadId));
          yield* tracker.awaitWorkspaceRelease(threadId);
          const event = Option.getOrThrow(yield* Fiber.join(drainedOrStarted));
          assert.equal(event.event.type, "run.updated");
          if (event.event.type !== "run.updated") return assert.fail("Expected run.updated.");
          assert.equal(event.event.payload.status, "queued");
          assert.isTrue(event.event.payload.queueHeld);

          const after = yield* threads.getThreadProjection(threadId);
          assert.isNull(after.thread.worktreePath);
          assert.equal(after.runs[0]?.status, "queued");
          assert.isTrue(after.runs[0]?.queueHeld);
          assert.isNull(after.runs[0]?.startedAt);
          assert.notInclude(yield* git.listLocalBranchNames(repo), "generated-branch");
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
);

it.live(
  "releases the workspace hold for a workspace-group thread before async setup completes",
  () =>
    withGitRepo("launch-group-async-release-", ({ repo }) =>
      Effect.gen(function* () {
        const finishAsyncSetup = yield* Deferred.make<void>();
        const workspace = workspaceFixture({ projectId });
        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          prepareWorkspace: () =>
            Effect.succeed({
              workspace,
              completion: Deferred.await(finishAsyncSetup),
              cancel: Effect.void,
            }),
        });
        yield* Effect.gen(function* () {
          yield* seedWorkspaceGroupProject(repo, workspace, "project:group-async-release");
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
          const launched = yield* launches.launch(
            launchInput({
              command: "launch:group-async-release",
              thread: "thread:group-async-release",
              message: "First turn",
              workspace: { type: "worktree", baseRef: "main" },
            }),
          );
          yield* threads
            .streamStoredEventsFrom({
              threadId: launched.threadId,
              afterSequence: 0,
              eventType: "run.updated",
            })
            .pipe(
              Stream.filter(
                (stored) =>
                  stored.event.type === "run.updated" && stored.event.payload.status === "starting",
              ),
              Stream.runHead,
            );
          yield* tracker.awaitWorkspaceRelease(launched.threadId);
          assert.isFalse(yield* tracker.workspaceIsHeld(launched.threadId));
          assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");

          // Complete turn 1 while async setup is still pending, then send a follow-up turn.
          const sink = yield* EventSink.EventSinkV2;
          const turn1 = (yield* threads.getThreadProjection(launched.threadId)).runs[0]!;
          const now = yield* DateTime.now;
          yield* sink.write({
            events: [
              {
                id: EventId.make("event:group-async-release:complete-1"),
                threadId: launched.threadId,
                runId: turn1.id,
                ...(turn1.rootNodeId === null ? {} : { nodeId: turn1.rootNodeId }),
                providerInstanceId: turn1.providerInstanceId,
                type: "run.updated",
                occurredAt: now,
                payload: { ...turn1, status: "completed", startedAt: now, completedAt: now },
              },
            ],
          });
          const followUp = yield* threads.sendToThread({
            commandId: CommandId.make("command:group-async-release:follow-up"),
            projectId,
            threadId: launched.threadId,
            messageId: MessageId.make("message:group-async-release:follow-up"),
            text: "Follow up while async setup is still running",
            attachments: [],
            mode: "auto",
            createdBy: "user",
            creationSource: "web",
          });
          assert.equal(followUp.delivery, "started");
          const afterFollowUp = yield* threads.getThreadProjection(launched.threadId);
          assert.equal(afterFollowUp.runs[1]?.status, "starting");

          yield* Deferred.succeed(finishAsyncSetup, undefined);
          yield* tracker.stream({ threadId: launched.threadId }).pipe(
            Stream.filter((snapshot) => snapshot?.phase === "done"),
            Stream.runHead,
          );
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
);

it.live(
  "queues a message sent during empty workspace-group provisioning and drains it after binding",
  () =>
    withGitRepo("launch-group-empty-queue-", ({ repo }) =>
      Effect.gen(function* () {
        const prepareStarted = yield* Deferred.make<void>();
        const finishPrepare = yield* Deferred.make<void>();
        const workspace = workspaceFixture({ projectId });
        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          prepareWorkspace: () =>
            Deferred.succeed(prepareStarted, undefined).pipe(
              Effect.andThen(Deferred.await(finishPrepare)),
              Effect.as({
                workspace,
                completion: Effect.void,
                cancel: Effect.void,
              }),
            ),
        });
        yield* Effect.gen(function* () {
          yield* seedWorkspaceGroupProject(repo, workspace, "project:group-empty-queue");
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const { threadId } = yield* launches.launch(
            launchInput({
              command: "launch:group-empty-queue",
              thread: "thread:group-empty-queue",
              workspace: { type: "worktree", baseRef: "main" },
            }),
          );
          yield* Deferred.await(prepareStarted);
          const sent = yield* threads.sendToThread({
            commandId: CommandId.make("command:group-empty-queue:send"),
            projectId,
            threadId,
            messageId: MessageId.make("message:group-empty-queue:send"),
            text: "Start once group workspace is bound",
            attachments: [],
            mode: "auto",
            createdBy: "user",
            creationSource: "web",
          });
          assert.equal(sent.delivery, "queued");
          const queuedRunId = (yield* threads.getThreadProjection(threadId)).runs[0]!.id;

          const started = yield* threads
            .streamStoredEventsFrom({
              threadId,
              afterSequence: 0,
              eventType: "run.updated",
            })
            .pipe(
              Stream.filter(
                (stored) =>
                  stored.event.type === "run.updated" &&
                  stored.event.payload.id === queuedRunId &&
                  stored.event.payload.status === "starting",
              ),
              Stream.runHead,
              Effect.forkChild,
            );
          yield* Deferred.succeed(finishPrepare, undefined);
          assert.isTrue(Option.isSome(yield* Fiber.join(started)));

          const after = yield* threads.getThreadProjection(threadId);
          assert.equal(after.thread.workspace?.id, workspace.id);
          assert.equal(after.runs[0]?.status, "starting");
          assert.equal(after.runs[0]?.workspaceRevisionId, workspace.id);
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
);

it.live("releases the workspace hold before workspace-group async setup completion finishes", () =>
  withGitRepo("launch-group-async-completion-", ({ repo }) =>
    Effect.gen(function* () {
      const completionGate = yield* Deferred.make<void>();
      const workspace = workspaceFixture({ projectId });
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        prepareWorkspace: () =>
          Effect.succeed({
            workspace,
            completion: Deferred.await(completionGate),
            cancel: Effect.void,
          }),
      });
      yield* Effect.gen(function* () {
        yield* seedWorkspaceGroupProject(repo, workspace, "project:group-async-completion");
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const launched = yield* launches.launch(
          launchInput({
            command: "launch:group-async-completion",
            thread: "thread:group-async-completion",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        yield* tracker.stream({ threadId: launched.threadId }).pipe(
          Stream.filter(
            (snapshot) =>
              snapshot?.stages.some((stage) => stage.id === "agent" && stage.status === "done") ===
              true,
          ),
          Stream.runHead,
        );
        assert.equal(yield* tracker.workspaceIsHeld(launched.threadId), false);
        assert.equal(
          (yield* threads.getThreadProjection(launched.threadId)).runs[0]?.status,
          "starting",
        );
        yield* Deferred.succeed(completionGate, undefined);
        const settled = yield* tracker.stream({ threadId: launched.threadId }).pipe(
          Stream.filter((snapshot) => snapshot?.phase === "done"),
          Stream.runHead,
        );
        assert.equal(Option.isSome(settled), true);
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live(
  "rejects dispatches after an empty workspace-group launch fails with no run, then recovers on workspace move",
  () =>
    withGitRepo("launch-group-empty-fail-", ({ repo }) =>
      Effect.gen(function* () {
        const workspace = workspaceFixture({ projectId });
        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          prepareWorkspace: () =>
            Effect.fail(
              new GitCommandError({
                operation: "worktreeAdd",
                command: "git worktree add",
                cwd: repo,
                detail: "worktree setup failed",
              }),
            ),
        });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const movedWorktreePath = yield* fs.makeTempDirectoryScoped();
            yield* seedWorkspaceGroupProject(repo, workspace, "project:group-empty-fail");
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            const threads = yield* ThreadManagement.ThreadManagementService;
            const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
            const launched = yield* launches.launch(
              launchInput({
                command: "launch:group-empty-fail",
                thread: "thread:group-empty-fail",
                workspace: { type: "worktree", baseRef: "main" },
              }),
            );
            yield* tracker.awaitWorkspaceRelease(launched.threadId);
            yield* tracker.stream({ threadId: launched.threadId }).pipe(
              Stream.filter((snapshot) => snapshot?.phase === "failed"),
              Stream.runHead,
            );
            assert.isNotNull(yield* tracker.workspaceFailure(launched.threadId));

            const sendFailure = yield* threads
              .sendToThread({
                commandId: CommandId.make("command:group-empty-fail:send-1"),
                projectId,
                threadId: launched.threadId,
                messageId: MessageId.make("message:group-empty-fail:send-1"),
                text: "Must be rejected",
                attachments: [],
                mode: "auto",
                createdBy: "user",
                creationSource: "web",
              })
              .pipe(Effect.result);
            assert.isTrue(Result.isFailure(sendFailure));
            if (Result.isFailure(sendFailure)) {
              assert.equal(sendFailure.failure._tag, "OrchestratorCommandRejectedError");
              if (sendFailure.failure._tag === "OrchestratorCommandRejectedError") {
                assert.match(String(sendFailure.failure.cause), /worktree could not be created/i);
              }
            }
            assert.isEmpty((yield* threads.getThreadProjection(launched.threadId)).runs);

            const resumeFailure = yield* threads
              .dispatch({
                type: "queue.resume",
                commandId: CommandId.make("command:group-empty-fail:resume"),
                threadId: launched.threadId,
              })
              .pipe(Effect.result);
            assert.isTrue(Result.isFailure(resumeFailure));
            if (Result.isFailure(resumeFailure)) {
              assert.equal(resumeFailure.failure._tag, "OrchestratorDispatchError");
              if (resumeFailure.failure._tag === "OrchestratorDispatchError") {
                assert.match(
                  String(resumeFailure.failure.cause),
                  /Retry worktree setup or choose a workspace/,
                );
              }
            }

            yield* threads.dispatch({
              type: "thread.workspace.move",
              commandId: CommandId.make("command:group-empty-fail:move"),
              threadId: launched.threadId,
              projectId,
              expectedProjectId: projectId,
              expectedWorktreePath: null,
              worktreePath: movedWorktreePath,
            });
            assert.isNull(yield* tracker.workspaceFailure(launched.threadId));

            const recovered = yield* threads.sendToThread({
              commandId: CommandId.make("command:group-empty-fail:send-2"),
              projectId,
              threadId: launched.threadId,
              messageId: MessageId.make("message:group-empty-fail:send-2"),
              text: "Start after move",
              attachments: [],
              mode: "auto",
              createdBy: "user",
              creationSource: "web",
            });
            assert.equal(recovered.delivery, "started");
            const after = yield* threads.getThreadProjection(launched.threadId);
            assert.lengthOf(after.runs, 1);
            assert.equal(after.runs[0]?.status, "starting");
          }).pipe(Effect.provide(fixture.layer)),
        );
      }),
    ),
);

it.live("keeps async worktree setup running when the released run is stopped", () =>
  withGitRepo("launch-stop-after-release-", ({ repo }) =>
    Effect.gen(function* () {
      const finishGroupAsyncSetup = yield* Deferred.make<void>();
      let cancelGroupCount = 0;
      const workspace = workspaceFixture({ projectId });
      const groupFixture = makeLaunchFixture({
        workspaceRoot: repo,
        prepareWorkspace: () =>
          Effect.succeed({
            workspace,
            completion: Deferred.await(finishGroupAsyncSetup),
            cancel: Effect.sync(() => {
              cancelGroupCount += 1;
            }),
          }),
      });
      yield* Effect.gen(function* () {
        yield* seedWorkspaceGroupProject(repo, workspace, "project:group-stop-after-release");
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const launched = yield* launches.launch(
          launchInput({
            command: "launch:group-stop-after-release",
            thread: "thread:group-stop-after-release",
            message: "First turn",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        yield* threads
          .streamStoredEventsFrom({
            threadId: launched.threadId,
            afterSequence: 0,
            eventType: "run.updated",
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.updated" && stored.event.payload.status === "starting",
            ),
            Stream.runHead,
          );
        yield* tracker.awaitWorkspaceRelease(launched.threadId);
        yield* threads.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop:group-stop-after-release"),
          threadId: launched.threadId,
        });
        yield* threads
          .streamStoredEventsFrom({
            threadId: launched.threadId,
            afterSequence: 0,
            eventType: "run.updated",
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.updated" &&
                (stored.event.payload.status === "interrupted" ||
                  stored.event.payload.status === "cancelled"),
            ),
            Stream.runHead,
          );
        assert.equal(cancelGroupCount, 0);
        assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");

        yield* Deferred.succeed(finishGroupAsyncSetup, undefined);
        const settled = yield* tracker.stream({ threadId: launched.threadId }).pipe(
          Stream.filter((snapshot) => snapshot?.phase === "done"),
          Stream.runHead,
        );
        assert.equal(Option.getOrNull(settled)?.phase, "done");
        assert.equal(cancelGroupCount, 0);
      }).pipe(Effect.provide(groupFixture.layer));

      const finishSingleAsyncSetup = yield* Deferred.make<{
        exitCode: number | null;
        durationMs: number;
      }>();
      const singleFixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: ({ worktreePath }) =>
          Effect.succeed({
            status: "started" as const,
            async: true,
            scriptId: "setup",
            scriptName: "Setup",
            scriptCommand: "vp install",
            terminalId: "setup-async-stop",
            cwd: worktreePath,
            completion: Deferred.await(finishSingleAsyncSetup),
          }),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const launched = yield* launches.launch(
          launchInput({
            command: "launch:single-stop-after-release",
            thread: "thread:single-stop-after-release",
            message: "Start during async setup",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        yield* tracker.stream({ threadId: launched.threadId }).pipe(
          Stream.filter(
            (snapshot) =>
              snapshot?.stages.some((stage) => stage.id === "agent" && stage.status === "done") ===
              true,
          ),
          Stream.runHead,
        );
        yield* tracker.awaitWorkspaceRelease(launched.threadId);
        yield* threads.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop:single-stop-after-release"),
          threadId: launched.threadId,
        });
        yield* threads
          .streamStoredEventsFrom({
            threadId: launched.threadId,
            afterSequence: 0,
            eventType: "run.updated",
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.updated" &&
                (stored.event.payload.status === "interrupted" ||
                  stored.event.payload.status === "cancelled"),
            ),
            Stream.runHead,
          );
        assert.equal(singleFixture.closedTerminals.length, 0);
        assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");

        yield* Deferred.succeed(finishSingleAsyncSetup, { exitCode: 0, durationMs: 1 });
        const settled = yield* tracker.stream({ threadId: launched.threadId }).pipe(
          Stream.filter((snapshot) => snapshot?.phase === "done"),
          Stream.runHead,
        );
        assert.equal(Option.getOrNull(settled)?.phase, "done");
        assert.equal(
          Option.getOrNull(settled)?.stages.find((stage) => stage.id === "setup-script")?.status,
          "done",
        );
        assert.equal(singleFixture.closedTerminals.length, 0);
      }).pipe(Effect.provide(singleFixture.layer));
    }),
  ),
);

it.live(
  "a worktree child of a root thread with more than 8 discovered repositories skips a broken one",
  () =>
    withGitRepo("launch-child-broken-", ({ tmp, git }) =>
      Effect.gen(function* () {
        const count = 9;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const umbrella = path.join(tmp, "umbrella");
        const repositories = Array.from({ length: count }, (_, index) =>
          path.join(umbrella, `repo${index + 1}`),
        );
        for (const repository of repositories) {
          yield* fs.makeDirectory(repository, { recursive: true });
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.email", "launch@example.test"],
            ["config", "user.name", "Launch"],
            ["commit", "--allow-empty", "-m", "initial"],
          ]) {
            yield* git.execute({ operation: "launch-test", cwd: repository, args });
          }
        }
        // Make one auto-discovered nested repository unable to create a worktree.
        yield* fs.writeFileString(path.join(repositories.at(-1)!, ".git", "worktrees"), "");
        const state: TaskFoldersTestState = {
          workspaceRoot: umbrella,
          trackedFolders: [],
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(umbrella, { prefix: "t3-launch-broken-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );

        yield* Effect.gen(function* () {
          const taskFolders = yield* TaskFolders.TaskFolders;
          const fixture = makeLaunchFixture({
            workspaceRoot: umbrella,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, taskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            const childRepositories = yield* launches.childWorktreeRepositories({
              projectId,
              parentWorktreePath: null,
            });
            const launched = yield* launches.launch({
              ...launchInput({
                command: "launch:child-broken",
                thread: "thread:child-broken",
                message: "Start",
                workspace: {
                  type: "worktree",
                  baseRef: "HEAD",
                  // As delegate_task passes them for a parent at the project root.
                  ...(childRepositories === undefined
                    ? {}
                    : { repositories: childRepositories, discoveredOptional: true }),
                },
              }),
              createdBy: "agent",
              creationSource: "mcp",
            });
            const settled = yield* preparationSettled(launched.threadId);
            assert.equal(settled.runs[0]?.status, "starting");
            const worktreePath = settled.thread.worktreePath;
            assert(worktreePath !== null);
            const createdFolder = yield* taskFolders.find(worktreePath);
            assert.lengthOf(createdFolder?.repositories ?? [], count - 1);
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.live("a chosen thread or task title names the branch without asking a model", () =>
  withGitRepo("launch-title-branch-", ({ repo }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const workspace = { type: "worktree", baseRef: "main" } as const;
      const launch = Effect.fnUntraced(function* (name: string, title: string) {
        const launched = yield* launches.launch({
          ...launchInput({
            command: `command:launch:${name}`,
            thread: `thread:${name}`,
            message: "Fix the login redirect",
            workspace,
          }),
          title,
          titleRenamed: true,
        });
        return yield* preparationSettled(launched.threadId);
      });
      const parent = yield* launch("first", "Expired sessions");
      assert.equal(parent.thread.branch, "lg/expired-sessions");
      assert.equal(
        (yield* launch("second", "Expired sessions")).thread.branch,
        "lg/expired-sessions-1",
      );
      // The start of the prompt was not chosen, so the model still names it.
      assert.equal((yield* launch("prompt", "Fix the login")).thread.branch, "generated-branch");

      const delegate = Effect.fnUntraced(function* (name: string, title?: string) {
        const run = parent.runs[0]!;
        const commandId = CommandId.make(`command:delegate:${name}`);
        const { storedEvents } = yield* threads.dispatch({
          type: "delegated_task.request",
          commandId,
          parentThreadId: parent.thread.id,
          parentRunId: run.id,
          parentNodeId: run.rootNodeId!,
          task: "Check how long a session lasts",
          ...(title === undefined ? {} : { title }),
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: workspace,
          createdBy: "agent",
          creationSource: "mcp",
        });
        const child = storedEvents.flatMap(({ event }) =>
          event.type === "run.created" ? [event.payload] : [],
        )[0]!;
        yield* launches.prepareRun({ commandId, threadId: child.threadId, runId: child.id });
        return (yield* preparationSettled(child.threadId)).thread.branch;
      });
      assert.equal(yield* delegate("titled", "Session length"), "lg/session-length");
      assert.equal(yield* delegate("untitled"), "generated-branch-1");
    }).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer)),
  ),
);
