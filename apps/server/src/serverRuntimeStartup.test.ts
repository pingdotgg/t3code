import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  GitCommandError,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  TrimmedNonEmptyString,
  VcsProcessSpawnError,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { HttpServer } from "effect/http";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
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
}) => {
  const layerDatabase = Sqlite.layerMemory;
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

  return Layer.mergeAll(
    layerCoreBase,
    layerProjectService,
    layerAuth,
    layerServerEnvironment,
    ServerLifecycleEvents.layer,
    layerGit,
    layerWorkflow,
    Keybindings.layer.pipe(Layer.provide(layerCoreBase)),
    BackgroundPolicy.layer.pipe(
      Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
      Layer.provide(layerCoreBase),
    ),
    Layer.effect(DeviceService.DeviceService, DeviceService.makeWithHosts(new Map())).pipe(
      Layer.provide(layerCoreBase),
    ),
    Layer.succeed(
      DirectEndpoints.DirectEndpoints,
      DirectEndpoints.DirectEndpoints.of({
        resolve: () => Effect.succeed([]),
        resolveAvailable: () => Effect.succeed([]),
      }),
    ),
    AgentAwarenessRelay.layer.pipe(
      Layer.provide(EnvironmentKeys.layer),
      Layer.provide(layerProjectService),
      Layer.provide(layerServerEnvironment),
      Layer.provide(layerAuth),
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
    AnalyticsService.layer.pipe(
      Layer.provide(
        ManagedPolicy.layerTest({
          schemaVersion: 1,
          organization: "Test",
          limits: { telemetry: false },
        }),
      ),
      Layer.provide(layerCoreBase),
    ),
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
    ).pipe(
      Effect.provide([
        git,
        workflow,
        FileSystem.layerNoop({ realPath: Effect.succeed }),
        Path.layer,
      ]),
    );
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
    ).pipe(
      Effect.provide([
        git,
        workflow,
        FileSystem.layerNoop({ realPath: Effect.succeed }),
        Path.layer,
      ]),
    );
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
    ).pipe(
      Effect.provide([
        git,
        workflow,
        FileSystem.layerNoop({ realPath: Effect.succeed }),
        Path.layer,
      ]),
    );

    assert.deepStrictEqual(pulled, ["/clean"]);
    assert.deepStrictEqual(workingTreeReads, ["/clean", "/dirty", "/switched"]);

    pulled.length = 0;
    yield* ServerRuntimeStartup.autoPullProjects(
      [project("/inherited"), project("/opted-out"), project("/dirty")],
      { ...overrides({ "/opted-out": false }), defaultAutoPull: true },
    ).pipe(
      Effect.provide([
        git,
        workflow,
        FileSystem.layerNoop({ realPath: Effect.succeed }),
        Path.layer,
      ]),
    );
    assert.deepStrictEqual(pulled, ["/inherited"]);
  }),
);

it.effect(
  "automatic pull updates tracked repositories of a plain project folder while preserving guards",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

        const runGit = (cwd: string, args: ReadonlyArray<string>) =>
          spawner
            .string(
              ChildProcess.make("git", [...args], {
                cwd,
                env: {
                  ...process.env,
                  GIT_AUTHOR_NAME: "T3 Test",
                  GIT_AUTHOR_EMAIL: "test@example.com",
                  GIT_COMMITTER_NAME: "T3 Test",
                  GIT_COMMITTER_EMAIL: "test@example.com",
                },
              }),
            )
            .pipe(Effect.map((out) => out.trim()));

        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-autopull-tracked-" });
        const workspaceRoot = path.join(root, "plain-project");
        yield* fs.makeDirectory(workspaceRoot, { recursive: true });

        const makeCloneBehindRemote = (name: string, parentDir: string) =>
          Effect.gen(function* () {
            const remoteDir = path.join(root, `${name}-remote.git`);
            const seedDir = path.join(root, `${name}-seed`);
            const cloneDir = path.join(parentDir, name);
            yield* fs.makeDirectory(remoteDir, { recursive: true });
            yield* fs.makeDirectory(seedDir, { recursive: true });
            yield* runGit(remoteDir, ["init", "--bare", "--initial-branch=main"]);
            yield* runGit(seedDir, ["init", "--initial-branch=main"]);
            yield* fs.writeFileString(path.join(seedDir, "README.md"), "v1\n");
            yield* runGit(seedDir, ["add", "README.md"]);
            yield* runGit(seedDir, ["commit", "-m", "init"]);
            yield* runGit(seedDir, ["remote", "add", "origin", remoteDir]);
            yield* runGit(seedDir, ["push", "-u", "origin", "main"]);
            yield* runGit(parentDir, ["clone", remoteDir, name]);
            const pushCommit = (content: string, message: string) =>
              Effect.gen(function* () {
                yield* fs.writeFileString(path.join(seedDir, "README.md"), content);
                yield* runGit(seedDir, ["add", "README.md"]);
                yield* runGit(seedDir, ["commit", "-m", message]);
                yield* runGit(seedDir, ["push", "origin", "main"]);
                return yield* runGit(seedDir, ["rev-parse", "HEAD"]);
              });
            const initialHead = yield* runGit(cloneDir, ["rev-parse", "HEAD"]);
            const remoteHead = yield* pushCommit("v2\n", "remote update");
            return { cwd: cloneDir, initialHead, remoteHead, pushCommit };
          });

        const discoveredRepo = yield* makeCloneBehindRemote("repo-discovered", workspaceRoot);
        const manualRepo = yield* makeCloneBehindRemote("repo-manual", root);
        const dirtyRepo = yield* makeCloneBehindRemote("repo-dirty", workspaceRoot);
        yield* fs.writeFileString(path.join(dirtyRepo.cwd, "README.md"), "dirty local edit\n");

        const containerRepo = yield* makeCloneBehindRemote("repo-container", root);
        const plainInsideContainer = path.join(containerRepo.cwd, "docs");
        yield* fs.makeDirectory(path.join(plainInsideContainer, ".git"), { recursive: true });

        const optedOutRepo = yield* makeCloneBehindRemote("repo-opted-out", root);
        const optedOutViaAlias = yield* makeCloneBehindRemote("repo-opted-out-alias", root);
        const aliasLink = path.join(root, "link-to-opted-out");
        yield* fs.symlink(optedOutViaAlias.cwd, aliasLink);
        const optedOutAliasRootRepo = yield* makeCloneBehindRemote(
          "repo-opted-out-alias-root",
          root,
        );
        const optedOutAliasRootLink = path.join(root, "link-as-opted-out-project");
        yield* fs.symlink(optedOutAliasRootRepo.cwd, optedOutAliasRootLink);

        const ignoredRepo = yield* makeCloneBehindRemote("repo-ignored", workspaceRoot);
        yield* fs.writeFileString(
          path.join(workspaceRoot, "t3.json"),
          JSON.stringify({ ignoreRepositories: ["repo-ignored"] }),
        );

        const realGitLayer = GitVcsDriver.layer.pipe(
          Layer.provide(VcsProcess.layer),
          Layer.provide(
            ServerConfig.layerTest(root, { prefix: "t3code-autopull-real-git-" }).pipe(
              Layer.provideMerge(NodeServices.layer),
              Layer.provideMerge(NodeCrypto.layer),
            ),
          ),
        );
        const realWorkflowLayer = GitWorkflowService.layerGitOnly.pipe(
          Layer.provide(realGitLayer),
          Layer.provide(
            VcsDriverRegistry.layer.pipe(
              Layer.provide(VcsProcess.layer),
              Layer.provide(NodeServices.layer),
              Layer.provide(NodeCrypto.layer),
            ),
          ),
          Layer.provide(NodeServices.layer),
        );

        const projectList = [
          {
            id: ProjectId.make("multi-repo"),
            workspaceRoot,
            autoPull: true,
            trackedFolders: [
              { path: discoveredRepo.cwd, name: "repo-discovered", discovered: true },
              { path: ignoredRepo.cwd, name: "repo-ignored", discovered: true },
              { path: manualRepo.cwd, name: "repo-manual" },
              { path: plainInsideContainer, name: "docs" },
              { path: optedOutRepo.cwd, name: "repo-opted-out" },
              { path: aliasLink, name: "link-to-opted-out" },
              { path: optedOutAliasRootRepo.cwd, name: "repo-opted-out-alias-root" },
            ],
          },
          {
            id: ProjectId.make("opted-out"),
            workspaceRoot: optedOutRepo.cwd,
            autoPull: false,
          },
          {
            id: ProjectId.make("opted-out-alias"),
            workspaceRoot: optedOutViaAlias.cwd,
            autoPull: false,
          },
          {
            id: ProjectId.make("opted-out-alias-root"),
            workspaceRoot: optedOutAliasRootLink,
            autoPull: false,
          },
        ];
        const pullSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          defaultAutoPull: true,
          projectSettingsOverrides: {
            [ProjectId.make("opted-out")]: { defaultAutoPull: false },
            [ProjectId.make("opted-out-alias")]: { defaultAutoPull: false },
            [ProjectId.make("opted-out-alias-root")]: { defaultAutoPull: false },
          },
        };
        const pacing: ServerRuntimeStartup.AutoPullPacing = {
          interval: Duration.seconds(30),
          roots: new Map(),
        };

        // First pass (startup)
        yield* ServerRuntimeStartup.autoPullProjects(projectList, pullSettings, pacing).pipe(
          Effect.provide([realGitLayer, realWorkflowLayer]),
        );

        assert.equal(
          yield* runGit(discoveredRepo.cwd, ["rev-parse", "HEAD"]),
          discoveredRepo.remoteHead,
        );
        assert.equal(yield* runGit(manualRepo.cwd, ["rev-parse", "HEAD"]), manualRepo.remoteHead);
        assert.equal(yield* runGit(dirtyRepo.cwd, ["rev-parse", "HEAD"]), dirtyRepo.initialHead);
        assert.equal(
          yield* runGit(containerRepo.cwd, ["rev-parse", "HEAD"]),
          containerRepo.initialHead,
        );
        assert.equal(
          yield* runGit(optedOutRepo.cwd, ["rev-parse", "HEAD"]),
          optedOutRepo.initialHead,
        );
        assert.equal(
          yield* runGit(optedOutViaAlias.cwd, ["rev-parse", "HEAD"]),
          optedOutViaAlias.initialHead,
        );
        assert.equal(
          yield* runGit(optedOutAliasRootRepo.cwd, ["rev-parse", "HEAD"]),
          optedOutAliasRootRepo.initialHead,
        );
        assert.equal(
          yield* runGit(ignoredRepo.cwd, ["rev-parse", "HEAD"]),
          ignoredRepo.initialHead,
        );

        // Second pass (periodic interval) pulls newly pushed commits on clean default branch.
        const secondRemoteHead = yield* discoveredRepo.pushCommit("v3\n", "periodic update");
        yield* TestClock.adjust(Duration.seconds(30));
        yield* ServerRuntimeStartup.autoPullProjects(projectList, pullSettings, pacing).pipe(
          Effect.provide([realGitLayer, realWorkflowLayer]),
        );
        assert.equal(yield* runGit(discoveredRepo.cwd, ["rev-parse", "HEAD"]), secondRemoteHead);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
