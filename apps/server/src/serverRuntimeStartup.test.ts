import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { VcsProcessSpawnError } from "@t3tools/contracts/vcs";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderTurnStartServiceTestkit from "../testkit/ProviderTurnStartFixtures.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "./background/HostPowerMonitor.ts";
import * as CheckpointStore from "./checkpointing/CheckpointStore.ts";
import * as EnvironmentKeys from "./cloud/environmentKeys.ts";
import * as ServiceLauncherClient from "./cloud/serviceLauncherClient.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "./cloud/serviceProtocol.ts";
import * as ServerConfig from "./config.ts";
import * as DeviceService from "./device/DeviceService.ts";
import * as DirectEndpoints from "./environment/DirectEndpoints.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as Keybindings from "./keybindings.ts";
import * as McpSessionRegistryTestkit from "./mcp/McpSessionRegistry.testkit.ts";
import * as CommandOutputHub from "./orchestration-v2/CommandOutputHub.ts";
import * as EffectOutbox from "./orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "./orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecovery from "./orchestration-v2/ProviderRuntimeRecoveryService.ts";
import { ClaudeProviderCapabilities } from "./orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import * as RuntimeLayer from "./orchestration-v2/runtimeLayer.ts";
import * as RuntimePolicy from "./orchestration-v2/RuntimePolicy.ts";
import * as ThreadCommandExecutor from "./orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadLaunch from "./orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as OrchestrationMilestones from "./milestones/OrchestrationMilestones.ts";
import * as Sqlite from "./persistence/Sqlite.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import * as PreviewAgentActivity from "./preview/PreviewAgentActivity.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as ProjectEnrichmentService from "./project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./project/ProjectFaviconResolver.ts";
import * as ManagedProjectFolders from "./project/ManagedProjectFolders.ts";
import * as ProjectService from "./project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "./project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "./project/RepositoryIdentityResolver.ts";
import * as WorktreeSetupTracker from "./project/WorktreeSetupTracker.ts";
import * as ProviderInstallationGate from "./provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "./provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./provider/ProviderRegistry.ts";
import * as AgentAwarenessRelay from "./relay/AgentAwarenessRelay.ts";
import { ServerActivation } from "./serverActivation.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as SourceControlProviderRegistry from "./sourceControl/SourceControlProviderRegistry.ts";
import { layerTestAnalytics } from "../testkit/AnalyticsFixtures.ts";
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

const layerGitVcsDriver = (overrides: Partial<GitVcsDriver.GitVcsDriver["Service"]> = {}) =>
  Layer.effect(
    GitVcsDriver.GitVcsDriver,
    Effect.map(GitVcsDriver.GitVcsDriver, (base) =>
      GitVcsDriver.GitVcsDriver.of({
        ...base,
        ...overrides,
      }),
    ),
  ).pipe(
    Layer.provide(GitVcsDriver.layer),
    Layer.provide(layerUnusedVcsProcess),
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3code-startup-git-test-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
        Layer.provideMerge(NodeCrypto.layer),
      ),
    ),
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

const remoteStatusDetails = (
  overrides: Partial<GitVcsDriver.GitRemoteStatusDetails> = {},
): GitVcsDriver.GitRemoteStatusDetails => ({
  isRepo: true,
  hasPrimaryRemote: true,
  defaultBranch: "main",
  isDefaultBranch: true,
  branch: "main",
  upstreamRef: "origin/main",
  hasUpstream: true,
  aheadCount: 0,
  behindCount: 0,
  aheadOfDefaultCount: 0,
  ...overrides,
});

const localStatusDetails = (
  overrides: Partial<GitVcsDriver.GitStatusDetails> = {},
): GitVcsDriver.GitStatusDetails => ({
  isRepo: true,
  hasOriginRemote: true,
  isDefaultBranch: true,
  branch: "main",
  upstreamRef: "origin/main",
  hasWorkingTreeChanges: false,
  workingTree: { files: [], insertions: 0, deletions: 0 },
  hasUpstream: true,
  aheadCount: 0,
  behindCount: 0,
  aheadOfDefaultCount: 0,
  ...overrides,
});

const layerStartupDependencies = (options: {
  readonly cwd: string;
  readonly config?: Partial<ServerConfig.ServerConfig["Service"]>;
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly git?: Partial<GitVcsDriver.GitVcsDriver["Service"]>;
  readonly wrapProjectService?: (
    base: ProjectService.ProjectService["Service"],
  ) => Effect.Effect<ProjectService.ProjectService["Service"]>;
  readonly launchThread?: ThreadLaunch.ThreadLaunchService["Service"]["launch"];
  readonly launcherClient?: ServiceLauncherClient.ServiceLauncherClient["Service"];
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly adapters?: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>;
  readonly startMilestones?: OrchestrationMilestones.OrchestrationMilestones["Service"]["start"];
  readonly sqlite?: Layer.Layer<
    Layer.Success<typeof Sqlite.layerMemory>,
    Layer.Error<typeof Sqlite.layerMemory>
  >;
}) => {
  const layerDatabase = options.sqlite ?? Sqlite.layerMemory;
  const layerConfig = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.map(ServerConfig.ServerConfig, (config) => ({
      ...config,
      mode: "web" as const,
      cwd: options.cwd,
      host: "localhost",
      port: 3773,
      noBrowser: true,
      startupPresentation: "browser" as const,
      autoBootstrapProjectFromCwd: false,
      ...options.config,
    })),
  ).pipe(
    Layer.provide(
      ServerConfig.layerTest(options.cwd, { prefix: "t3code-startup-test-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
  );
  const layerSettings = ServerSettings.layerTest(options.settings);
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
  const layerGit = layerGitVcsDriver(options.git);
  const layerWorkflow = GitWorkflowService.layerGitOnly.pipe(
    Layer.provide(Layer.mergeAll(layerGit, layerStubVcsDriverRegistry, layerPlatform)),
  );
  const layerWorkspacePaths = Layer.succeed(
    WorkspacePaths.WorkspacePaths,
    WorkspacePaths.WorkspacePaths.of({
      normalizeWorkspaceRoot: (root) => Effect.succeed(root.replace(/\/$/, "")),
      resolveRelativePathWithinRoot: ({ workspaceRoot: root, relativePath }) =>
        Effect.succeed({ absolutePath: `${root}/${relativePath}`, relativePath }),
    }),
  );
  const layerProjectMetadata = Layer.mergeAll(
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
        ProviderAdapterRegistry.layerFromAdapters(options.adapters ?? []),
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
                cwd: input.thread.worktreePath ?? options.cwd,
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
      ).pipe(Layer.provide(Layer.merge(layerStubVcsDriverRegistry, TestSourceControlHost.layer()))),
    ),
    Layer.provideMerge(layerSettings),
    Layer.provideMerge(layerConfig),
    Layer.provideMerge(layerDatabase),
    Layer.provideMerge(layerPlatform),
  );

  const baseProjectService = RuntimeLayer.layerProjectService.pipe(
    Layer.provide(ProjectEnrichmentService.layer),
    Layer.provide(layerWorkspacePaths),
    Layer.provide(layerProjectMetadata),
    Layer.provide(layerCoreBase),
  );
  const layerProjectService = options.wrapProjectService
    ? Layer.effect(
        ProjectService.ProjectService,
        Effect.flatMap(ProjectService.ProjectService, options.wrapProjectService),
      ).pipe(Layer.provide(baseProjectService))
    : baseProjectService;

  const layerAuth = EnvironmentAuth.layer.pipe(
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(ServerEnvironment.layerIdentity),
    Layer.provide(layerCoreBase),
  );
  const layerServerEnvironment = Layer.succeed(
    ServerEnvironment.ServerEnvironment,
    ServerEnvironment.ServerEnvironment.of({
      getEnvironmentId: Effect.succeed(EnvironmentId.make("startup-test-environment")),
      getDescriptor: Effect.succeed({
        environmentId: EnvironmentId.make("startup-test-environment"),
        label: "Test environment",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.0-test",
        capabilities: { repositoryIdentity: true },
      }),
    }),
  );

  const layerBackgroundPolicy = BackgroundPolicy.layer.pipe(
    Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
    Layer.provide(layerCoreBase),
  );

  return Layer.mergeAll(
    layerCoreBase,
    layerProjectService,
    Layer.effect(
      ProviderRegistry.ProviderRegistry,
      Effect.map(ProviderRegistry.ProviderRegistry, (registry) => ({
        ...registry,
        getProviders: Effect.succeed(options.providers ?? []),
      })),
    ).pipe(Layer.provide(ProviderRegistry.layerEmpty)),
    ManagedProjectFolders.layer.pipe(
      Layer.provide(Layer.mergeAll(layerProjectService, layerWorkflow, layerGit)),
      Layer.provide(layerCoreBase),
    ),
    layerAuth,
    layerServerEnvironment,
    ServerLifecycleEvents.layer,
    layerGit,
    layerWorkflow,
    Keybindings.layer.pipe(Layer.provide(layerCoreBase)),
    layerBackgroundPolicy,
    Layer.effect(DeviceService.DeviceService, DeviceService.makeWithHosts(new Map())).pipe(
      Layer.provide(layerCoreBase),
    ),
    Layer.succeed(
      DirectEndpoints.DirectEndpoints,
      DirectEndpoints.DirectEndpoints.of({
        subscribeChanges: Effect.succeed(Stream.empty),
        resolve: () => Effect.succeed([]),
        resolveAvailable: () => Effect.succeed([]),
      }),
    ),
    AgentAwarenessRelay.layer.pipe(
      Layer.provide(EnvironmentKeys.layer),
      Layer.provide(layerProjectService),
      Layer.provide(layerServerEnvironment),
      Layer.provide(layerAuth),
      Layer.provide(layerBackgroundPolicy),
      Layer.provide(layerCoreBase),
    ),
    Layer.succeed(
      ThreadLaunch.ThreadLaunchService,
      ThreadLaunch.ThreadLaunchService.of({
        launch:
          options.launchThread ??
          ((input) =>
            Effect.fail(
              new ThreadManagement.ThreadManagementProviderInstanceDisabledError({
                projectId: input.projectId,
                instanceId: input.modelSelection.instanceId,
              }),
            )),
        checkWorktreeBase: () => Effect.void,
        isNonGitProject: () => Effect.succeed(false),
        childWorktreeRepositories: () => Effect.undefined,
        admitChild: () => Effect.undefined,
        resolveClientWorkspaceStrategy: () => Effect.succeed({ type: "root" }),
        retryPreparation: () =>
          Effect.fail(
            new ThreadManagement.ThreadManagementProviderInstanceDisabledError({
              projectId: ProjectId.make("bootstrap-project"),
              instanceId: ProviderInstanceId.make("codex"),
            }),
          ),
        prepareRun: () => Effect.void,
      }),
    ),
    Layer.succeed(
      ServiceLauncherClient.ServiceLauncherClient,
      options.launcherClient ??
        ServiceLauncherClient.ServiceLauncherClient.of({
          managed: false,
          protocol: undefined,
          requestUpdate: () => Effect.succeed("unused"),
          prepareTrial: () => Effect.undefined,
        }),
    ),
    Layer.succeed(
      OrchestrationMilestones.OrchestrationMilestones,
      OrchestrationMilestones.OrchestrationMilestones.of({
        start: options.startMilestones ?? (() => Effect.void),
        handle: () => Effect.void,
      }),
    ),
    layerTestAnalytics,
    ExternalLauncher.layer.pipe(Layer.provide(layerCoreBase)),
    Layer.succeed(
      HttpServer.HttpServer,
      HttpServer.make({
        address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
        serve: () => Effect.void,
      }),
    ),
  );
};

it.effect.each([
  "disabled-codex",
  "disabled-default",
  "launch-failure",
  "project-failure",
  "project-refused",
] as const)("keeps bootstrap launch failures separate from project failures: %s", (scenario) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fs.makeTempDirectoryScoped({
      prefix: "t3code-startup-bootstrap-",
    });
    const instanceId = ProviderInstanceId.make(
      scenario === "disabled-default" ? "custom" : "codex",
    );
    let bootstrappedProjectId: ProjectId | undefined;

    const dependencies = layerStartupDependencies({
      cwd: workspaceRoot,
      config: { autoBootstrapProjectFromCwd: true },
      settings: {
        defaultModelSelection:
          scenario === "disabled-default" ? { instanceId, model: "custom-model" } : null,
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: false,
            config: {},
          },
        },
      },
      wrapProjectService: (base) =>
        Effect.succeed(
          ProjectService.ProjectService.of({
            ...base,
            bootstrap: (input) =>
              scenario === "project-failure"
                ? Effect.die("project bootstrap failed")
                : scenario === "project-refused"
                  ? Effect.fail(
                      new ProjectService.ProjectInvalidError({
                        projectId: input.projectId,
                        detail: "refused folder",
                      }),
                    )
                  : base.bootstrap(input).pipe(
                      Effect.tap(({ project }) =>
                        Effect.sync(() => {
                          bootstrappedProjectId = project.id;
                        }),
                      ),
                    ),
          }),
        ),
      launchThread: (input) => {
        assert.equal(input.modelSelection.instanceId, instanceId);
        return scenario === "launch-failure"
          ? Effect.fail(
              new ThreadLaunch.ThreadLaunchError({
                operation: "create-thread",
                commandId: CommandId.make("bootstrap-command"),
                projectId: input.projectId,
                cause: "test launch failure",
              }),
            )
          : Effect.fail(
              new ThreadManagement.ThreadManagementProviderInstanceDisabledError({
                projectId: input.projectId,
                instanceId,
              }),
            );
      },
    });

    yield* Effect.gen(function* () {
      const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
      const lifecycleEvents = yield* ServerLifecycleEvents.ServerLifecycleEvents;
      yield* startup.markHttpListening;
      const ready = yield* Effect.exit(startup.awaitCommandReady);
      assert.equal(Exit.isSuccess(ready), scenario !== "project-failure");
      const { events } = yield* lifecycleEvents.snapshot;
      const welcome = events.find((event) => event.type === "welcome");
      if (scenario === "project-failure") {
        assert.isUndefined(welcome);
      } else {
        assert.isDefined(welcome);
        if (welcome?.type === "welcome") {
          assert.equal(
            welcome.payload.bootstrapProjectId,
            scenario === "project-refused" ? undefined : bootstrappedProjectId,
          );
          assert.isUndefined(welcome.payload.bootstrapThreadId);
          // The web first-run gate needs this to open the Welcome page on a new install.
          assert.equal(
            welcome.payload.bootstrapProjectCreated,
            scenario === "project-refused" ? undefined : true,
          );
        }
      }
    }).pipe(
      Effect.provide(
        ServerRuntimeStartup.layerWithOptions().pipe(Layer.provideMerge(dependencies)),
      ),
      Effect.provideService(ServerActivation, Effect.never),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("starts the bootstrap thread on a visible model when the default is hidden", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-startup-hidden-default-" });
    const instanceId = ProviderInstanceId.make("codex");
    const launched: Array<ThreadLaunch.ThreadLaunchInput["modelSelection"]> = [];
    const dependencies = layerStartupDependencies({
      cwd,
      config: { autoBootstrapProjectFromCwd: true },
      settings: {
        defaultModelSelection: { instanceId, model: "hidden" },
        providerModelPreferences: { [instanceId]: { hiddenModels: ["hidden"], modelOrder: [] } },
      },
      providers: [
        {
          instanceId,
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          installed: true,
          status: "ready",
          version: null,
          auth: { status: "authenticated" },
          checkedAt: "2026-01-01T00:00:00Z",
          models: ["hidden", "shown"].map((slug) => ({
            slug,
            name: slug,
            isCustom: false,
            capabilities: null,
          })),
          slashCommands: [],
          skills: [],
        },
      ],
      launchThread: (input) => {
        launched.push(input.modelSelection);
        return Effect.fail(
          new ThreadManagement.ThreadManagementProviderInstanceDisabledError({
            projectId: input.projectId,
            instanceId,
          }),
        );
      },
    });
    yield* Effect.gen(function* () {
      const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
      yield* startup.markHttpListening;
      yield* startup.awaitCommandReady;
    }).pipe(
      Effect.provide(
        ServerRuntimeStartup.layerWithOptions().pipe(Layer.provideMerge(dependencies)),
      ),
      Effect.provideService(ServerActivation, Effect.never),
    );
    assert.deepEqual(launched, [{ instanceId, model: "shown" }]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("parks automatic pull until activation without delaying command readiness", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-auto-pull-project-" });
    const activation = yield* Deferred.make<void>();
    const prepared = yield* Deferred.make<void>();
    const commitTrial = yield* Deferred.make<void>();
    const statusCalled = yield* Deferred.make<{
      readonly root: string;
      readonly activatedWhenCalled: boolean;
    }>();
    const statusInterrupted = yield* Deferred.make<void>();
    const projectId = ProjectId.make("auto-pull-project");

    const dependencies = layerStartupDependencies({
      cwd,
      config: { mode: "desktop" },
      settings: { defaultAutoPull: true },
      git: {
        statusDetailsRemote: (root) =>
          Effect.gen(function* () {
            const activatedWhenCalled = yield* Deferred.isDone(activation);
            yield* Deferred.succeed(statusCalled, { root, activatedWhenCalled });
            return yield* Effect.never;
          }).pipe(Effect.onInterrupt(() => Deferred.succeed(statusInterrupted, undefined))),
      },
      wrapProjectService: (base) =>
        base
          .create({
            commandId: CommandId.make("seed-auto-pull-project"),
            projectId,
            title: "Auto pull project",
            workspaceRoot: cwd,
          })
          .pipe(Effect.orDie, Effect.as(base)),
      launcherClient: ServiceLauncherClient.ServiceLauncherClient.of({
        managed: true,
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        requestUpdate: () => Effect.succeed("unused"),
        prepareTrial: () =>
          Deferred.succeed(prepared, undefined).pipe(
            Effect.andThen(Deferred.await(commitTrial)),
            Effect.as(undefined),
          ),
      }),
    });

    yield* Effect.gen(function* () {
      const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
      yield* startup.markHttpListening;

      yield* Effect.raceFirst(Deferred.await(prepared), Deferred.await(statusCalled));
      assert.isFalse(yield* Deferred.isDone(activation));
      assert.isFalse(yield* Deferred.isDone(statusCalled));
      assert.isTrue(yield* Deferred.isDone(prepared));

      yield* Deferred.succeed(commitTrial, undefined);
      yield* Deferred.await(activation);
      const call = yield* Deferred.await(statusCalled);
      assert.strictEqual(call.root, cwd);
      assert.isTrue(call.activatedWhenCalled);
      yield* startup.awaitCommandReady;
    }).pipe(
      Effect.provide(
        ServerRuntimeStartup.layerWithOptions({
          activate: Deferred.succeed(activation, undefined).pipe(Effect.asVoid),
        }).pipe(Layer.provide(dependencies)),
      ),
      Effect.provideService(ServerActivation, Deferred.await(activation)),
    );
    assert.isTrue(yield* Deferred.isDone(statusInterrupted));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("reads pending guest requests before commands are accepted", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-startup-milestones-" });
    const readAllowed = yield* Deferred.make<void>();
    const order: Array<string> = [];
    const record = (step: string) => Effect.sync(() => void order.push(step));
    yield* Effect.gen(function* () {
      const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
      const lifecycleEvents = yield* ServerLifecycleEvents.ServerLifecycleEvents;
      // The welcome event is the last phase before activation.
      const welcomed = yield* lifecycleEvents.stream.pipe(
        Stream.filter((event) => event.type === "welcome"),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* startup.markHttpListening;
      yield* Fiber.join(welcomed);
      // Lets a startup that does not wait for the read run on to activation.
      yield* Effect.yieldNow.pipe(Effect.repeat({ times: 100 }));
      yield* Deferred.succeed(readAllowed, undefined);
      yield* startup.awaitCommandReady;
    }).pipe(
      Effect.provide(
        ServerRuntimeStartup.layerWithOptions({ activate: record("activated") }).pipe(
          Layer.provideMerge(
            layerStartupDependencies({
              cwd,
              startMilestones: () =>
                Deferred.await(readAllowed).pipe(Effect.andThen(record("guest requests read"))),
            }),
          ),
        ),
      ),
      Effect.provideService(ServerActivation, Effect.never),
    );
    assert.deepEqual(order, ["guest requests read", "activated"]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("queues commands until startup signals readiness", () =>
  Effect.gen(function* () {
    const gate = yield* ServerRuntimeStartup.makeCommandGate;
    const count = yield* Ref.make(0);
    const queued = yield* gate
      .enqueueCommand(Ref.updateAndGet(count, (value) => value + 1))
      .pipe(Effect.forkScoped);

    yield* Effect.yieldNow;
    assert.equal(yield* Ref.get(count), 0);
    yield* gate.signalCommandReady;
    assert.equal(yield* Fiber.join(queued), 1);
  }),
);

it.effect("automatic pull backs off failing checkouts and paces slow ones", () =>
  Effect.gen(function* () {
    const attempts: string[] = [];
    let slowFails = true;
    let bigScan = Duration.seconds(20);
    const git = layerGitVcsDriver({
      statusDetailsRemote: (cwd: string) =>
        Effect.suspend(() => {
          attempts.push(cwd);
          if (cwd === "/big") {
            return TestClock.adjust(bigScan).pipe(
              Effect.as(
                remoteStatusDetails({
                  isDefaultBranch: false,
                  branch: "feature",
                  upstreamRef: "origin/feature",
                }),
              ),
            );
          }
          return cwd === "/slow" && slowFails
            ? Effect.fail(
                new GitCommandError({
                  operation: "statusDetailsRemote",
                  command: "git status",
                  cwd,
                  detail: "Git command timed out.",
                }),
              )
            : Effect.succeed(remoteStatusDetails());
        }),
    });
    const workflow = GitWorkflowService.layerGitOnly.pipe(
      Layer.provide([
        git,
        layerStubVcsDriverRegistry,
        FileSystem.layerNoop({ realPath: Effect.succeed }),
      ]),
    );
    const projects = ["/slow", "/fast"].map((workspaceRoot) => ({
      id: ProjectId.make(workspaceRoot),
      workspaceRoot,
    }));
    const pacing: ServerRuntimeStartup.AutoPullPacing = {
      interval: Duration.seconds(30),
      roots: new Map(),
    };
    const pass = ServerRuntimeStartup.autoPullProjects(
      projects,
      { ...DEFAULT_SERVER_SETTINGS, defaultAutoPull: true },
      pacing,
    ).pipe(Effect.provide([git, workflow]));
    const passAfter = (seconds: number) =>
      Effect.gen(function* () {
        attempts.length = 0;
        yield* TestClock.adjust(Duration.seconds(seconds));
        yield* pass;
        return [...attempts].sort();
      });

    yield* pass;
    // Failures wait 30 s, 60 s, 120 s, ... before the next try; healthy roots keep every pass.
    assert.deepStrictEqual(yield* passAfter(30), ["/fast", "/slow"]);
    assert.deepStrictEqual(yield* passAfter(30), ["/fast"]);
    assert.deepStrictEqual(yield* passAfter(30), ["/fast", "/slow"]);
    assert.deepStrictEqual(yield* passAfter(60), ["/fast"]);
    slowFails = false;
    assert.deepStrictEqual(yield* passAfter(60), ["/fast", "/slow"]);
    assert.strictEqual(pacing.roots.get("/slow")?.consecutiveFailures, 0);
    assert.deepStrictEqual(yield* passAfter(30), ["/fast", "/slow"]);

    // A scan that succeeds but takes 20 s waits 4x its duration (80 s) before the next one.
    const projectsBig = [{ id: ProjectId.make("/big"), workspaceRoot: "/big" }];
    const bigPass = ServerRuntimeStartup.autoPullProjects(
      projectsBig,
      { ...DEFAULT_SERVER_SETTINGS, defaultAutoPull: true },
      pacing,
    ).pipe(Effect.provide([git, workflow]));
    const bigPassAfter = (seconds: number) =>
      Effect.gen(function* () {
        attempts.length = 0;
        yield* TestClock.adjust(Duration.seconds(seconds));
        yield* bigPass;
        return attempts.length;
      });
    yield* bigPass;
    bigScan = Duration.zero;
    assert.strictEqual(yield* bigPassAfter(30), 0);
    assert.strictEqual(yield* bigPassAfter(30), 0);
    assert.strictEqual(yield* bigPassAfter(30), 1);
    // Once the scan is fast again, it runs on every pass.
    assert.strictEqual(yield* bigPassAfter(30), 1);
  }),
);

it.effect("automatic pull backs off a project folder that is gone or not a repository", () =>
  Effect.gen(function* () {
    const attempts: string[] = [];
    // What the Git driver returns when the project folder was deleted: a success, not a failure.
    const git = layerGitVcsDriver({
      statusDetailsRemote: (cwd: string) =>
        Effect.sync(() => {
          attempts.push(cwd);
          return remoteStatusDetails({
            isRepo: false,
            hasPrimaryRemote: false,
            defaultBranch: null,
            isDefaultBranch: false,
            branch: null,
            upstreamRef: null,
            hasUpstream: false,
          });
        }),
    });
    const workflow = GitWorkflowService.layerGitOnly.pipe(
      Layer.provide([
        git,
        layerStubVcsDriverRegistry,
        FileSystem.layerNoop({ realPath: Effect.succeed }),
      ]),
    );
    const pacing: ServerRuntimeStartup.AutoPullPacing = {
      interval: Duration.seconds(30),
      roots: new Map(),
    };
    const pass = ServerRuntimeStartup.autoPullProjects(
      [{ id: ProjectId.make("/gone"), workspaceRoot: "/gone" }],
      { ...DEFAULT_SERVER_SETTINGS, defaultAutoPull: true },
      pacing,
    ).pipe(Effect.provide([git, workflow]));

    yield* pass;
    for (let i = 0; i < 5; i++) {
      yield* TestClock.adjust(Duration.seconds(30));
      yield* pass;
    }
    // Six passes over three minutes: a missing folder must not spawn Git on every one of them.
    assert.isBelow(attempts.length, 6);
  }),
);

it.effect("automatic pull only updates enabled, behind, clean default-branch checkouts", () =>
  Effect.gen(function* () {
    const pulled: string[] = [];
    const workingTreeReads: string[] = [];
    const remoteFacts = (cwd: string) =>
      remoteStatusDetails({
        branch: cwd === "/feature" ? "feature" : "main",
        isDefaultBranch: cwd !== "/feature",
        aheadCount: cwd === "/ahead" ? 1 : 0,
        behindCount: cwd === "/current" ? 0 : 1,
      });
    const git = layerGitVcsDriver({
      statusDetailsRemote: (cwd: string) =>
        Effect.gen(function* () {
          // Ahead/behind must come from the fetch this pass waits for, not old references.
          assert.isTrue(yield* GitVcsDriver.AwaitStatusFetch);
          return remoteFacts(cwd);
        }),
      // The working-tree scan is the expensive part, so only a behind checkout may pay for it.
      statusDetailsLocal: (cwd: string) =>
        Effect.sync(() => {
          workingTreeReads.push(cwd);
          const remote = remoteFacts(cwd);
          return localStatusDetails({
            branch: cwd === "/switched" ? "feature" : remote.branch,
            isDefaultBranch: cwd === "/switched" ? false : remote.isDefaultBranch,
            aheadCount: remote.aheadCount,
            behindCount: remote.behindCount,
            hasWorkingTreeChanges: cwd === "/dirty",
          });
        }),
      pullCurrentBranch: (cwd) =>
        Effect.sync(() => {
          pulled.push(cwd);
          return { status: "pulled" as const, refName: "main", upstreamRef: "origin/main" };
        }),
    });
    const workflow = GitWorkflowService.layerGitOnly.pipe(
      Layer.provide([
        git,
        layerStubVcsDriverRegistry,
        FileSystem.layerNoop({ realPath: Effect.succeed }),
      ]),
    );
    const project = (workspaceRoot: string) => ({
      id: ProjectId.make(workspaceRoot),
      workspaceRoot,
    });
    const overrides = (entries: Record<string, boolean>) => ({
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: Object.fromEntries(
        Object.entries(entries).map(([root, defaultAutoPull]) => [
          ProjectId.make(root),
          { defaultAutoPull },
        ]),
      ),
    });

    yield* ServerRuntimeStartup.autoPullProjects(
      [
        project("/clean"),
        project("/current"),
        project("/dirty"),
        project("/ahead"),
        project("/feature"),
        project("/switched"),
        project("/disabled"),
      ],
      overrides({
        "/clean": true,
        "/current": true,
        "/dirty": true,
        "/ahead": true,
        "/feature": true,
        "/switched": true,
        "/disabled": false,
      }),
    ).pipe(Effect.provide([git, workflow]));

    assert.deepStrictEqual(pulled, ["/clean"]);
    // Roots are checked concurrently, so the read order is not fixed.
    assert.deepStrictEqual(workingTreeReads.toSorted(), ["/clean", "/dirty", "/switched"]);

    pulled.length = 0;
    yield* ServerRuntimeStartup.autoPullProjects(
      [project("/inherited"), project("/opted-out"), project("/dirty")],
      { ...overrides({ "/opted-out": false }), defaultAutoPull: true },
    ).pipe(Effect.provide([git, workflow]));
    assert.deepStrictEqual(pulled, ["/inherited"]);
  }),
);

it.effect("resumes unheld queued runs after startup recovery before accepting commands", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-startup-resume-queued-" });
    const dbPath = path.join(cwd, "state.sqlite");
    const db = Sqlite.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer), Layer.orDie);
    const projectId = ProjectId.make("project:startup-cooldown");
    const threadId = ThreadId.make("thread:startup-cooldown");
    const claudeInstanceId = ProviderInstanceId.make("claude");
    const claudeModel = { instanceId: claudeInstanceId, model: "claude-sonnet-4-6" };
    const providerThreadId = ProviderThreadId.make("pt:startup-cooldown");
    const failedRunId = RunId.make("run:startup-cooldown:1");
    const queuedRunId = RunId.make("run:startup-cooldown:2");
    const failedAttemptId = RunAttemptId.make("attempt:startup-cooldown:1");
    const queuedAttemptId = RunAttemptId.make("attempt:startup-cooldown:2");
    const failedNodeId = NodeId.make("node:startup-cooldown:1");
    const queuedNodeId = NodeId.make("node:startup-cooldown:2");
    const failedMessageId = MessageId.make("message:startup-cooldown:1");
    const queuedMessageId = MessageId.make("message:startup-cooldown:2");
    const settings = {
      continueThreadsAfterServerUpdate: true,
      providerInstances: {
        [claudeInstanceId]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          config: {},
        },
      },
    };

    // Scope 1: persist a thread whose latest run failed with a 503 pool cooldown and has an
    // unheld durable monitor wake queued, then close this scope so no in-memory timer survives.
    yield* Effect.scoped(
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const t0 = yield* DateTime.now;
        const t1 = DateTime.add(t0, { seconds: 1 });
        yield* projections.apply({
          id: EventId.make("ev:startup-cooldown:1"),
          type: "thread.created",
          threadId,
          providerInstanceId: claudeInstanceId,
          occurredAt: t0,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId,
            title: "Startup cooldown",
            providerInstanceId: claudeInstanceId,
            modelSelection: claudeModel,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: providerThreadId,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: t0,
            updatedAt: t0,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        });
        yield* projections.apply({
          id: EventId.make("ev:startup-cooldown:2"),
          type: "provider-thread.updated",
          threadId,
          providerInstanceId: claudeInstanceId,
          occurredAt: t0,
          payload: {
            id: providerThreadId,
            driver: ProviderDriverKind.make("claudeAgent"),
            providerInstanceId: claudeInstanceId,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: t0,
            updatedAt: t0,
          },
        });
        yield* projections.apply({
          id: EventId.make("ev:startup-cooldown:3"),
          type: "run.created",
          threadId,
          runId: failedRunId,
          nodeId: failedNodeId,
          providerInstanceId: claudeInstanceId,
          occurredAt: t0,
          payload: {
            id: failedRunId,
            threadId,
            ordinal: 1,
            providerInstanceId: claudeInstanceId,
            modelSelection: claudeModel,
            providerThreadId,
            userMessageId: failedMessageId,
            rootNodeId: failedNodeId,
            activeAttemptId: failedAttemptId,
            status: "failed",
            queuePosition: null,
            requestedAt: t0,
            startedAt: t0,
            completedAt: t0,
            checkpointId: null,
            contextHandoffId: null,
          },
        });
        yield* projections.apply({
          id: EventId.make("ev:startup-cooldown:4"),
          type: "turn-item.updated",
          threadId,
          runId: failedRunId,
          nodeId: failedNodeId,
          providerInstanceId: claudeInstanceId,
          occurredAt: t0,
          payload: {
            id: TurnItemId.make("item:startup-cooldown:error"),
            threadId,
            runId: failedRunId,
            nodeId: failedNodeId,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            type: "error",
            status: "failed",
            title: "Provider error",
            failure: {
              message: "API Error: 503 All credentials for model claude-opus-4.6 are cooling down",
              class: "provider_error",
              code: "api_error_503",
              retryable: true,
            },
            startedAt: t0,
            completedAt: t0,
            updatedAt: t0,
          },
        });
        yield* projections.apply({
          id: EventId.make("ev:startup-cooldown:5"),
          type: "run.created",
          threadId,
          runId: queuedRunId,
          nodeId: queuedNodeId,
          providerInstanceId: claudeInstanceId,
          occurredAt: t1,
          payload: {
            id: queuedRunId,
            threadId,
            ordinal: 2,
            providerInstanceId: claudeInstanceId,
            modelSelection: claudeModel,
            providerThreadId,
            userMessageId: queuedMessageId,
            rootNodeId: queuedNodeId,
            activeAttemptId: queuedAttemptId,
            status: "queued",
            queuePosition: 1,
            requestedAt: t1,
            startedAt: null,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        });
        yield* projections.apply({
          id: EventId.make("ev:startup-cooldown:6"),
          type: "run-attempt.created",
          threadId,
          runId: queuedRunId,
          nodeId: queuedNodeId,
          providerInstanceId: claudeInstanceId,
          occurredAt: t1,
          payload: {
            id: queuedAttemptId,
            runId: queuedRunId,
            attemptOrdinal: 1,
            rootNodeId: queuedNodeId,
            providerInstanceId: claudeInstanceId,
            providerThreadId,
            providerTurnId: null,
            reason: "initial",
            status: "pending",
            startedAt: null,
            completedAt: null,
          },
        });
        yield* projections.apply({
          id: EventId.make("ev:startup-cooldown:7"),
          type: "node.updated",
          threadId,
          runId: queuedRunId,
          nodeId: queuedNodeId,
          providerInstanceId: claudeInstanceId,
          occurredAt: t1,
          payload: {
            id: queuedNodeId,
            threadId,
            runId: queuedRunId,
            parentNodeId: null,
            rootNodeId: queuedNodeId,
            kind: "root_turn",
            status: "pending",
            countsForRun: true,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: null,
            completedAt: null,
          },
        });
        yield* projections.apply({
          id: EventId.make("ev:startup-cooldown:8"),
          type: "message.updated",
          threadId,
          runId: queuedRunId,
          nodeId: queuedNodeId,
          providerInstanceId: claudeInstanceId,
          occurredAt: t1,
          payload: {
            id: queuedMessageId,
            threadId,
            runId: queuedRunId,
            nodeId: queuedNodeId,
            role: "user",
            text: "Checks failed",
            attachments: [],
            streaming: false,
            createdAt: t1,
            updatedAt: t1,
            createdBy: "agent",
            creationSource: "server",
            notification: {
              source: { kind: "monitor" },
              outcome: "updated",
              summary: "Checks failed",
            },
          },
        });
      }).pipe(Effect.provide(layerStartupDependencies({ cwd, sqlite: db, settings }))),
    );

    // Five seconds pass while the server is down; ten seconds of the 15 s cooldown remain.
    yield* TestClock.adjust("5 seconds");

    // Scope 2: boot a fresh ServerRuntimeStartup + OrchestratorV2 against the same SQLite DB.
    const phases: Array<string> = [];
    const stubClaudeAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
      instanceId: claudeInstanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: () => Effect.never,
    };
    const baseDependencies = layerStartupDependencies({
      cwd,
      sqlite: db,
      settings,
      adapters: [stubClaudeAdapter],
    });
    const dependencies = Layer.merge(
      Layer.effect(
        ProviderRuntimeRecovery.ProviderRuntimeRecoveryService,
        Effect.map(ProviderRuntimeRecovery.ProviderRuntimeRecoveryService, (base) =>
          ProviderRuntimeRecovery.ProviderRuntimeRecoveryService.of({
            ...base,
            recover: base.recover.pipe(Effect.tap(() => Effect.sync(() => phases.push("recover")))),
          }),
        ),
      ),
      Layer.effect(
        Orchestrator.OrchestratorV2,
        Effect.map(Orchestrator.OrchestratorV2, (base) =>
          Orchestrator.OrchestratorV2.of({
            ...base,
            recoverDelegatedTasks: base.recoverDelegatedTasks.pipe(
              Effect.tap(() => Effect.sync(() => phases.push("recoverDelegatedTasks"))),
            ),
            resumeQueuedRuns: base.resumeQueuedRuns.pipe(
              Effect.tap(() => Effect.sync(() => phases.push("resumeQueuedRuns"))),
            ),
          }),
        ),
      ),
    ).pipe(Layer.provideMerge(baseDependencies));

    yield* Effect.scoped(
      Effect.gen(function* () {
        const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const wakeStarted = yield* orchestrator.streamDomainEventsFrom(0).pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.runId === queuedRunId &&
              event.payload.status === "starting",
          ),
          Stream.runHead,
          Effect.forkScoped,
        );
        yield* startup.markHttpListening;
        yield* startup.awaitCommandReady;
        assert.deepStrictEqual(phases, ["recover", "recoverDelegatedTasks", "resumeQueuedRuns"]);

        const afterStartup = yield* projections.getThreadProjection(threadId);
        const wakeAtStartup = afterStartup.runs.find((run) => run.id === queuedRunId);
        assert.equal(wakeAtStartup?.status, "queued");
        assert.notEqual(wakeAtStartup?.queueHeld, true);

        // Nine seconds later (14 s total), the fresh orchestrator's timer has not fired yet.
        yield* TestClock.adjust("9 seconds");
        const beforeDue = yield* projections.getThreadProjection(threadId);
        assert.equal(beforeDue.runs.find((run) => run.id === queuedRunId)?.status, "queued");

        // At 15 s total, the fresh orchestrator starts the queued wake.
        yield* TestClock.adjust("1 second");
        const started = yield* Fiber.join(wakeStarted);
        assert.isTrue(Option.isSome(started));
      }).pipe(
        Effect.provide(
          ServerRuntimeStartup.layerWithOptions().pipe(Layer.provideMerge(dependencies)),
        ),
        Effect.provideService(ServerActivation, Effect.never),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
