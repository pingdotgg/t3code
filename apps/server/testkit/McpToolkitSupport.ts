import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, type ExecutionEnvironmentDescriptor } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as PendingUploadOwners from "../src/assets/PendingUploadOwners.ts";
import * as ServerSecretStore from "../src/auth/ServerSecretStore.ts";
import * as CheckpointStore from "../src/checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../src/config.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as GitWorkflow from "../src/git/GitWorkflowService.ts";
import * as CommandReceiptStore from "../src/orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as EventStore from "../src/orchestration-v2/EventStore.ts";
import * as LegacyV1ThreadImporter from "../src/orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadImportService from "../src/orchestration-v2/ThreadImportService.ts";
import * as ThreadLaunch from "../src/orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../src/orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../src/orchestration-v2/ThreadSearch.ts";
import * as HandoffGit from "../src/peer/handoff/HandoffGit.ts";
import * as HandoffImport from "../src/peer/handoff/HandoffImport.ts";
import * as ThreadHandoff from "../src/peer/handoff/ThreadHandoff.ts";
import * as PeerForwarding from "../src/peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../src/peer/PeerLinkRequests.ts";
import * as PeerLinks from "../src/peer/PeerLinks.ts";
import * as PeerMcpClient from "../src/peer/PeerMcpClient.ts";
import * as RemoteDelegation from "../src/peer/RemoteDelegation.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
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
import * as DocumentText from "../src/provider/DocumentText.ts";
import * as ProviderRegistry from "../src/provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../src/scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../src/scheduling/Scheduler.ts";
import * as SecretRequests from "../src/secrets/SecretRequests.ts";
import * as SecretResolver from "../src/secrets/SecretResolver.ts";
import * as ServerSettings from "../src/serverSettings.ts";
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
import * as SkillManager from "../src/skills/SkillManager.ts";
import * as BranchIssueService from "../src/sourceControl/BranchIssueService.ts";
import * as ProviderReplayHarness from "./ProviderReplayHarness.ts";

const layerUnusedTextGeneration = Layer.succeed(
  TextGeneration.TextGeneration,
  TextGeneration.TextGeneration.of({
    generateCommitMessage: () => Effect.die("unused text generation"),
    generatePrContent: () => Effect.die("unused text generation"),
    generateBranchName: () => Effect.die("unused text generation"),
    generateThreadTitle: () => Effect.die("unused text generation"),
    generateReviewGuide: () => Effect.die("unused text generation"),
    generateWorkItemDraft: () => Effect.die("unused text generation"),
    generatePredictedMessage: () => Effect.die("unused text generation"),
    generateTranscriptionPostProcessing: () => Effect.die("unused text generation"),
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
);

const layerVcsBase = Layer.mergeAll(GitVcsDriver.layer, VcsDriverRegistry.layer).pipe(
  Layer.provideMerge(layerFoundation),
);

const layerSourceControlDrivers = SourceControlBuiltInDrivers.layer.pipe(
  Layer.provideMerge(layerVcsBase),
);

const layerVcsDerived = Layer.mergeAll(
  RepositoryIdentityResolver.layer,
  ProjectFaviconResolver.layer,
  layerTerminalManager,
  Layer.fresh(HandoffGit.layer),
  SecretRequests.layer,
  Layer.fresh(PeerForwarding.layer),
  Layer.fresh(PeerLinkRequests.layer),
  WorkspaceRepositoryResolver.layer,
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
const layerUnusedSkillManager = Layer.succeed(
  SkillManager.SkillManager,
  SkillManager.SkillManager.of({
    mutate: () => Effect.die("unused skill manager"),
    edit: () => Effect.die("unused skill manager"),
    inspect: () => Effect.die("unused skill manager"),
    exportSkill: () => Effect.die("unused skill manager"),
    previewCopy: () => Effect.die("unused skill manager"),
    copy: () => Effect.die("unused skill manager"),
    tick: Effect.die("unused skill manager"),
    snapshot: Effect.die("unused skill manager"),
    changes: Stream.empty,
    meituanSource: Stream.empty,
    drain: Effect.void,
  }),
);

export const layerMcpToolkitSupport = ScheduledTaskService.layer.pipe(
  Layer.provideMerge(layerLaunch),
  Layer.provideMerge(DocumentText.layer),
  Layer.provideMerge(layerUnusedSkillManager),
);

const defaultEnvironmentDescriptor: ExecutionEnvironmentDescriptor = {
  environmentId: EnvironmentId.make("env-local"),
  label: "Test",
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.0.0",
  capabilities: { repositoryIdentity: false },
};

export const makeMcpTestBaseLayer = (options?: {
  readonly prefix?: string;
  readonly name?: string;
  readonly baseDir?: string;
  readonly environmentDescriptor?: ExecutionEnvironmentDescriptor;
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly managedPolicy?: Parameters<typeof ManagedPolicy.layerTest>[0];
  readonly runEffectWorker?: boolean;
}) => {
  const descriptor = options?.environmentDescriptor ?? defaultEnvironmentDescriptor;
  const layerConfig = ServerConfig.layerTest(options?.baseDir ?? process.cwd(), {
    prefix: options?.prefix ?? "t3-mcp-test-",
  }).pipe(Layer.provide(NodeServices.layer));
  const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const layerStores = Layer.mergeAll(
    EventStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
  ).pipe(Layer.provideMerge(layerDatabase));
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: options?.name ?? "mcp-test" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: options?.runEffectWorker ?? false,
      ...(options?.managedPolicy !== undefined ? { managedPolicy: options.managedPolicy } : {}),
      continuationRequests: Layer.succeed(
        ProviderContinuationRequests.ProviderContinuationRequests,
        { offer: () => Effect.void, take: Effect.never },
      ),
    },
  );
  const layerSecrets = ServerSecretStore.layer.pipe(
    Layer.provideMerge(layerConfig),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerManagedPolicy = ManagedPolicy.layerTest(options?.managedPolicy);
  const layerSettings = ServerSettings.layerTest(options?.settings).pipe(
    Layer.provide(layerManagedPolicy),
  );
  const layerThreads = ThreadManagementService.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.mergeAll(layerOrchestrator, layerSettings, layerManagedPolicy)),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
    Layer.provideMerge(layerStores),
    Layer.provideMerge(layerSecrets),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerEnv = Layer.succeed(
    ServerEnvironment.ServerEnvironment,
    ServerEnvironment.ServerEnvironment.of({
      getEnvironmentId: Effect.succeed(descriptor.environmentId),
      getDescriptor: Effect.succeed(descriptor),
    }),
  );
  const layerPeerLinks = PeerMcpClient.layer.pipe(
    Layer.provideMerge(PeerLinks.layer),
    Layer.provide(FetchHttpClient.layer),
  );
  return layerMcpToolkitSupport.pipe(
    Layer.provideMerge(layerPeerLinks),
    Layer.provideMerge(layerEnv),
    Layer.provideMerge(layerThreads),
    Layer.provide(FetchHttpClient.layer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
};
