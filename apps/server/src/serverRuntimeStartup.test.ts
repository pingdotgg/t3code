import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderInstanceId,
  ProviderDriverKind,
  CommandId,
  EnvironmentId,
  type ServerLifecycleStreamEvent,
} from "@t3tools/contracts";
import { DEFAULT_SIGNAL_EXPORT } from "@t3tools/shared/observability";
import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";
import { HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Ref from "effect/Ref";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Duration from "effect/Duration";
import * as TestClock from "effect/testing/TestClock";

import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as GitManager from "./git/GitManager.ts";
import * as VcsDriverRegistry from "./vcs/VcsDriverRegistry.ts";

import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as ServerConfig from "./config.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as ServiceLauncherClient from "./cloud/serviceLauncherClient.ts";
import * as DirectEndpoints from "./environment/DirectEndpoints.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as Keybindings from "./keybindings.ts";
import * as EffectWorker from "./orchestration-v2/EffectWorker.ts";
import * as LegacyV1ThreadImporter from "./orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ProviderRuntimeRecovery from "./orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as ThreadLaunch from "./orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as ProjectService from "./project/ProjectService.ts";
import * as AgentAwarenessRelay from "./relay/AgentAwarenessRelay.ts";
import { ParkedWork, ServerActivation, forkParked } from "./serverActivation.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as AnalyticsService from "./telemetry/AnalyticsService.ts";

it.effect.each([
  "disabled-codex",
  "disabled-default",
  "launch-failure",
  "project-failure",
  "project-refused",
] as const)("keeps bootstrap launch failures separate from project failures: %s", (scenario) =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("bootstrap-project");
    const instanceId = ProviderInstanceId.make(
      scenario === "disabled-default" ? "custom" : "codex",
    );
    const events: ServerLifecycleStreamEvent[] = [];
    const recovery = {
      terminalizedRuns: 0,
      stoppedSessions: 0,
      closedRequests: 0,
      retiredEffects: 0,
      requeuedEffects: 0,
    };
    const imports = { importedThreadCount: 0, importedMessageCount: 0 };
    const dependencies = Layer.mergeAll(
      NodeCrypto.layer,
      Path.layer,
      Layer.mock(ServerConfig.ServerConfig)({
        ...(yield* ServerConfig.deriveServerPaths("/bootstrap-project", undefined).pipe(
          Effect.provide(Path.layer),
        )),
        baseDir: "/bootstrap-project",
        logLevel: "Error",
        traceMinLevel: "Info",
        traceTimingEnabled: false,
        traceBatchWindowMs: 200,
        traceMaxBytes: 1024,
        traceMaxFiles: 1,
        otlpTracesUrl: undefined,
        otlpMetricsUrl: undefined,
        otlpLogsUrl: undefined,
        otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
        otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
        otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
        otelEnvironment: OtelEnvironment.none,
        staticDir: undefined,
        devAllowedOrigins: [],
        desktopBootstrapToken: undefined,
        logWebSocketEvents: false,
        tailscaleServeEnabled: false,
        localAgentRuns: true,
        tailscaleServePort: 443,
        mode: "web",
        cwd: "/bootstrap-project",
        host: "localhost",
        port: 3773,
        devUrl: undefined,
        noBrowser: true,
        startupPresentation: "browser",
        autoBootstrapProjectFromCwd: true,
      }),
      Layer.mock(Keybindings.Keybindings)({ start: Effect.void }),
      Layer.mock(DirectEndpoints.DirectEndpoints)({}),
      Layer.mock(LegacyV1ThreadImporter.LegacyV1ThreadImporter)({
        pendingThreadCount: Effect.succeed(0),
        reconcileShells: Effect.succeed(imports),
        importPendingTranscripts: Effect.succeed(imports),
      }),
      Layer.mock(ProviderRuntimeRecovery.ProviderRuntimeRecoveryService)({
        recover: Effect.succeed(recovery),
        prepareForShutdown: Effect.void,
        reconcile: () => Effect.succeed(recovery),
      }),
      Layer.mock(Orchestrator.OrchestratorV2)({ recoverDelegatedTasks: Effect.void }),
      Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({ shutdown: Effect.void }),
      Layer.mock(AgentAwarenessRelay.AgentAwarenessRelay)({ start: () => Effect.void }),
      Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({ runOnce: () => Effect.never }),
      Layer.mock(ServerLifecycleEvents.ServerLifecycleEvents)({
        publish: (event) =>
          Effect.sync(() => {
            const published = { ...event, sequence: events.length + 1 };
            events.push(published);
            return published;
          }),
      }),
      Layer.mock(BackgroundPolicy.BackgroundPolicy)({}),
      Layer.mock(ServerSettings.ServerSettingsService)({
        start: Effect.void,
        getSettings: Effect.succeed({
          ...DEFAULT_SERVER_SETTINGS,
          defaultModelSelection:
            scenario === "disabled-default" ? { instanceId, model: "custom-model" } : null,
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: false,
              config: {},
            },
          },
        }),
      }),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getDescriptor: Effect.succeed({
          environmentId: EnvironmentId.make("bootstrap-environment"),
          label: "Test environment",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0-test",
          capabilities: { repositoryIdentity: true },
        }),
      }),
      Layer.mock(ProjectStore.ProjectStoreV2)({}),
      Layer.mock(ProjectService.ProjectService)({
        bootstrap: () =>
          scenario === "project-failure"
            ? Effect.die("project bootstrap failed")
            : scenario === "project-refused"
              ? Effect.fail(
                  new ProjectService.ProjectInvalidError({ projectId, detail: "refused folder" }),
                )
              : Effect.succeed({
                  created: true,
                  project: {
                    id: projectId,
                    title: "Project",
                    workspaceRoot: "/bootstrap-project",
                    repositoryIdentity: null,
                    faviconPath: null,
                    scripts: [],
                    createdAt: "2026-01-01T00:00:00Z",
                    updatedAt: "2026-01-01T00:00:00Z",
                    deletedAt: null,
                    defaultModelSelection:
                      scenario === "disabled-default"
                        ? { instanceId, model: "custom-model" }
                        : null,
                  },
                }),
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        countThreads: () => Effect.succeed(0),
        listActiveShellIndex: () => Effect.succeed([]),
      }),
      Layer.mock(ThreadLaunch.ThreadLaunchService)({
        launch: (input) => {
          // With codex disabled and no default, the bootstrap thread takes the first enabled
          // instance (autoBootstrapModelSelection), as a cloud box with one driver needs.
          assert.equal(
            input.modelSelection.instanceId,
            scenario === "disabled-default" ? instanceId : ProviderInstanceId.make("claudeAgent"),
          );
          return scenario === "launch-failure"
            ? Effect.fail(
                new ThreadLaunch.ThreadLaunchError({
                  operation: "create-thread",
                  commandId: CommandId.make("bootstrap-command"),
                  projectId,
                  cause: "test launch failure",
                }),
              )
            : Effect.fail(
                new ThreadManagement.ThreadManagementProviderInstanceDisabledError({
                  projectId,
                  instanceId,
                }),
              );
        },
      }),
      Layer.mock(ServiceLauncherClient.ServiceLauncherClient)({
        managed: false,
        protocol: undefined,
        prepareTrial: () => Effect.undefined,
      }),
      Layer.mock(GitVcsDriver.GitVcsDriver)({}),
      Layer.mock(GitWorkflowService.GitWorkflowService)({}),
      Layer.mock(AnalyticsService.AnalyticsService)({}),
      // No provider logins or Connect link, so startup records no owners.
      FileSystem.layerNoop({}),
      Layer.mock(ServerSecretStore.ServerSecretStore)({ get: () => Effect.succeedNone }),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
      Layer.mock(ExternalLauncher.ExternalLauncher)({}),
      Layer.mock(HttpServer.HttpServer)({
        address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
      }),
    );
    yield* Effect.gen(function* () {
      const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
      yield* startup.markHttpListening;
      const ready = yield* Effect.exit(startup.awaitCommandReady);
      assert.equal(Exit.isSuccess(ready), scenario !== "project-failure");
      const welcome = events.find((event) => event.type === "welcome");
      if (scenario === "project-failure") {
        assert.isUndefined(welcome);
      } else {
        assert.isDefined(welcome);
        if (welcome?.type === "welcome") {
          assert.equal(
            welcome.payload.bootstrapProjectId,
            scenario === "project-refused" ? undefined : projectId,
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
      Effect.provide(ServerRuntimeStartup.layerWithOptions().pipe(Layer.provide(dependencies))),
      Effect.provideService(ServerActivation, Effect.never),
    );
  }),
);

it.effect("saves restart intent, then stops parked work, then sessions on shutdown", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const steps: string[] = [];
      const parkedWork = yield* FiberSet.make();
      const workerFiberRef = yield* Ref.make<Fiber.Fiber<void, never> | null>(null);
      const looping = yield* Deferred.make<void>();
      yield* Effect.provideService(
        forkParked(
          Deferred.succeed(looping, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Effect.sync(() => steps.push("loop stopped"))),
          ),
        ),
        ParkedWork,
        parkedWork,
      );
      yield* Deferred.await(looping);

      yield* ServerRuntimeStartup.shutdownRuntime({
        parkedWork,
        workerFiberRef,
        prepareForShutdown: Effect.sync(() => steps.push("restart intent saved")),
        afterIntent: Effect.sync(() => steps.push("backstop armed")),
        shutdownSessions: Effect.sync(() => steps.push("sessions stopped")),
      });

      assert.deepEqual(steps, [
        "restart intent saved",
        "backstop armed",
        "loop stopped",
        "sessions stopped",
      ]);
    }),
  ),
);

it.effect(
  "records restart intent and finishes within 1 s when parked work ignores interruption",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const parkedWork = yield* FiberSet.make();
        const workerFiberRef = yield* Ref.make<Fiber.Fiber<void, never> | null>(null);
        const started = yield* Deferred.make<void>();
        yield* Effect.provideService(
          forkParked(
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.sleep("1 hour")),
              Effect.uninterruptible,
            ),
          ),
          ParkedWork,
          parkedWork,
        );
        yield* Deferred.await(started);
        const intentWritten = yield* Deferred.make<void>();
        const sessionsStopped = yield* Deferred.make<void>();

        const shutdown = yield* ServerRuntimeStartup.shutdownRuntime({
          parkedWork,
          workerFiberRef,
          prepareForShutdown: Deferred.succeed(intentWritten, undefined).pipe(Effect.asVoid),
          shutdownSessions: Deferred.succeed(sessionsStopped, undefined).pipe(Effect.asVoid),
        }).pipe(Effect.forkChild({ startImmediately: true }));
        // The service launcher can SIGKILL at any moment from here, so no time may pass first.
        assert.isTrue(yield* Deferred.isDone(intentWritten));
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(shutdown);
        assert.isTrue(yield* Deferred.isDone(sessionsStopped));
        yield* TestClock.adjust("1 hour");
      }),
    ),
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
    const git = Layer.mock(GitVcsDriver.GitVcsDriver)({
      statusDetailsRemote: (cwd: string) =>
        Effect.suspend(() => {
          attempts.push(cwd);
          if (cwd === "/big") {
            return TestClock.adjust(bigScan).pipe(
              Effect.as({ isRepo: true, isDefaultBranch: false, branch: "feature" } as never),
            );
          }
          return cwd === "/slow" && slowFails
            ? Effect.fail(new Error("Git command timed out.") as never)
            : Effect.succeed({
                isRepo: true,
                branch: "main",
                isDefaultBranch: true,
                hasUpstream: true,
                aheadCount: 0,
                behindCount: 0,
              } as never);
        }),
    });
    const workflow = Layer.mock(GitWorkflowService.GitWorkflowService)({});
    const projects = ["/slow", "/fast"].map(
      (workspaceRoot) => ({ id: ProjectId.make(workspaceRoot), workspaceRoot }) as never,
    );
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
    const projectsBig = [{ id: ProjectId.make("/big"), workspaceRoot: "/big" }] as never;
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

it.effect("automatic pull only updates enabled, behind, clean default-branch checkouts", () =>
  Effect.gen(function* () {
    const pulled: string[] = [];
    const workingTreeReads: string[] = [];
    const facts = (cwd: string) => ({
      isRepo: true,
      branch: cwd === "/feature" ? "feature" : "main",
      isDefaultBranch: cwd !== "/feature",
      hasUpstream: true,
      aheadCount: cwd === "/ahead" ? 1 : 0,
      behindCount: cwd === "/current" ? 0 : 1,
    });
    const git = Layer.mock(GitVcsDriver.GitVcsDriver)({
      statusDetailsRemote: (cwd: string) =>
        Effect.gen(function* () {
          // Ahead/behind must come from the fetch this pass waits for, not old references.
          assert.isTrue(yield* GitVcsDriver.AwaitStatusFetch);
          return facts(cwd) as never;
        }),
      // The working-tree scan is the expensive part, so only a behind checkout may pay for it.
      statusDetailsLocal: (cwd: string) =>
        Effect.sync(() => {
          workingTreeReads.push(cwd);
          return {
            ...facts(cwd),
            ...(cwd === "/switched" ? { branch: "feature", isDefaultBranch: false } : {}),
            hasWorkingTreeChanges: cwd === "/dirty",
          } as never;
        }),
      pullCurrentBranch: (cwd) =>
        Effect.sync(() => {
          pulled.push(cwd);
          return { status: "pulled" as const, refName: "main", upstreamRef: "origin/main" };
        }),
    });
    const workflow = GitWorkflowService.layer.pipe(
      Layer.provide([
        git,
        Layer.mock(GitManager.GitManager)({}),
        Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
          resolve: ({ cwd }) =>
            Effect.succeed({ repository: { rootPath: cwd } } as VcsDriverRegistry.VcsDriverHandle),
        }),
        FileSystem.layerNoop({ realPath: Effect.succeed }),
      ]),
    );
    const project = (workspaceRoot: string) =>
      ({ id: ProjectId.make(workspaceRoot), workspaceRoot }) as never;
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
    assert.deepStrictEqual(workingTreeReads, ["/clean", "/dirty", "/switched"]);

    pulled.length = 0;
    yield* ServerRuntimeStartup.autoPullProjects(
      [project("/inherited"), project("/opted-out"), project("/dirty")],
      { ...overrides({ "/opted-out": false }), defaultAutoPull: true },
    ).pipe(Effect.provide([git, workflow]));
    assert.deepStrictEqual(pulled, ["/inherited"]);
  }),
);
