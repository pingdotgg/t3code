import * as WorktreeBranchSync from "./WorktreeBranchSync.ts";
import * as GuestShareService from "../guest/GuestShareService.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as OrchestrationCommandReceipts from "../persistence/OrchestrationCommandReceipts.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as PreviewAgentActivity from "../preview/PreviewAgentActivity.ts";
import * as McpAppRequests from "../mcpApps/McpAppRequests.ts";
import * as McpSignIn from "../mcpApps/McpSignIn.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as AgentSessionImporter from "../project/AgentSessionImporter.ts";
import * as AgentSessionScanner from "../project/AgentSessionScanner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ScratchThreadPromotion from "../project/ScratchThreadPromotion.ts";
import * as CheckpointCaptureService from "./CheckpointCaptureService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as CommandPolicy from "./CommandPolicy.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as EventStore from "./EventStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as BotStore from "../bots/BotStore.ts";
import * as DreamingService from "../bots/DreamingService.ts";
import * as MemoryNotesService from "../bots/MemoryNotesService.ts";
import * as MemoryProvenanceService from "../bots/MemoryProvenanceService.ts";
import * as BotService from "../bots/BotService.ts";
import * as DeliverableService from "../bots/DeliverableService.ts";
import * as EventConnectorService from "../bots/EventConnectorService.ts";
import * as UnattendedBudgetService from "../bots/UnattendedBudgetService.ts";
import * as BotImportService from "../bots/import/BotImportService.ts";
import * as PipelineService from "../bots/PipelineService.ts";
import * as ProcedureService from "../bots/ProcedureService.ts";
import * as PipelineStore from "../bots/PipelineStore.ts";
import * as RunReportService from "../bots/RunReportService.ts";
import * as TeamService from "../bots/TeamService.ts";
import * as TeamStore from "../bots/TeamStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderContinuationService from "./ProviderContinuationService.ts";
import * as ThreadTitleRegenerationService from "./ThreadTitleRegenerationService.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderSwitchService from "./ProviderSwitchService.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import { layerThreadWorktreeRestore } from "../workspace/restoreMissingWorktree.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as ResourceCleanupService from "./ResourceCleanupService.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as WorkflowRuntime from "../workflows/WorkflowRuntime.ts";
import * as ThreadIssueService from "./ThreadIssueService.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as ThreadForkService from "./ThreadForkService.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as DowntimeRecoveryService from "../bots/DowntimeRecoveryService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";

export const layerEventInfrastructure = Layer.mergeAll(
  OrchestrationEventStore.layer,
  OrchestrationCommandReceipts.layer,
);

const layerWorkspaceFoldersProvided = WorkspaceFolders.layer.pipe(
  Layer.provide(Layer.merge(ProjectStore.layer, TaskFolderStore.layer)),
);

const layerRuntimePolicyProvided = RuntimePolicy.layerFromProjectStore.pipe(
  Layer.provide(layerWorkspaceFoldersProvided),
  Layer.provide(ProjectStore.layer),
);

const layerEventStoreProvided = EventStore.layerFromOrchestrationEventStore.pipe(
  Layer.provide(layerEventInfrastructure),
);
const layerCommandReceiptStoreProvided = CommandReceiptStore.layerFromApplicationReceipts.pipe(
  Layer.provide(layerEventInfrastructure),
);

const layerStores = Layer.mergeAll(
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
const layerProjectionMaintenanceProvided = ProjectionMaintenance.layer.pipe(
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

const layerProviderEventIngestorProvided = ProviderEventIngestor.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerEventSink,
      IdAllocator.layer,
      ProjectionStore.layer,
      ThreadCommandExecutor.layer,
      GitVcsDriver.layer,
    ),
  ),
);

const layerCheckpointServiceProvided = CheckpointService.layer.pipe(
  Layer.provide(Layer.merge(IdAllocator.layer, layerWorkspaceFoldersProvided)),
);
const layerContextHandoffServiceProvided = ContextHandoffService.layer.pipe(
  Layer.provide(IdAllocator.layer),
);

const layerProviderSwitchServiceProvided = ProviderSwitchService.layer.pipe(
  Layer.provide(ProviderAdapterRegistry.layerFromProviderInstanceRegistry),
);

const layerCommandOutputHubProvided = CommandOutputHub.layer.pipe(
  Layer.provide(Layer.merge(layerEventSink, ProjectionStore.layer)),
);

const layerProviderSessionManagerProvided = ProviderSessionManager.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerCommandOutputHubProvided,
      ProviderAdapterRegistry.layerFromProviderInstanceRegistry,
      layerEventSink,
      IdAllocator.layer,
      layerProviderEventIngestorProvided,
      ProjectionStore.layer,
      ProviderInstallationGate.layer,
    ),
  ),
);

const layerProviderAuthServiceProvided = ProviderAuthService.layer.pipe(
  Layer.provide(Layer.merge(ProjectionStore.layer, layerProviderSessionManagerProvided)),
);

const layerRunExecutionServiceProvided = RunExecutionService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      McpAppModelContext.layer,
      PreviewAgentActivity.layer,
      layerCheckpointServiceProvided,
      layerEventSink,
      IdAllocator.layer,
      layerProviderEventIngestorProvided,
      TurnItemPositionStore.layer,
      ThreadCommandExecutor.layer,
    ),
  ),
);

const layerProviderTurnStartServiceProvided = ProviderTurnStartService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerContextHandoffServiceProvided,
      layerEventSink,
      IdAllocator.layer,
      ProjectionStore.layer,
      layerProviderSessionManagerProvided,
      layerProviderAuthServiceProvided,
      layerRunExecutionServiceProvided,
      layerRuntimePolicyProvided,
      TurnItemPositionStore.layer,
      // The same instance as thread management's, which hands over send-time recreations.
      layerThreadWorktreeRestore,
    ),
  ),
);

const layerProviderTurnControlServiceProvided = ProviderTurnControlService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerEventSink,
      McpAppModelContext.layer,
      ProjectionStore.layer,
      layerProviderSessionManagerProvided,
    ),
  ),
);
const layerRuntimeRequestServiceProvided = RuntimeRequestService.layer.pipe(
  Layer.provide(Layer.merge(ProjectionStore.layer, layerProviderSessionManagerProvided)),
);
const layerCheckpointRollbackServiceProvided = CheckpointRollbackService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      ProjectStore.layer,
      layerCheckpointServiceProvided,
      layerEventSink,
      IdAllocator.layer,
      ProjectionStore.layer,
      layerProviderSessionManagerProvided,
      ThreadCommandExecutor.layer,
      layerRuntimePolicyProvided,
    ),
  ),
);
const layerCheckpointCaptureServiceProvided = CheckpointCaptureService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerCheckpointServiceProvided,
      layerEventSink,
      IdAllocator.layer,
      ProjectionStore.layer,
      ThreadCommandExecutor.layer,
    ),
  ),
);
const layerRunFinalizationServiceProvided = RunFinalizationService.layer.pipe(
  Layer.provide(Layer.merge(layerCheckpointCaptureServiceProvided, ProjectionStore.layer)),
);

const layerOrchestratorProvided = Orchestrator.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerCheckpointServiceProvided,
      CommandPolicy.layer,
      layerStores,
      layerEventSink,
      layerCommandReceiptStoreProvided,
      layerContextHandoffServiceProvided,
      IdAllocator.layer,
      ProjectStore.layer,
      TaskFolderStore.layer,
      ProviderAdapterRegistry.layerFromProviderInstanceRegistry,
      // Reuse the continuation worker's layer reference so memoization shares one request queue.
      ProviderContinuationRequests.layer,
      layerProviderEventIngestorProvided,
      layerRuntimePolicyProvided,
      layerProviderSessionManagerProvided,
      layerProviderSwitchServiceProvided,
      layerRunExecutionServiceProvided,
      ThreadForkService.layer,
    ),
  ),
);

// One scanner serves the wizard's scan and imports, so imports can reuse its candidates.
const layerAgentSessionScannerProvided = AgentSessionScanner.layer.pipe(
  Layer.provide(ProviderSessionRuntime.layer),
);
const layerAgentSessionImporterProvided = AgentSessionImporter.layer.pipe(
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
    ),
  ),
);

const layerThreadManagementProvided = ThreadManagementService.layerWithLegacyImporter.pipe(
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
const layerManagedProjectFoldersProvided = ManagedProjectFolders.layer.pipe(
  Layer.provide(layerProjectService),
);
const layerThreadLaunchProvided = ThreadLaunchService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerProjectSetupScriptRunner,
      layerManagedProjectFoldersProvided,
      layerThreadManagementProvided,
      layerCommandReceiptStoreProvided,
      layerEventSink,
      IdAllocator.layer,
    ).pipe(Layer.provideMerge(layerProjectService)),
  ),
);
const layerBotStoreProvided = BotStore.layer;
// Exported beside the bot stores: the /mcp bots toolkit resolves it per call.
const layerMemoryProvenanceProvided = MemoryProvenanceService.layer.pipe(
  Layer.provide(layerBotStoreProvided),
);
const layerTeamStoreProvided = TeamStore.layer;
const layerPipelineStoreProvided = PipelineStore.layer;
const layerWorkflowsProvided = WorkflowRuntime.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerThreadLaunchProvided,
      layerThreadManagementProvided,
      ThreadIssueService.layer.pipe(Layer.provide(layerOrchestratorProvided)),
      // The built-in pipeline definition reads the bot stores; stage threads
      // get their `bot:` tag through the orchestrator.
      layerBotStoreProvided,
      layerTeamStoreProvided,
      layerPipelineStoreProvided,
      layerOrchestratorProvided,
    ).pipe(Layer.provideMerge(layerProjectService)),
  ),
  // Layers memoize by reference, so these are the links Settings and agents use.
  Layer.provide(PeerMcpClient.layer.pipe(Layer.provideMerge(PeerLinks.layer))),
);
const layerSecretRequestsProvided = SecretRequests.layer.pipe(
  Layer.provide(layerThreadManagementProvided),
);
// One shared budget-ledger instance: exported for the runtime and visible to
// the bot hook, which reads it optionally so tests without it stay unchanged.
const layerUnattendedBudgetProvided = UnattendedBudgetService.layer;
const layerBotHookProvided = BotService.botHookLayer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerBotStoreProvided,
      layerTeamStoreProvided,
      layerOrchestratorProvided,
      layerUnattendedBudgetProvided,
    ),
  ),
);
// The recovery hook feeds the ledger service; only a deliberate resume reaches back
// into the scheduled-task service, and that requirement sits on the resume effect
// itself, so the layer graph stays acyclic.
const layerDowntimeRecoveryProvided = DowntimeRecoveryService.layer;
const layerRecoveryHookProvided = Layer.unwrap(
  Effect.gen(function* () {
    const service = yield* DowntimeRecoveryService.DowntimeRecoveryService;
    // Recording is best-effort: a ledger hiccup must never break the scheduler.
    return Layer.succeed(ScheduledTaskService.ScheduledTaskRecoveryHook, {
      onMissedOccurrence: Effect.fn("ScheduledTaskRecoveryHook.onMissedOccurrence")((input) =>
        service.recordMissedOccurrence(input).pipe(Effect.ignore),
      ),
      onInterruptedOnRestart: Effect.fn("ScheduledTaskRecoveryHook.onInterruptedOnRestart")(
        (input) => service.recordInterruptedOnRestart(input).pipe(Effect.ignore),
      ),
    });
  }),
).pipe(Layer.provide(layerDowntimeRecoveryProvided));
const layerRunReportServiceProvided = RunReportService.layer.pipe(
  Layer.provide(Layer.mergeAll(layerWorkflowsProvided)),
);
// The hook publishes through the report service; the service never depends on
// scheduled tasks, so there is no layer cycle. A disabled feature rejects the
// publish, which the hook swallows as a no-op.
const layerScheduledTaskRunReportHookProvided = Layer.unwrap(
  Effect.gen(function* () {
    const reports = yield* RunReportService.RunReportService;
    const onTaskRunFinished: ScheduledTaskService.ScheduledTaskRunReportHookShape["onTaskRunFinished"] =
      (input) =>
        reports
          .publish({
            dedupeKey: input.dedupeKey,
            sourceKind: "scheduled_task",
            sourceId: input.task.id,
            title: input.task.title,
            outcome: input.outcome,
            summary: input.summary,
            projectId: input.task.projectId,
            scheduledTaskId: input.task.id,
            ...(input.task.botId === undefined ? {} : { botId: input.task.botId }),
            ...(input.threadId === null ? {} : { threadId: input.threadId }),
            evidence: input.evidence,
          })
          .pipe(Effect.asVoid, Effect.ignore);
    return Layer.succeed(ScheduledTaskService.ScheduledTaskRunReportHook, { onTaskRunFinished });
  }),
).pipe(Layer.provide(layerRunReportServiceProvided));

const layerScheduledTaskProvided = ScheduledTaskService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerThreadLaunchProvided,
      layerThreadManagementProvided,
      layerManagedProjectFoldersProvided,
      layerSecretRequestsProvided,
      layerBotHookProvided,
      layerRecoveryHookProvided,
      layerScheduledTaskRunReportHookProvided,
    ),
  ),
);
const layerBotServiceProvided = BotService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerBotStoreProvided,
      layerTeamStoreProvided,
      layerPipelineStoreProvided,
      layerScheduledTaskProvided,
      layerThreadLaunchProvided,
      layerOrchestratorProvided,
      ProjectStore.layer,
    ),
  ),
);
const layerTeamServiceProvided = TeamService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(layerBotStoreProvided, layerTeamStoreProvided, layerPipelineStoreProvided),
  ),
);
const layerPipelineServiceProvided = PipelineService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerBotStoreProvided,
      layerTeamStoreProvided,
      layerPipelineStoreProvided,
      layerWorkflowsProvided,
    ),
  ),
);
const layerProcedureServiceProvided = ProcedureService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerBotStoreProvided,
      layerScheduledTaskProvided,
      layerThreadManagementProvided,
    ),
  ),
);
// The provider registry is ambient (provideMerge'd at the server layer), so
// it propagates here as a requirement instead of being provided explicitly.
const layerBotImportProvided = BotImportService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(layerBotStoreProvided, layerScheduledTaskProvided, ProjectStore.layer),
  ),
);
// ServerSettings, ProjectStore and AssetSigner are ambient (provideMerge'd at
// the server layer), so they propagate here as requirements.
const layerDeliverableServiceProvided = DeliverableService.layer;
// ServerSettings is ambient (provideMerge'd at the server layer), so it
// propagates here as a requirement instead of being provided explicitly.
const layerEventConnectorProvided = EventConnectorService.layer.pipe(
  Layer.provide(Layer.mergeAll(layerBotStoreProvided, layerScheduledTaskProvided)),
);
const layerMemoryNotesProvided = MemoryNotesService.layer.pipe(
  Layer.provide(layerBotStoreProvided),
);
// ServerSettings is ambient like for the event connector; the reconcile
// only reads it and never writes.
const layerDreamingProvided = DreamingService.layer.pipe(
  Layer.provide(Layer.mergeAll(layerBotStoreProvided, layerScheduledTaskProvided)),
);
const layerScratchThreadPromotionProvided = ScratchThreadPromotion.layer.pipe(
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
const layerThreadTitleRegenerationProvided = ThreadTitleRegenerationService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerThreadManagementProvided,
      ProjectStore.layer,
      TextGeneration.layer.pipe(Layer.provide(ProviderInstallationGate.layer)),
    ),
  ),
);
const layerEffectExecutorProvided = EffectWorker.layerExecutor.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerRunFinalizationServiceProvided,
      layerCheckpointRollbackServiceProvided,
      layerProviderSessionManagerProvided,
      layerProviderTurnControlServiceProvided,
      layerProviderTurnStartServiceProvided,
      layerRuntimeRequestServiceProvided,
      layerThreadTitleRegenerationProvided,
      layerThreadManagementProvided,
      ProjectionStore.layer,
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
  Layer.provide(Layer.merge(layerThreadManagementProvided, layerProviderSessionManagerProvided)),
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
  layerScheduledTaskProvided,
  // Exported, not just provided to the bot layers: the /mcp bots toolkit resolves it per call.
  layerBotStoreProvided,
  layerMemoryProvenanceProvided,
  layerTeamStoreProvided,
  layerPipelineStoreProvided,
  layerTeamServiceProvided,
  layerPipelineServiceProvided,
  layerProcedureServiceProvided,
  layerBotServiceProvided,
  layerRunReportServiceProvided,
  layerBotImportProvided,
  layerDeliverableServiceProvided,
  layerEventConnectorProvided,
  layerMemoryNotesProvided,
  layerDreamingProvided,
  layerUnattendedBudgetProvided,
  layerDowntimeRecoveryProvided,
  layerWorkflowsProvided,
  layerScratchThreadPromotionProvided,
  layerSecretRequestsProvided,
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
  EffectOutbox.layerPruneWorker.pipe(Layer.provide(EffectOutbox.layer)),
).pipe(
  Layer.provide(ResourceCleanupService.layer.pipe(Layer.provide(layerScheduledTaskProvided))),
  Layer.provideMerge(layerProjectService),
  Layer.provide(Scheduler.layer),
  Layer.provideMerge(layerEventInfrastructure),
);
