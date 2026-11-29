import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as WorktreeBranchSync from "./WorktreeBranchSync.ts";
import * as GuestShareService from "../guest/GuestShareService.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as Layer from "effect/Layer";
import * as OrchestrationCommandReceipts from "../persistence/OrchestrationCommandReceipts.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as McpAppRequests from "../mcpApps/McpAppRequests.ts";
import * as McpSignInNotices from "../mcp/McpSignInNotices.ts";
import * as McpSignIn from "../mcpApps/McpSignIn.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import * as TextGenerationLazy from "../textGeneration/lazy.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as AgentSessionImporter from "../project/AgentSessionImporterDefinition.ts";
import * as AgentSessionScanner from "../project/AgentSessionScannerDefinition.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ThreadWorkspaceService from "../project/ThreadWorkspaceService.ts";

import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as EventStore from "./EventStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderContinuationService from "./ProviderContinuationService.ts";
import * as ThreadTitleRegenerationService from "./ThreadTitleRegenerationService.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import { layerThreadWorktreeRestore } from "../workspace/restoreMissingWorktree.ts";
import * as ResourceCleanupService from "./ResourceCleanupService.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as WorkflowRuntime from "../workflows/lazy.ts";
import * as ThreadIssueService from "./ThreadIssueService.ts";
import * as ThreadImportService from "./ThreadImportService.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as FeedbackStore from "../feedback/FeedbackStore.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as LazyResource from "../LazyResource.ts";
import * as OrchestratorShell from "./OrchestratorShell.ts";

export const layerProviderSessionManagerProvided = LazyResource.layer(
  ProviderSessionManager.ProviderSessionManagerV2,
  Effect.gen(function* () {
    const { get, current } = yield* LazyResource.makeLayer(
      ProviderSessionManager.ProviderSessionManagerV2,
      Effect.map(
        Effect.promise(() => import("./runtimeExecutionLayer.ts")),
        (live) => live.layerProviderSessionManagerProvided,
      ),
    );
    return ProviderSessionManager.ProviderSessionManagerV2.of({
      shutdown: Effect.flatMap(current, (service) =>
        Option.isSome(service) ? service.value.shutdown : Effect.void,
      ),
      checkCompatible: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.checkCompatible(...args));
      }),
      open: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.open(...args));
      }),
      get: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.get(...args));
      }),
      isLive: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.isLive(...args));
      }),
      close: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.close(...args));
      }),
      closeInstance: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.closeInstance(...args));
      }),
      release: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.release(...args));
      }),
      detach: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.detach(...args));
      }),
      releaseUnlessBusy: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.releaseUnlessBusy(...args));
      }),
      otherWorkingThreads: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.otherWorkingThreads(...args));
      }),
      forgetLoadedProviderThread: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.forgetLoadedProviderThread(...args));
      }),
      subscribePromptSuggestion: (...args) =>
        Stream.unwrap(Effect.map(get, (service) => service.subscribePromptSuggestion(...args))),
    });
  }),
);

export const layerThreadLaunchProvided = LazyResource.layer(
  ThreadLaunchService.ThreadLaunchService,
  Effect.gen(function* () {
    const { get } = yield* LazyResource.makeLayer(
      ThreadLaunchService.ThreadLaunchService,
      Effect.map(
        Effect.promise(() => import("./runtimeExecutionLayer.ts")),
        (live) => live.layerThreadLaunchProvided,
      ),
    );
    return ThreadLaunchService.ThreadLaunchService.of({
      childWorktreeRepositories: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.childWorktreeRepositories(...args));
      }),
      launch: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.launch(...args));
      }),
      resolveClientWorkspaceStrategy: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) =>
          service.resolveClientWorkspaceStrategy(...args),
        );
      }),
      checkWorktreeBase: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.checkWorktreeBase(...args));
      }),
      isNonGitProject: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.isNonGitProject(...args));
      }),
      retryPreparation: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.retryPreparation(...args));
      }),
      prepareRun: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.prepareRun(...args));
      }),
    });
  }),
);

export const layerEffectExecutorProvided = LazyResource.layer(
  EffectWorker.OrchestrationEffectExecutorV2,
  Effect.gen(function* () {
    const { get } = yield* LazyResource.makeLayer(
      EffectWorker.OrchestrationEffectExecutorV2,
      Effect.map(
        Effect.promise(() => import("./runtimeExecutionLayer.ts")),
        (live) => live.layerEffectExecutorProvided,
      ),
    );
    return EffectWorker.OrchestrationEffectExecutorV2.of({
      execute: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.execute(...args));
      }),
    });
  }),
);

export const layerEventInfrastructure = Layer.mergeAll(
  OrchestrationEventStore.layer,
  OrchestrationCommandReceipts.layer,
);

export const layerWorkspaceFoldersProvided = WorkspaceFolders.layer.pipe(
  Layer.provide(Layer.mergeAll(ProjectStore.layer, TaskFolderStore.layer, GitVcsDriver.layer)),
);

export const layerRuntimePolicyProvided = RuntimePolicy.layerFromProjectStore.pipe(
  Layer.provide(layerWorkspaceFoldersProvided),
  Layer.provide(ProjectStore.layer),
);

const layerEventStoreProvided = EventStore.layerFromOrchestrationEventStore.pipe(
  Layer.provide(layerEventInfrastructure),
);
export const layerCommandReceiptStoreProvided =
  CommandReceiptStore.layerFromApplicationReceipts.pipe(Layer.provide(layerEventInfrastructure));

export const layerStores = Layer.mergeAll(
  layerEventInfrastructure,
  layerEventStoreProvided,
  ProjectionStore.layer,
  ProjectStore.layer,
  layerCommandReceiptStoreProvided,
  EffectOutbox.layer,
  TurnItemPositionStore.layer,
);

// The server provides this same layer to thread subscriptions; memoized, they share one registry.
export const layerEventSink = EventSink.layerFromStores.pipe(
  Layer.provide(Layer.merge(layerStores, ThreadViewers.layer)),
);
export const layerProjectionMaintenanceProvided = ProjectionMaintenance.layer.pipe(
  Layer.provide(layerStores),
);
const layerLegacyV1ThreadImporterProvided = LegacyV1ThreadImporter.layer.pipe(
  Layer.provide(layerEventSink),
);

export const layerProjectService = ProjectService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      ProjectStore.layer,
      ProjectionStore.layer,
      layerEventSink,
      IdAllocator.layer,
      layerLegacyV1ThreadImporterProvided,
    ),
  ),
);

export const layerCommandOutputHubProvided = CommandOutputHub.layer.pipe(
  Layer.provide(Layer.merge(layerEventSink, ProjectionStore.layer)),
);

export const layerProviderAuthServiceProvided = ProviderAuthService.layer.pipe(
  Layer.provide(Layer.merge(ProjectionStore.layer, layerProviderSessionManagerProvided)),
);

export const layerOrchestratorProvided = OrchestratorShell.layer.pipe(
  Layer.provide(Layer.mergeAll(layerStores, layerEventSink)),
);

// One scanner serves the wizard's scan and imports, so imports can reuse its candidates.
const layerAgentSessionScannerProvided = LazyResource.layer(
  AgentSessionScanner.AgentSessionScanner,
  Effect.gen(function* () {
    const { get } = yield* LazyResource.makeLayer(
      AgentSessionScanner.AgentSessionScanner,
      Effect.map(
        Effect.promise(() => import("../project/AgentSessionScanner.ts")),
        (runtime) => runtime.layer,
      ),
    );
    return AgentSessionScanner.AgentSessionScanner.of({
      scan: Effect.flatMap(get, (service) => service.scan),
      recentThreads: (...args) =>
        Stream.unwrap(Effect.map(get, (service) => service.recentThreads(...args))),
    });
  }),
).pipe(Layer.provide(ProviderSessionRuntime.layer));
const layerAgentSessionImporterProvided = LazyResource.layer(
  AgentSessionImporter.AgentSessionImporter,
  Effect.gen(function* () {
    const { get } = yield* LazyResource.makeLayer(
      AgentSessionImporter.AgentSessionImporter,
      Effect.map(
        Effect.promise(() => import("../project/AgentSessionImporter.ts")),
        (runtime) => runtime.layer,
      ),
    );
    return AgentSessionImporter.AgentSessionImporter.of({
      importRecentAgentThreads: Effect.fn(
        "AgentSessionImporter.AgentSessionImporter.importRecentAgentThreads",
      )((input) => Effect.flatMap(get, (service) => service.importRecentAgentThreads(input))),
      importNativeHistory: Effect.fn(
        "AgentSessionImporter.AgentSessionImporter.importNativeHistory",
      )((input) => Effect.flatMap(get, (service) => service.importNativeHistory(input))),
    });
  }),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      layerAgentSessionScannerProvided,
      layerProjectService,
      layerOrchestratorProvided,
      layerEventSink,
      IdAllocator.layer,
      ProviderSessionRuntime.layer,
      ProviderAdapterRegistry.layerFromProviderInstanceRegistry,
      ThreadCommandExecutor.layer,
      layerProjectionMaintenanceProvided,
    ),
  ),
);

export const layerThreadManagementProvided = ThreadManagementService.layerWithLegacyImporter.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerOrchestratorProvided,
      layerLegacyV1ThreadImporterProvided,
      layerCommandReceiptStoreProvided,
      layerProviderSessionManagerProvided,
      layerThreadWorktreeRestore,
    ),
  ),
);
export const layerProjectSetupScriptRunner = ProjectSetupScriptRunner.layer.pipe(
  Layer.provide(layerProjectService),
  // Whether a thread came from a linked environment, which skips setup.
  Layer.provide(ProjectionStore.layer),
);
export const layerManagedProjectFoldersProvided = ManagedProjectFolders.layer.pipe(
  Layer.provide(layerProjectService),
);
const layerThreadImportProvided = ThreadImportService.layer.pipe(
  Layer.provide(Layer.merge(layerEventSink, layerThreadManagementProvided)),
);
const layerWorkflowsProvided = WorkflowRuntime.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerThreadLaunchProvided,
      layerThreadManagementProvided,
      ThreadIssueService.layer.pipe(Layer.provide(layerOrchestratorProvided)),
    ).pipe(Layer.provideMerge(layerProjectService)),
  ),
  // Layers memoize by reference, so these are the links Settings and agents use.
  Layer.provide(PeerMcpClient.layer.pipe(Layer.provideMerge(PeerLinks.layer))),
);
const layerSecretRequestsProvided = SecretRequests.layer.pipe(
  Layer.provide(layerThreadManagementProvided),
);
// Cards are shown from /mcp and answered over WebSocket; one instance serializes both.
const layerFeedbackStoreProvided = FeedbackStore.layer.pipe(
  Layer.provide(layerThreadManagementProvided),
);
const layerScheduledTaskProvided = ScheduledTaskService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerThreadLaunchProvided,
      layerThreadManagementProvided,
      layerManagedProjectFoldersProvided,
      layerSecretRequestsProvided,
    ),
  ),
);
const layerThreadWorkspaceServiceProvided = ThreadWorkspaceService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerManagedProjectFoldersProvided,
      layerThreadManagementProvided,
      layerScheduledTaskProvided,
    ).pipe(Layer.provideMerge(layerProjectService)),
  ),
);
const layerProviderContinuationWorkerProvided = ProviderContinuationService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      ProviderContinuationRequests.layer,
      layerThreadManagementProvided,
      IdAllocator.layer,
    ),
  ),
);
export const layerThreadTitleRegenerationProvided = ThreadTitleRegenerationService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerThreadManagementProvided,
      ProjectStore.layer,
      TextGenerationLazy.layer.pipe(Layer.provide(ProviderInstallationGate.layer)),
    ),
  ),
);
const layerEffectWorkerProvided = EffectWorker.layer.pipe(
  Layer.provide(Layer.merge(layerStores, layerEffectExecutorProvided)),
);
const layerProviderRuntimeRecoveryProvided = ProviderRuntimeRecoveryService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerEffectWorkerProvided,
      layerStores,
      layerEventSink,
      IdAllocator.layer,
      ProjectionStore.layer,
    ),
  ),
);

const layerMcpAppRequestsProvided = McpAppRequests.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      McpAppModelContext.layer,
      layerOrchestratorProvided,
      layerThreadManagementProvided,
      layerProviderSessionManagerProvided,
    ),
  ),
);

const layerMcpSignInProvided = McpSignIn.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerThreadManagementProvided,
      layerProviderSessionManagerProvided,
      ProjectionStore.layer,
      McpSignInNotices.layer.pipe(
        Layer.provide(Layer.mergeAll(ProjectionStore.layer, layerEventSink, IdAllocator.layer)),
      ),
    ),
  ),
);

export const layer = Layer.mergeAll(
  layerCommandOutputHubProvided,
  layerOrchestratorProvided,
  layerMcpAppRequestsProvided,
  layerMcpSignInProvided,
  layerThreadManagementProvided,
  layerEffectWorkerProvided,
  layerProviderSessionManagerProvided,
  layerProviderAuthServiceProvided,
  layerProviderRuntimeRecoveryProvided,
  layerProjectionMaintenanceProvided,
  layerLegacyV1ThreadImporterProvided,
);

export const layerProduction = Layer.mergeAll(
  WorktreeBranchSync.layer.pipe(
    Layer.provide(Layer.merge(layerThreadManagementProvided, ProjectionStore.layer)),
  ),
  layer,
  layerManagedProjectFoldersProvided,
  layerThreadLaunchProvided,
  layerThreadImportProvided,
  layerScheduledTaskProvided,
  layerWorkflowsProvided,
  layerThreadWorkspaceServiceProvided,
  layerSecretRequestsProvided,
  layerFeedbackStoreProvided,
  GuestShareService.layer.pipe(
    Layer.provide(Layer.merge(layerOrchestratorProvided, layerCommandOutputHubProvided)),
  ),
  UsageLimitRecoveryWorker.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ProjectionStore.layer,
        layerThreadManagementProvided,
        layerOrchestratorProvided,
      ),
    ),
  ),
  layerProviderContinuationWorkerProvided,
  layerAgentSessionScannerProvided,
  layerAgentSessionImporterProvided,
  // Terminal launch restores through it, so turn start still runs setup.
  layerThreadWorktreeRestore,
  EffectOutbox.layerPruneWorker.pipe(Layer.provide(EffectOutbox.layer)),
).pipe(
  Layer.provide(ResourceCleanupService.layer.pipe(Layer.provide(layerScheduledTaskProvided))),
  Layer.provideMerge(layerProjectService),
  Layer.provide(Scheduler.layer),
  Layer.provideMerge(layerEventInfrastructure),
);
