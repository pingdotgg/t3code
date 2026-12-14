import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
  type ServerProvider,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";

import * as ServerSecretStore from "../src/auth/ServerSecretStore.ts";
import * as CheckpointStore from "../src/checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../src/config.ts";
import * as GitWorkflow from "../src/git/GitWorkflowService.ts";
import { CodexProviderCapabilities } from "../src/orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../src/orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../src/orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as EventStore from "../src/orchestration-v2/EventStore.ts";
import * as LegacyV1ThreadImporter from "../src/orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../src/orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../src/orchestration-v2/ThreadManagementService.ts";
import * as ThreadViewers from "../src/orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../src/orchestration-v2/TurnItemPositionStore.ts";
import * as ManagedPolicy from "../src/policy/ManagedPolicy.ts";
import * as ProcessRunner from "../src/processRunner.ts";
import * as ManagedProjectFolders from "../src/project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../src/project/ProjectCloneTracker.ts";
import * as ProjectEnrichmentService from "../src/project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../src/project/ProjectFaviconResolver.ts";
import * as ProjectService from "../src/project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../src/project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../src/project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../src/project/T3ProjectFileLoader.ts";
import * as WorktreeSetupTracker from "../src/project/WorktreeSetupTracker.ts";
import * as ProviderRegistry from "../src/provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../src/scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../src/scheduling/Scheduler.ts";
import * as SecretRequests from "../src/secrets/SecretRequests.ts";
import * as ServerSettings from "../src/serverSettings.ts";
import * as SourceControlProviderRegistry from "../src/sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "../src/sourceControl/SourceControlRepositoryService.ts";
import * as TerminalManager from "../src/terminal/Manager.ts";
import * as TextGeneration from "../src/textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../src/vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../src/vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../src/vcs/VcsProcess.ts";
import * as LayoutCommandApprovals from "../src/workspace/LayoutCommandApprovals.ts";
import * as TaskFolders from "../src/workspace/TaskFolders.ts";
import * as TaskFolderStore from "../src/workspace/TaskFolderStore.ts";
import * as WorkspacePaths from "../src/workspace/WorkspacePaths.ts";
import * as ProviderReplayHarness from "./ProviderReplayHarness.ts";

const defaultCodexAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("ScheduledTaskHarness does not run live provider turns"),
};

export interface ScheduledTaskDepsOptions {
  /** Supply an existing `SqlClient` to share one SQLite database across service restarts. */
  readonly sql?: SqlClient.SqlClient;
  readonly policy?: Parameters<typeof ManagedPolicy.layerTest>[0];
  readonly adapters?: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>;
  readonly scheduler?: Scheduler.Scheduler["Service"];
  readonly processRunner?: ProcessRunner.ProcessRunner["Service"];
  /** Settings for the services and, with `providers`, for the task service's account choice. */
  readonly serverSettings?: Parameters<typeof ServerSettings.layerTest>[0];
  /** Gives the task service a provider registry reporting these providers. */
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly decorateLaunch?: (
    real: ThreadLaunchService.ThreadLaunchService["Service"],
  ) => ThreadLaunchService.ThreadLaunchService["Service"];
  readonly decorateThreadManagement?: (
    real: ThreadManagementService.ThreadManagementService["Service"],
  ) => ThreadManagementService.ThreadManagementService["Service"];
  readonly decorateSecretRequests?: (
    real: SecretRequests.SecretRequests["Service"],
  ) => SecretRequests.SecretRequests["Service"];
  readonly decorateManagedFolders?: (
    real: ManagedProjectFolders.ManagedProjectFolders["Service"],
  ) => ManagedProjectFolders.ManagedProjectFolders["Service"];
}

/**
 * Wires the real `ThreadLaunchService`, `ThreadManagementService`, `ManagedProjectFolders`,
 * `SecretRequests`, `ServerSecretStore`, `ProjectService`, and `OrchestratorV2` over the caller's
 * `SqlClient`, allowing `ScheduledTaskService.layer` to be started or restarted against the same
 * SQLite database with zero `Layer.mock`.
 */
function makeScheduledTaskDepsLayer(options: ScheduledTaskDepsOptions = {}) {
  const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerConfig = ServerConfig.layerTest("/repo", {
    prefix: "t3-sched-test-",
  }).pipe(Layer.provide(layerNode));
  const layerServerSettings = ServerSettings.layerTest(options.serverSettings);
  const layerWorkspacePaths = WorkspacePaths.layer.pipe(Layer.provide(NodeServices.layer));
  const layerVcsProcess = VcsProcess.layer.pipe(Layer.provide(layerNode));
  const layerGit = GitVcsDriver.layer.pipe(
    Layer.provideMerge(layerConfig),
    Layer.provide(layerVcsProcess),
    Layer.provide(layerNode),
  );
  const layerVcsDriverRegistry = VcsDriverRegistry.layer.pipe(
    Layer.provide(layerVcsProcess),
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
  const layerTerminalManager = Layer.effect(
    TerminalManager.TerminalManager,
    Effect.flatMap(ServerConfig.ServerConfig, (config) =>
      TerminalManager.makeWithOptions({
        logsDir: config.terminalLogsDir,
        ptyAdapter: { spawn: () => Effect.die("unused pty") },
      }),
    ),
  ).pipe(Layer.provide(ProcessRunner.layer), Layer.provide(layerConfig), Layer.provide(layerNode));

  const layerSecretStore = ServerSecretStore.layer.pipe(
    Layer.provide(layerConfig),
    Layer.provide(layerNode),
  );
  const layerSecretResolver = SecretResolver.layer({
    drivers: [],
    secretProviders: Effect.succeed({}),
  }).pipe(Layer.provide(layerNode));

  const layerIdentityResolver = Layer.succeed(
    RepositoryIdentityResolver.RepositoryIdentityResolver,
    RepositoryIdentityResolver.RepositoryIdentityResolver.of({
      resolve: () => Effect.succeed(null),
    }),
  );
  const layerProjectEnrichment = ProjectEnrichmentService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerIdentityResolver,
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
  );

  const layerDatabase =
    options.sql === undefined
      ? SqlitePersistence.layerMemory
      : Layer.succeed(SqlClient.SqlClient, options.sql);
  const layerManagedPolicy = ManagedPolicy.layerTest(options.policy);

  const layerStores = Layer.mergeAll(
    EventStore.layer,
    ProjectStore.layer,
    CommandReceiptStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    EffectOutbox.layer,
    TurnItemPositionStore.layer,
  );
  const layerEventSink = EventSink.layerFromStores.pipe(
    Layer.provide(Layer.mergeAll(layerStores, ProjectionStore.layer, ThreadViewers.layer)),
  );
  const layerProjectService = ProjectService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ProjectStore.layer,
        ProjectionStore.layer,
        layerEventSink,
        IdAllocator.layer,
        LegacyV1ThreadImporter.layer.pipe(Layer.provide(layerEventSink)),
        layerConfig,
        layerServerSettings,
        layerProjectEnrichment,
      ).pipe(
        Layer.provideMerge(layerDatabase),
        Layer.provideMerge(NodeCrypto.layer),
        Layer.provideMerge(layerWorkspacePaths),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );

  const layerBaseManagedFolders = ManagedProjectFolders.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerConfig,
        layerProjectService,
        layerWorkspacePaths,
        layerGit,
        layerGitWorkflow,
        layerNode,
      ),
    ),
  );
  const layerManagedFolders =
    options.decorateManagedFolders === undefined
      ? layerBaseManagedFolders
      : Layer.effect(
          ManagedProjectFolders.ManagedProjectFolders,
          Effect.map(
            Effect.service(ManagedProjectFolders.ManagedProjectFolders),
            options.decorateManagedFolders,
          ),
        ).pipe(Layer.provide(layerBaseManagedFolders));

  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "scheduled-task-harness" },
    ProviderAdapterRegistry.layerFromAdapters(options.adapters ?? [defaultCodexAdapter]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      ...(options.policy === undefined ? {} : { managedPolicy: options.policy }),
    },
  );
  const layerReceipts = CommandReceiptStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(layerDatabase),
  );
  const layerOutbox = EffectOutbox.layer.pipe(Layer.provide(layerDatabase));

  const layerBaseThreadManagement = Layer.fresh(
    ThreadManagementService.layerWithLegacyImporter,
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerOrchestrator,
        layerReceipts,
        layerServerSettings,
        LegacyV1ThreadImporter.layer.pipe(
          Layer.provide(Layer.mergeAll(layerOrchestrator, layerDatabase)),
        ),
      ),
    ),
  );

  const layerThreadManagement =
    options.decorateThreadManagement === undefined
      ? layerBaseThreadManagement
      : Layer.effect(
          ThreadManagementService.ThreadManagementService,
          Effect.map(
            Effect.service(ThreadManagementService.ThreadManagementService),
            options.decorateThreadManagement,
          ),
        ).pipe(Layer.provide(layerBaseThreadManagement));

  const layerBaseSecretRequests = SecretRequests.layer.pipe(
    Layer.provide(
      Layer.mergeAll(layerSecretStore, layerThreadManagement, layerSecretResolver, layerNode),
    ),
  );
  const layerSecretRequests =
    options.decorateSecretRequests === undefined
      ? layerBaseSecretRequests
      : Layer.effect(
          SecretRequests.SecretRequests,
          Effect.map(Effect.service(SecretRequests.SecretRequests), options.decorateSecretRequests),
        ).pipe(Layer.provide(layerBaseSecretRequests));

  const layerTaskFolders = TaskFolders.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerConfig,
        layerGit,
        layerVcsDriverRegistry,
        layerProjectService,
        layerWorkspacePaths,
        TaskFolderStore.layer,
        LayoutCommandApprovals.layer,
        ProjectStore.layer,
        layerVcsProcess,
      ).pipe(
        Layer.provideMerge(layerGitWorkflow),
        Layer.provideMerge(layerOrchestrator),
        Layer.provideMerge(layerManagedPolicy),
        Layer.provideMerge(layerDatabase),
        Layer.provideMerge(layerNode),
      ),
    ),
  );

  const layerBaseThreadLaunch = ThreadLaunchService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerConfig,
        layerProjectService,
        layerManagedFolders,
        layerThreadManagement,
        layerReceipts,
        layerOutbox,
        layerGit,
        layerCheckpointStore,
        layerTerminalManager,
        layerTaskFolders,
        WorktreeSetupTracker.layer,
        ProviderRegistry.layerEmpty,
        ProjectCloneTracker.layer.pipe(
          Layer.provide(
            SourceControlRepositoryService.layer.pipe(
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
            ),
          ),
        ),
        Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
          runForThread: () => Effect.succeed({ status: "no-script" as const }),
        }),
        Layer.succeed(
          TextGeneration.TextGeneration,
          TextGenerationOperations.fromRunner("ScheduledTaskHarness", (request) =>
            TextGenerationOperations.decodeJsonReply(
              request,
              "ScheduledTaskHarness",
              request.operation === "generateThreadTitle"
                ? JSON.stringify({ title: "Scheduled task" })
                : JSON.stringify({ branch: "scheduled-branch" }),
            ),
          ),
        ),
        IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
      ).pipe(
        Layer.provideMerge(layerOrchestrator),
        Layer.provideMerge(layerGitWorkflow),
        Layer.provideMerge(layerServerSettings),
        Layer.provideMerge(layerManagedPolicy),
        Layer.provideMerge(layerNode),
      ),
    ),
  );

  const layerThreadLaunch =
    options.decorateLaunch === undefined
      ? layerBaseThreadLaunch
      : Layer.effect(
          ThreadLaunchService.ThreadLaunchService,
          Effect.map(
            Effect.service(ThreadLaunchService.ThreadLaunchService),
            options.decorateLaunch,
          ),
        ).pipe(Layer.provide(layerBaseThreadLaunch));

  const layerScheduler =
    options.scheduler === undefined
      ? Scheduler.layer
      : Layer.succeed(Scheduler.Scheduler, Scheduler.Scheduler.of(options.scheduler));

  const base = Layer.mergeAll(
    layerDatabase,
    layerScheduler,
    layerThreadLaunch,
    layerThreadManagement,
    layerManagedFolders,
    layerSecretRequests,
    layerSecretStore,
    layerProjectService,
  ).pipe(
    Layer.provideMerge(layerOrchestrator),
    Layer.provideMerge(layerManagedPolicy),
    Layer.provideMerge(NodeCrypto.layer),
  );

  const providers = options.providers;
  const withProviders =
    providers === undefined
      ? base
      : Layer.mergeAll(
          base,
          layerServerSettings,
          Layer.effect(
            ProviderRegistry.ProviderRegistry,
            Effect.map(Effect.service(ProviderRegistry.ProviderRegistry), (registry) => ({
              ...registry,
              getProviders: Effect.succeed(providers),
            })),
          ).pipe(Layer.provide(ProviderRegistry.layerEmpty)),
        );

  return options.processRunner === undefined
    ? withProviders
    : Layer.merge(
        withProviders,
        Layer.succeed(
          ProcessRunner.ProcessRunner,
          ProcessRunner.ProcessRunner.of(options.processRunner),
        ),
      );
}

export function makeStubLaunchResult(
  threadId: ThreadId,
  input: ThreadLaunchService.ThreadLaunchInput,
  resumed = false,
): ThreadLaunchService.ThreadLaunchResult {
  const now = DateTime.makeUnsafe("2026-07-01T00:00:00.000Z");
  const projection: OrchestrationV2ThreadProjection = {
    thread: {
      id: threadId,
      projectId: input.projectId,
      title: input.title,
      providerInstanceId: input.modelSelection.instanceId,
      modelSelection: input.modelSelection,
      runtimeMode: input.runtimeMode,
      interactionMode: input.interactionMode,
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdBy: "user",
      creationSource: "web",
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
    runs: [],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: now,
  };
  return { threadId, projection, resumed };
}

export function makeScheduledTaskServiceLayer(options: ScheduledTaskDepsOptions = {}) {
  return ScheduledTaskService.layer.pipe(Layer.provideMerge(makeScheduledTaskDepsLayer(options)));
}
