import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as PendingUploadOwners from "../src/assets/PendingUploadOwners.ts";
import * as CheckpointStore from "../src/checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../src/config.ts";
import * as GitWorkflow from "../src/git/GitWorkflowService.ts";
import * as LegacyV1ThreadImporter from "../src/orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadImportService from "../src/orchestration-v2/ThreadImportService.ts";
import * as ThreadLaunch from "../src/orchestration-v2/ThreadLaunchService.ts";
import * as ThreadSearch from "../src/orchestration-v2/ThreadSearch.ts";
import * as HandoffGit from "../src/peer/handoff/HandoffGit.ts";
import * as HandoffImport from "../src/peer/handoff/HandoffImport.ts";
import * as ThreadHandoff from "../src/peer/handoff/ThreadHandoff.ts";
import * as PeerForwarding from "../src/peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../src/peer/PeerLinkRequests.ts";
import * as RemoteDelegation from "../src/peer/RemoteDelegation.ts";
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
import * as DocumentText from "../src/provider/DocumentText.ts";
import * as ScheduledTaskService from "../src/scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../src/scheduling/Scheduler.ts";
import * as SecretRequests from "../src/secrets/SecretRequests.ts";
import * as SecretResolver from "../src/secrets/SecretResolver.ts";
import * as SkillHost from "../src/skills/SkillHost.ts";
import * as SkillManager from "../src/skills/SkillManager.ts";
import * as SkillPackages from "../src/skills/SkillPackages.ts";
import * as BranchIssueService from "../src/sourceControl/BranchIssueService.ts";
import * as SourceControlBuiltInDrivers from "../src/sourceControl/builtInDrivers.ts";
import * as SourceControlProviderRegistry from "../src/sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "../src/sourceControl/SourceControlRepositoryService.ts";
import * as TerminalManager from "../src/terminal/Manager.ts";
import * as TextGeneration from "../src/textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../src/vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../src/vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../src/vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../src/vcs/VcsProjectConfig.ts";
import * as LayoutCommandApprovals from "../src/workspace/LayoutCommandApprovals.ts";
import * as TaskFolders from "../src/workspace/TaskFolders.ts";
import * as TaskFolderStore from "../src/workspace/TaskFolderStore.ts";
import * as WorkspacePaths from "../src/workspace/WorkspacePaths.ts";
import * as WorkspaceRepositoryResolver from "../src/workspace/WorkspaceRepositoryResolver.ts";

const layerUnusedTextGeneration = Layer.succeed(
  TextGeneration.TextGeneration,
  TextGeneration.TextGeneration.of({
    generateCommitMessage: () => Effect.die("unused text generation"),
    generatePrContent: () => Effect.die("unused text generation"),
    generateBranchName: () => Effect.die("unused text generation"),
    generateThreadTitle: () => Effect.die("unused text generation"),
    generateReviewGuide: () => Effect.die("unused text generation"),
    generateTranscriptionPostProcessing: () => Effect.die("unused text generation"),
    generateWorkItemDraft: () => Effect.die("unused text generation"),
    generatePredictedMessage: () => Effect.die("unused text generation"),
  }),
);

const layerTerminalManager = Layer.effect(
  TerminalManager.TerminalManager,
  Effect.flatMap(ServerConfig.ServerConfig, (config) =>
    TerminalManager.makeWithOptions({
      logsDir: config.terminalLogsDir,
      ptyAdapter: { spawn: () => Effect.die("unused pty") },
    }),
  ),
);

const layerFoundation = Layer.mergeAll(
  ManagedPolicy.layerTest(),
  FeatureFlags.layer,
  ProcessRunner.layer,
  VcsProcess.layer,
  VcsProjectConfig.layer,
  WorkspacePaths.layer,
  T3ProjectFileLoader.layer,
  IdAllocator.layer,
  ProjectStore.layer,
  LegacyV1ThreadImporter.layer,
  WorktreeSetupTracker.layer,
  TaskFolderStore.layer,
  LayoutCommandApprovals.layer,
  ProviderRegistry.layerEmpty,
  ProviderAdapterRegistry.layerFromAdapters([]),
  layerUnusedTextGeneration,
  PendingUploadOwners.layer,
  ThreadSearch.layer,
  ThreadImportService.layer,
  SecretResolver.layer,
  Scheduler.layer,
).pipe(Layer.provideMerge(DocumentText.layer));

const layerVcsBase = Layer.mergeAll(GitVcsDriver.layer, VcsDriverRegistry.layer).pipe(
  Layer.provideMerge(layerFoundation),
);

const layerSourceControlDrivers = SourceControlBuiltInDrivers.layer.pipe(
  Layer.provideMerge(layerVcsBase),
);

const layerVcsDerived = Layer.mergeAll(
  RepositoryIdentityResolver.layer,
  WorkspaceRepositoryResolver.layer,
  ProjectFaviconResolver.layer,
  layerTerminalManager,
  Layer.fresh(HandoffGit.layer),
  SecretRequests.layer,
  Layer.fresh(PeerForwarding.layer),
  Layer.fresh(PeerLinkRequests.layer),
  SkillManager.layer.pipe(
    Layer.provide(SkillHost.layer.pipe(Layer.provide(SecretResolver.layer))),
    Layer.provide(SkillPackages.layer),
  ),
).pipe(Layer.provideMerge(layerSourceControlDrivers));

const layerProjectAndGit = Layer.mergeAll(
  GitWorkflow.layerGitOnly,
  CheckpointStore.layer,
  ProjectEnrichmentService.layer,
  SourceControlProviderRegistry.layer,
  Layer.fresh(HandoffImport.layer),
).pipe(Layer.provideMerge(layerVcsDerived));

const layerWorkspaceServices = Layer.mergeAll(
  ProjectService.layer,
  SourceControlRepositoryService.layer,
  BranchIssueService.layer,
  Layer.fresh(TaskFolders.layer),
).pipe(Layer.provideMerge(layerProjectAndGit));

const layerProjectOrchestration = Layer.mergeAll(
  ProjectCloneTracker.layer,
  ManagedProjectFolders.layer,
  ProjectSetupScriptRunner.layer,
  Layer.fresh(RemoteDelegation.layer),
  Layer.fresh(ThreadHandoff.layer),
).pipe(Layer.provideMerge(layerWorkspaceServices));

const layerLaunch = ThreadLaunch.layer.pipe(Layer.provideMerge(layerProjectOrchestration));

/**
 * Real supporting service graph for MCP orchestrator / project / thread toolkits over an
 * environment's own SQLite database, settings, secrets, orchestration, and peer-link layers.
 * Tests that customize a service can provide their override before providing this layer.
 */
export const layerMcpToolkitSupport = ScheduledTaskService.layer.pipe(
  Layer.provideMerge(layerLaunch),
);
