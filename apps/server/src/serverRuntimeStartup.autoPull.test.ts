import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  TrimmedNonEmptyString,
  VcsProcessSpawnError,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpServer } from "effect/http";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ProviderTurnStartServiceTestkit from "../testkit/ProviderTurnStartFixtures.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "./background/HostPowerMonitor.ts";
import * as CheckpointStore from "./checkpointing/CheckpointStore.ts";
import * as ServiceLauncherClient from "./cloud/serviceLauncherClient.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "./cloud/serviceProtocol.ts";
import * as ServerConfig from "./config.ts";
import * as DirectEndpoints from "./environment/DirectEndpoints.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as Keybindings from "./keybindings.ts";
import * as McpSessionRegistryTestkit from "./mcp/McpSessionRegistry.testkit.ts";
import * as CommandOutputHub from "./orchestration-v2/CommandOutputHub.ts";
import * as EffectOutbox from "./orchestration-v2/EffectOutbox.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "./orchestration-v2/ProviderAdapterRegistry.ts";
import * as RuntimeLayer from "./orchestration-v2/runtimeLayer.ts";
import * as RuntimePolicy from "./orchestration-v2/RuntimePolicy.ts";
import * as ThreadCommandExecutor from "./orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadLaunch from "./orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "./persistence/Sqlite.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import * as PreviewAgentActivity from "./preview/PreviewAgentActivity.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as ProjectEnrichmentService from "./project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./project/ProjectFaviconResolver.ts";
import * as ProjectService from "./project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "./project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "./project/RepositoryIdentityResolver.ts";
import * as WorktreeSetupTracker from "./project/WorktreeSetupTracker.ts";
import * as ProviderInstallationGate from "./provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "./provider/ProviderInstanceRegistry.ts";
import * as AgentAwarenessRelay from "./relay/AgentAwarenessRelay.ts";
import { ServerActivation } from "./serverActivation.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as SourceControlProviderRegistry from "./sourceControl/SourceControlProviderRegistry.ts";
import * as AnalyticsService from "./telemetry/AnalyticsService.ts";
import * as TextGeneration from "./textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "./vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import { ThreadWorktreeRestore } from "./workspace/restoreMissingWorktree.ts";
import * as WorkspacePaths from "./workspace/WorkspacePaths.ts";

const layerUnusedVcsProcess = Layer.succeed(
  VcsProcess.VcsProcess,
  VcsProcess.VcsProcess.of({
    run: (input) =>
      Effect.fail(
        new VcsProcessSpawnError({
          operation: input.operation,
          command: input.command,
          cwd: input.cwd,
          cause: new Error("unexpected VCS process call in test"),
        }),
      ),
  }),
);

const layerStubVcsDriverRegistry = Layer.effect(
  VcsDriverRegistry.VcsDriverRegistry,
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.makeVcsDriver;
    const handleFor = (cwd: string): VcsDriverRegistry.VcsDriverHandle => ({
      kind: "git",
      repository: {
        kind: "git",
        rootPath: TrimmedNonEmptyString.make(cwd),
        metadataPath: null,
        freshness: {
          observedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
          source: "live-local",
          expiresAt: Option.none(),
        },
      },
      driver,
    });
    return VcsDriverRegistry.VcsDriverRegistry.of({
      get: () => Effect.succeed(driver),
      detect: ({ cwd }) => Effect.succeed(handleFor(cwd)),
      resolve: ({ cwd }) => Effect.succeed(handleFor(cwd)),
    });
  }),
).pipe(
  Layer.provide(layerUnusedVcsProcess),
  Layer.provide(
    Layer.mergeAll(
      FileSystem.layerNoop({ realPath: Effect.succeed }),
      Path.layer,
      NodeCrypto.layer,
    ),
  ),
);

it.effect("parks automatic pull until activation without delaying command readiness", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-auto-pull-project-" });
    const activation = yield* Deferred.make<void>();
    const prepared = yield* Deferred.make<void>();
    const commitTrial = yield* Deferred.make<void>();
    const statusCalled = yield* Deferred.make<string>();
    const statusInterrupted = yield* Deferred.make<void>();
    const projectId = ProjectId.make("auto-pull-project");

    const layerDatabase = Sqlite.layerMemory;
    const layerPlatform = Layer.mergeAll(
      NodeServices.layer,
      NodeCrypto.layer,
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }))),
        ),
      ),
    );
    const layerConfig = Layer.effect(
      ServerConfig.ServerConfig,
      Effect.map(ServerConfig.ServerConfig, (config) => ({
        ...config,
        mode: "desktop" as const,
        cwd,
        host: "localhost",
        port: 3773,
        noBrowser: true,
        startupPresentation: "browser" as const,
        autoBootstrapProjectFromCwd: false,
      })),
    ).pipe(
      Layer.provide(
        ServerConfig.layerTest(cwd, { prefix: "t3code-auto-pull-test-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
      ),
    );
    const layerSettings = ServerSettings.layerTest({ defaultAutoPull: true });
    const layerGit = Layer.effect(
      GitVcsDriver.GitVcsDriver,
      Effect.map(GitVcsDriver.GitVcsDriver, (base) =>
        GitVcsDriver.GitVcsDriver.of({
          ...base,
          statusDetailsRemote: (root) =>
            Deferred.succeed(statusCalled, root).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(statusInterrupted, undefined)),
            ),
        }),
      ),
    ).pipe(
      Layer.provide(GitVcsDriver.layer),
      Layer.provide(layerUnusedVcsProcess),
      Layer.provide(layerConfig),
      Layer.provide(layerPlatform),
    );
    const layerWorkflow = GitWorkflowService.layerGitOnly.pipe(
      Layer.provide(Layer.mergeAll(layerGit, layerStubVcsDriverRegistry, layerPlatform)),
    );
    const layerCoreBase = Layer.mergeAll(
      RuntimeLayer.layerCore,
      RuntimeLayer.layerEventSink,
      EffectOutbox.layer,
      PreviewAgentActivity.layer,
      ThreadCommandExecutor.layer,
      WorktreeSetupTracker.layer,
      ProjectStore.layer,
    ).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          ProjectionStore.layer,
          ProviderAdapterRegistry.layerFromAdapters([]),
          ProviderContinuationRequests.layer,
          McpProviderSessions.layer,
          McpSessionRegistryTestkit.layer,
          ProviderInstanceRegistry.layerEmpty,
          CommandOutputHub.layer.pipe(
            Layer.provide(Layer.merge(RuntimeLayer.layerEventSink, ProjectionStore.layer)),
          ),
          TextGeneration.layer.pipe(
            Layer.provide(
              Layer.merge(ProviderInstallationGate.layer, ProviderInstanceRegistry.layerEmpty),
            ),
          ),
          Layer.succeed(
            RuntimePolicy.RuntimePolicyV2,
            RuntimePolicy.RuntimePolicyV2.of({
              resolve: (input) =>
                Effect.succeed({
                  runtimeMode: input.thread.runtimeMode,
                  interactionMode: input.thread.interactionMode,
                  cwd: input.thread.worktreePath ?? cwd,
                }),
            }),
          ),
          Layer.succeed(
            ThreadWorktreeRestore,
            ThreadWorktreeRestore.of({
              restore: () => Effect.void,
              restoreLeased: () => Effect.void,
              markSetupPending: () => Effect.void,
              pendingSetup: () => Effect.undefined,
              setupDone: () => Effect.void,
              runSetupOnce: (_worktreePath, setup) => setup,
            }),
          ),
          Layer.succeed(
            ProjectSetupScriptRunner.ProjectSetupScriptRunner,
            ProjectSetupScriptRunner.ProjectSetupScriptRunner.of({
              runForThread: () => Effect.succeed({ status: "no-script" }),
            }),
          ),
          CheckpointStore.layer.pipe(
            Layer.provide(Layer.merge(layerStubVcsDriverRegistry, layerUnusedVcsProcess)),
          ),
          ProviderTurnStartServiceTestkit.layer,
        ),
      ),
      Layer.provideMerge(
        Layer.effect(
          SourceControlProviderRegistry.SourceControlProviderRegistry,
          SourceControlProviderRegistry.makeWithProviders([]),
        ).pipe(
          Layer.provide(Layer.merge(layerStubVcsDriverRegistry, TestSourceControlHost.layer())),
        ),
      ),
      Layer.provideMerge(layerSettings),
      Layer.provideMerge(layerConfig),
      Layer.provideMerge(layerDatabase),
      Layer.provideMerge(layerPlatform),
    );

    const layerProjectService = RuntimeLayer.layerProjectService.pipe(
      Layer.tap((context) =>
        ProjectService.ProjectService.use((projects) =>
          projects.create({
            commandId: CommandId.make("seed-auto-pull-project"),
            projectId,
            title: "Auto pull project",
            workspaceRoot: cwd,
          }),
        ).pipe(Effect.provide(context)),
      ),
      Layer.provide(ProjectEnrichmentService.layer),
      Layer.provide(
        Layer.succeed(
          WorkspacePaths.WorkspacePaths,
          WorkspacePaths.WorkspacePaths.of({
            normalizeWorkspaceRoot: (root) => Effect.succeed(root.replace(/\/$/, "")),
            resolveRelativePathWithinRoot: ({ workspaceRoot: root, relativePath }) =>
              Effect.succeed({ absolutePath: `${root}/${relativePath}`, relativePath }),
          }),
        ),
      ),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(
            RepositoryIdentityResolver.RepositoryIdentityResolver,
            RepositoryIdentityResolver.RepositoryIdentityResolver.of({
              resolve: () => Effect.succeed(null),
            }),
          ),
          Layer.succeed(
            ProjectFaviconResolver.ProjectFaviconResolver,
            ProjectFaviconResolver.ProjectFaviconResolver.of({
              invalidate: () => Effect.void,
              resolvePath: () => Effect.succeed(null),
            }),
          ),
        ),
      ),
      Layer.provide(layerCoreBase),
    );

    const layerAuth = EnvironmentAuth.layer.pipe(
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provideMerge(ServerSecretStore.layer),
      Layer.provide(ServerEnvironment.layerIdentity),
      Layer.provide(layerCoreBase),
    );

    const dependencies = Layer.mergeAll(
      layerCoreBase,
      layerProjectService,
      layerAuth,
      ServerLifecycleEvents.layer,
      layerGit,
      layerWorkflow,
      Keybindings.layer.pipe(Layer.provide(layerCoreBase)),
      BackgroundPolicy.layer.pipe(
        Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
        Layer.provide(layerCoreBase),
      ),
      Layer.succeed(
        DirectEndpoints.DirectEndpoints,
        DirectEndpoints.DirectEndpoints.of({
          resolve: () => Effect.succeed([]),
          resolveAvailable: () => Effect.succeed([]),
        }),
      ),
      Layer.succeed(
        AgentAwarenessRelay.AgentAwarenessRelay,
        AgentAwarenessRelay.AgentAwarenessRelay.of({
          publishThread: () => Effect.void,
          drain: Effect.void,
          requestCatchUp: () => Effect.void,
          start: () => Effect.void,
        }),
      ),
      Layer.succeed(
        ServerEnvironment.ServerEnvironment,
        ServerEnvironment.ServerEnvironment.of({
          getEnvironmentId: Effect.succeed(EnvironmentId.make("auto-pull-environment")),
          getDescriptor: Effect.succeed({
            environmentId: EnvironmentId.make("auto-pull-environment"),
            label: "Test environment",
            platform: { os: "darwin", arch: "arm64" },
            serverVersion: "0.0.0-test",
            capabilities: { repositoryIdentity: true },
          }),
        }),
      ),
      Layer.succeed(
        ThreadLaunch.ThreadLaunchService,
        ThreadLaunch.ThreadLaunchService.of({
          launch: (input) =>
            Effect.fail(
              new ThreadManagement.ThreadManagementProviderInstanceDisabledError({
                projectId: input.projectId,
                instanceId: input.modelSelection.instanceId,
              }),
            ),
          checkWorktreeBase: () => Effect.void,
          isNonGitProject: () => Effect.succeed(false),
          childWorktreeRepositories: () => Effect.undefined,
          resolveClientWorkspaceStrategy: () => Effect.succeed({ type: "root" }),
          retryPreparation: () =>
            Effect.fail(
              new ThreadManagement.ThreadManagementProviderInstanceDisabledError({
                projectId,
                instanceId: ProviderInstanceId.make("codex"),
              }),
            ),
          prepareRun: () => Effect.void,
        }),
      ),
      Layer.succeed(
        ServiceLauncherClient.ServiceLauncherClient,
        ServiceLauncherClient.ServiceLauncherClient.of({
          managed: true,
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          requestUpdate: () => Effect.succeed("unused"),
          prepareTrial: () =>
            Deferred.succeed(prepared, undefined).pipe(
              Effect.andThen(Deferred.await(commitTrial)),
              Effect.as(undefined),
            ),
        }),
      ),
      Layer.succeed(
        AnalyticsService.AnalyticsService,
        AnalyticsService.AnalyticsService.of({
          record: () => Effect.succeed(true),
          flush: Effect.void,
          recordOwners: () => Effect.void,
        }),
      ),
      Layer.succeed(
        ExternalLauncher.ExternalLauncher,
        ExternalLauncher.ExternalLauncher.of({
          resolveAvailableEditors: () => Effect.succeed([]),
          resolveFileManagerRevealKind: () => Effect.undefined,
          resolveSettledAvailableEditors: () => Effect.succeed([]),
          resolveSettledFileManagerRevealKind: () => Effect.undefined,
          launchBrowser: () => Effect.void,
          launchEditor: () => Effect.void,
        }),
      ),
      Layer.succeed(
        HttpServer.HttpServer,
        HttpServer.make({
          address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
          serve: () => Effect.void,
        }),
      ),
    );

    yield* Effect.gen(function* () {
      const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
      yield* startup.markHttpListening;

      yield* Effect.raceFirst(Deferred.await(prepared), Deferred.await(statusCalled));
      expect(yield* Deferred.isDone(activation)).toBe(false);
      expect(yield* Deferred.isDone(statusCalled)).toBe(false);
      expect(yield* Deferred.isDone(prepared)).toBe(true);

      yield* Deferred.succeed(commitTrial, undefined);
      yield* Deferred.await(activation);
      expect(yield* Deferred.await(statusCalled)).toBe(cwd);
      yield* startup.awaitCommandReady;
    }).pipe(
      Effect.provide(
        ServerRuntimeStartup.layerWithOptions({
          activate: Deferred.succeed(activation, undefined).pipe(Effect.asVoid),
          awaitAuxiliaryParked: Effect.void,
        }).pipe(Layer.provide(dependencies)),
      ),
      Effect.provideService(ServerActivation, Deferred.await(activation)),
    );
    expect(yield* Deferred.isDone(statusInterrupted)).toBe(true);
  }).pipe(Effect.provide(NodeServices.layer)),
);
