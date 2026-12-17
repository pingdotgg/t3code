import * as ProjectKnowledge from "../src/project/knowledge/ProjectKnowledge.ts";
import * as ModelEvaluations from "../src/modelEvaluations/ModelEvaluations.ts";
import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";
import { DEFAULT_SIGNAL_EXPORT } from "@t3tools/shared/observability";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type {
  ManagedPolicyDocument,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderReplayTranscript,
  ResponseStreamingMode,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import type * as Scope from "effect/Scope";
import type * as SqlClient from "effect/sql/SqlClient";
import type { MigrationError } from "effect/sql/Migrator";
import type { SqlError } from "effect/sql/SqlError";

import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as CheckpointStore from "../src/checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../src/config.ts";
import * as McpSessionRegistryTestkit from "../src/mcp/McpSessionRegistry.testkit.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as ManagedPolicy from "../src/policy/ManagedPolicy.ts";
import * as PreviewAgentActivity from "../src/preview/PreviewAgentActivity.ts";
import * as ProjectSetupScriptRunner from "../src/project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../src/project/WorktreeSetupTracker.ts";
import * as ProviderInstallationGate from "../src/provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../src/provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../src/serverSettings.ts";
import * as SourceControlProviderRegistry from "../src/sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "../src/textGeneration/TextGeneration.ts";
import * as VcsDriverRegistry from "../src/vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../src/vcs/VcsProcess.ts";
import {
  layerThreadWorktreeRestore,
  ThreadWorktreeRestore,
} from "../src/workspace/restoreMissingWorktree.ts";
import * as EffectOutbox from "../src/orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../src/orchestration-v2/EffectWorker.ts";
import type * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import type * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "../src/orchestration-v2/ProviderRuntimeRecoveryService.ts";
import type * as ProviderSessionManager from "../src/orchestration-v2/ProviderSessionManager.ts";
import * as ProviderTurnStartServiceTestkit from "./ProviderTurnStartFixtures.ts";
import * as RuntimeLayer from "../src/orchestration-v2/runtimeLayer.ts";
import * as RuntimePolicy from "../src/orchestration-v2/RuntimePolicy.ts";
import * as ThreadCommandExecutor from "../src/orchestration-v2/ThreadCommandExecutor.ts";
import * as CommandOutputRecorder from "./CommandOutputRecorder.ts";
import {
  runOrchestratorV2Scenario,
  type OrchestratorV2ScenarioStepError,
  type OrchestratorV2Scenario,
  type OrchestratorV2ScenarioResult,
} from "./OrchestratorScenario.ts";
import {
  makeProviderReplayGate,
  type ProviderReplayGate,
} from "@t3tools/provider-testing/replayGate";

export function makeReplayServerConfig(
  scenario: string,
): Effect.Effect<
  ServerConfig.ServerConfig["Service"],
  PlatformError.PlatformError,
  FileSystem.FileSystem | Path.Path | Scope.Scope
> {
  const safeScenario = scenario.replace(/[^a-z0-9_-]+/gi, "-");
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({
      prefix: `t3-orchestration-v2-replay-${safeScenario}-`,
    });
    const stateDir = path.join(baseDir, "userdata");
    const logsDir = path.join(stateDir, "logs");
    const providerLogsDir = path.join(logsDir, "provider");
    const terminalLogsDir = path.join(logsDir, "terminals");
    const attachmentsDir = path.join(stateDir, "attachments");
    const environmentThemesDir = path.join(stateDir, "themes");
    const worktreesDir = path.join(baseDir, "worktrees");
    const providerStatusCacheDir = path.join(baseDir, "caches");

    for (const directory of [
      stateDir,
      logsDir,
      providerLogsDir,
      terminalLogsDir,
      attachmentsDir,
      environmentThemesDir,
      worktreesDir,
      providerStatusCacheDir,
    ]) {
      yield* fs.makeDirectory(directory, { recursive: true });
    }

    return {
      logLevel: "Error",
      traceMinLevel: "Info",
      traceTimingEnabled: true,
      traceBatchWindowMs: 200,
      traceMaxBytes: 10 * 1024 * 1024,
      traceMaxFiles: 10,
      otelEnvironment: OtelEnvironment.none,
      otlpTracesUrl: undefined,
      otlpMetricsUrl: undefined,
      otlpLogsUrl: undefined,
      otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
      otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
      otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
      mode: "web",
      port: 0,
      host: undefined,
      cwd: process.cwd(),
      baseDir,
      staticDir: undefined,
      devUrl: undefined,
      devAllowedOrigins: [],
      noBrowser: false,
      startupPresentation: "browser",
      tailscaleServeEnabled: false,
      tailscaleServePort: 443,
      desktopBootstrapToken: undefined,
      autoBootstrapProjectFromCwd: false,
      logWebSocketEvents: false,
      stateDir,
      codeIndexDir: path.join(stateDir, "code-index"),
      dbPath: path.join(stateDir, "state.sqlite"),
      keybindingsConfigPath: path.join(stateDir, "keybindings.json"),
      settingsPath: path.join(stateDir, "settings.json"),
      providerStatusCacheDir,
      worktreesDir,
      worktreeCheckoutCacheDir: path.join(providerStatusCacheDir, "worktree-checkouts"),
      workflowsDir: path.join(baseDir, "workflows"),
      attachmentsDir,
      browserArtifactsDir: path.join(stateDir, "browser-artifacts"),
      environmentThemesDir,
      logsDir,
      serverLogPath: path.join(logsDir, "server.log"),
      serverTracePath: path.join(logsDir, "server.trace.ndjson"),
      providerLogsDir,
      providerEventLogPath: path.join(providerLogsDir, "events.log"),
      terminalLogsDir,
      anonymousIdPath: path.join(stateDir, "anonymous-id"),
      environmentIdPath: path.join(stateDir, "environment-id"),
      serverRuntimeStatePath: path.join(stateDir, "server-runtime.json"),
      secretsDir: path.join(stateDir, "secrets"),
    };
  });
}

export interface OrchestratorV2ProviderReplayScenario<
  Transcript extends ProviderReplayTranscript = ProviderReplayTranscript,
> extends OrchestratorV2Scenario {
  readonly transcript: Transcript;
  readonly runtimePolicyOverride?: RuntimePolicy.RuntimePolicyV2Override;
}

export interface OrchestratorV2ProviderReplayHarness<
  Transcript extends ProviderReplayTranscript = ProviderReplayTranscript,
  Error = never,
> {
  readonly driver: ProviderDriverKind;
  readonly decodeTranscript: (
    transcript: ProviderReplayTranscript,
  ) => Effect.Effect<Transcript, Error>;
  readonly makeProviderAdapterRegistryLayer: (
    transcript: Transcript,
    options?: { readonly replayGate?: ProviderReplayGate },
  ) => Layer.Layer<
    ProviderAdapterRegistry.ProviderAdapterRegistryV2,
    Error,
    McpProviderSessions.McpProviderSessions
  >;
}

/** Settings that enable the instance a replay runs on; drivers such as OpenCode start disabled. */
export const enabledInstanceSettings = (variant: {
  readonly driver: ProviderDriverKind;
  readonly modelSelection: { readonly instanceId: ProviderInstanceId };
}) => ({
  providerInstances: {
    [variant.modelSelection.instanceId]: { driver: variant.driver, enabled: true },
  },
});

export interface ProviderReplayLayerOptions {
  readonly databaseLayer?: Layer.Layer<
    SqlClient.SqlClient,
    MigrationError | PlatformError.PlatformError | SqlError
  >;
  /** Runs the effect worker's daemon; tests that leave it off claim work with `runOnce`. */
  readonly runEffectWorker?: boolean;
  readonly recoverOnStartup?: boolean;
  readonly continueThreadsAfterServerUpdate?: boolean;
  readonly threadGroupsEnabled?: boolean;
  readonly responseStreamingMode?: ResponseStreamingMode;
  /** Server settings over the harness defaults, such as to enable a provider instance. */
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  /** Lets a test hold a projection read open to order concurrent dispatches. */
  readonly wrapProjectionStore?: (
    store: ProjectionStore.ProjectionStoreV2Shape,
  ) => ProjectionStore.ProjectionStoreV2Shape;
  readonly managedPolicy?: ManagedPolicyDocument;
  readonly worktreeSetup?: {
    readonly pending: ThreadWorktreeRestore["Service"]["pendingSetup"];
    readonly run: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  };
  /** The instances the ingestor reads snapshots from, such as an endpoint behind a hub. */
  readonly providerInstances?: Partial<
    ProviderInstanceRegistry.ProviderInstanceRegistry["Service"]
  >;
  /** Answers title generation; a test that queues one and leaves this out fails loudly. */
  readonly textGeneration?: Partial<TextGeneration.TextGeneration["Service"]>;
  /**
   * Provides `ProviderContinuationRequests` in place of the live queue, such as to record what the
   * orchestrator offers. It is a reference, so the layer's type cannot name it.
   */
  readonly continuationRequests?: Layer.Layer<never>;
}

export function runOrchestratorV2ProviderReplayScenario<
  Transcript extends ProviderReplayTranscript,
  Error,
>(
  scenario: OrchestratorV2ProviderReplayScenario<Transcript>,
  harness: OrchestratorV2ProviderReplayHarness<Transcript, Error>,
  options: ProviderReplayLayerOptions = {},
): Effect.Effect<
  OrchestratorV2ScenarioResult,
  | Orchestrator.OrchestratorV2Error
  | OrchestratorV2ScenarioStepError
  | Error
  | MigrationError
  | PlatformError.PlatformError
  | SqlError,
  never
> {
  const replayGate = makeProviderReplayGate(
    scenario.steps?.flatMap((step) =>
      step.type === "release_replay_gate" || step.type === "release_replay_gate_after_waiting"
        ? [step.label]
        : [],
    ) ?? [],
  );
  const layer = layerProviderReplay(scenario, harness, {
    ...options,
    replayGate,
  });

  return Effect.gen(function* () {
    const result = yield* runOrchestratorV2Scenario(scenario, { replayGate });
    const recorder = yield* CommandOutputRecorder.CommandOutputRecorder;
    return { ...result, commandOutput: yield* recorder.snapshot };
  }).pipe(Effect.provide(layer));
}

export function layerProviderReplay<Transcript extends ProviderReplayTranscript, Error>(
  scenario: OrchestratorV2ProviderReplayScenario<Transcript>,
  harness: OrchestratorV2ProviderReplayHarness<Transcript, Error>,
  options: ProviderReplayLayerOptions & { readonly replayGate?: ProviderReplayGate } = {},
): Layer.Layer<
  | Orchestrator.OrchestratorV2
  | EffectWorker.OrchestrationEffectWorkerV2
  | EventSink.EventSinkV2
  | CommandOutputRecorder.CommandOutputRecorder
  | ProviderSessionManager.ProviderSessionManagerV2,
  Error | MigrationError | PlatformError.PlatformError | SqlError
> {
  const layerRegistry = harness.makeProviderAdapterRegistryLayer(
    scenario.transcript,
    options.replayGate === undefined ? {} : { replayGate: options.replayGate },
  );
  return layerWithRegistry(scenario, layerRegistry, options);
}

export const layerTestIntelligence = Layer.mergeAll(
  Layer.mock(ModelEvaluations.ModelEvaluations)({ enqueueRun: () => Effect.void }),
  Layer.mock(ProjectKnowledge.ProjectKnowledge)({
    nativeDeliveryEstimate: () => Effect.succeed(0),
    readDeliveryState: () =>
      Effect.succeed({ sent: false, sentThisAttempt: false, uncertain: false }),
    readSentDeliveries: () => Effect.succeed([]),
    recordViews: () => Effect.void,
    recall: () => Effect.succeed({ _tag: "Skipped", reason: "no_match" }),
  }),
);

export function layerWithRegistry<Error>(
  scenario: Pick<OrchestratorV2ProviderReplayScenario, "name" | "runtimePolicyOverride">,
  registryLayer: Layer.Layer<
    ProviderAdapterRegistry.ProviderAdapterRegistryV2,
    Error,
    McpProviderSessions.McpProviderSessions
  >,
  options: ProviderReplayLayerOptions = {},
) {
  const layerServerConfig = Layer.effect(
    ServerConfig.ServerConfig,
    makeReplayServerConfig(scenario.name).pipe(Effect.orDie),
  ).pipe(Layer.provide(NodeServices.layer));
  // A thread without a worktree would otherwise fall back to process.cwd(), so checkpoints
  // would run git against the checkout running the tests and race its other users.
  const layerScenarioWorkspacePolicy = Layer.effect(
    RuntimePolicy.RuntimePolicyV2,
    Effect.gen(function* () {
      const workspace = yield* checkpointWorkspace(
        scenario.name.replace(/[^a-z0-9_-]+/gi, "-"),
      ).pipe(Effect.orDie);
      return {
        resolve: (input) =>
          Effect.succeed({
            runtimeMode: input.thread.runtimeMode,
            interactionMode: input.thread.interactionMode,
            cwd: input.thread.worktreePath ?? workspace,
          }),
      };
    }),
  );
  const layerServerSettings = Layer.unwrap(
    Effect.map(ManagedPolicy.fromDocument("/test/policy.json", options.managedPolicy), (policy) =>
      ServerSettings.layerTest(
        {
          // Replays were recorded without prompt suggestions, which ask the provider for more.
          promptSuggestionsEnabled: false,
          enableAgentGitHubReadGate: false,
          responseStreamingMode: options.responseStreamingMode ?? "turn",
          ...(options.continueThreadsAfterServerUpdate === undefined
            ? {}
            : { continueThreadsAfterServerUpdate: options.continueThreadsAfterServerUpdate }),
          ...(options.threadGroupsEnabled === undefined
            ? {}
            : { threadGroupsEnabled: options.threadGroupsEnabled }),
          ...options.settings,
        },
        policy.summary,
      ),
    ),
  ).pipe(Layer.orDie);
  const wrapProjectionStore = options.wrapProjectionStore;
  // Projection writes go through the event sink's own store; the graph reads through this one.
  const layerProjectionStore =
    wrapProjectionStore === undefined
      ? ProjectionStore.layer
      : Layer.effect(
          ProjectionStore.ProjectionStoreV2,
          Effect.map(ProjectionStore.ProjectionStoreV2, wrapProjectionStore),
        ).pipe(Layer.provide(ProjectionStore.layer));
  // Replays were recorded without T3's MCP server, so no provider session is handed one.
  const layerMcpProviderSessions = Layer.effect(
    McpProviderSessions.McpProviderSessions,
    Effect.map(McpProviderSessions.McpProviderSessions, (sessions) => ({
      ...sessions,
      set: () => Effect.void,
    })),
  ).pipe(Layer.provide(McpProviderSessions.layer));
  const layerContinuationRequests =
    options.continuationRequests ?? ProviderContinuationRequests.layer;
  const layerLeaves = Layer.mergeAll(
    registryLayer.pipe(
      Layer.provide(Layer.merge(layerContinuationRequests, layerMcpProviderSessions)),
    ),
    layerContinuationRequests,
    RuntimePolicy.layerEnforcingCeiling.pipe(
      Layer.provide(
        scenario.runtimePolicyOverride === undefined
          ? layerScenarioWorkspacePolicy
          : RuntimePolicy.layerWithOverride(scenario.runtimePolicyOverride).pipe(
              Layer.provide(layerScenarioWorkspacePolicy),
            ),
      ),
    ),
    layerProjectionStore,
    CommandOutputRecorder.layer.pipe(
      Layer.provide(Layer.merge(RuntimeLayer.layerEventSink, ProjectionStore.layer)),
    ),
    (options.textGeneration === undefined
      ? TextGeneration.layer
      : Layer.effect(
          TextGeneration.TextGeneration,
          Effect.map(TextGeneration.TextGeneration, (real) =>
            TextGeneration.TextGeneration.of({ ...real, ...options.textGeneration }),
          ),
        ).pipe(Layer.provide(TextGeneration.layer))
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          ProviderInstanceRegistry.layerEmpty,
          Layer.effect(
            SourceControlProviderRegistry.SourceControlProviderRegistry,
            SourceControlProviderRegistry.makeWithProviders([]),
          ).pipe(
            Layer.provide(
              Layer.mergeAll(
                VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer)),
                TestSourceControlHost.layer(),
              ),
            ),
          ),
          ProviderInstallationGate.layer,
          FetchHttpClient.layer,
        ),
      ),
    ),
    options.worktreeSetup?.pending === undefined
      ? layerThreadWorktreeRestore
      : Layer.effect(
          ThreadWorktreeRestore,
          Effect.map(ThreadWorktreeRestore, (real) =>
            ThreadWorktreeRestore.of({
              ...real,
              pendingSetup: options.worktreeSetup!.pending,
              runSetupOnce: (_worktreePath, setup) => setup,
            }),
          ),
        ).pipe(Layer.provide(layerThreadWorktreeRestore)),
  );
  const layerReplayRuntime = Layer.mergeAll(
    RuntimeLayer.layerCore,
    RuntimeLayer.layerEventSink,
    EffectOutbox.layer,
    // The same memoized instances the orchestrator and run execution service use.
    PreviewAgentActivity.layer,
    ThreadCommandExecutor.layer,
    WorktreeSetupTracker.layer,
  ).pipe(
    Layer.provide(layerTestIntelligence),
    Layer.provideMerge(layerLeaves),
    Layer.provide(
      CheckpointStore.layer.pipe(
        Layer.provide(VcsDriverRegistry.layer),
        Layer.provide(VcsProcess.layer),
      ),
    ),
    Layer.provide(
      Layer.succeed(
        ProjectSetupScriptRunner.ProjectSetupScriptRunner,
        ProjectSetupScriptRunner.ProjectSetupScriptRunner.of({
          runForThread:
            options.worktreeSetup?.run ?? (() => Effect.succeed({ status: "no-script" as const })),
        }),
      ),
    ),
    Layer.provide(ProviderTurnStartServiceTestkit.layer),
    Layer.provide(
      Layer.mergeAll(
        options.providerInstances === undefined
          ? ProviderInstanceRegistry.layerEmpty
          : Layer.effect(
              ProviderInstanceRegistry.ProviderInstanceRegistry,
              Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (empty) =>
                ProviderInstanceRegistry.ProviderInstanceRegistry.of({
                  ...empty,
                  ...options.providerInstances,
                }),
              ),
            ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
        layerMcpProviderSessions,
        McpSessionRegistryTestkit.layer,
        layerServerSettings,
        layerServerConfig,
      ),
    ),
    Layer.provide(options.databaseLayer ?? SqlitePersistence.layerMemory),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  if (options.runEffectWorker === false) {
    return layerReplayRuntime;
  }
  // Build recovery before runtime so it commits before the effect worker claims work.
  const layerStartupRecovery =
    options.recoverOnStartup === true
      ? Layer.effectDiscard(
          ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService.use(
            (recovery) => recovery.recover,
          ).pipe(Effect.orDie),
        ).pipe(Layer.provide(layerReplayRuntime))
      : Layer.empty;
  return Layer.effect(
    Orchestrator.OrchestratorV2,
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.recoverDelegatedTasks;
      yield* EffectWorker.runDaemon.pipe(Effect.forkScoped);
      return orchestrator;
    }),
  ).pipe(Layer.provideMerge(layerReplayRuntime), Layer.provide(layerStartupRecovery));
}
