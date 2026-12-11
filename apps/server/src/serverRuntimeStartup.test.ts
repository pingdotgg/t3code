import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeEvents from "node:events";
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
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";
import { HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";

import packageJson from "../package.json" with { type: "json" };
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";

import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as ServerConfig from "./config.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as ServiceLauncherClient from "./cloud/serviceLauncherClient.ts";
import {
  SERVICE_LAUNCHER_CONTEXT_ENV,
  SERVICE_LAUNCHER_PROTOCOL,
  type ServiceLauncherChildMessage,
} from "./cloud/serviceProtocol.ts";
import * as RestartGuard from "./dispatchPair/RestartGuard.ts";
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
import { ServerActivation } from "./serverActivation.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as AnalyticsService from "./telemetry/AnalyticsService.ts";

const bootstrapScenarios = [
  "disabled-codex",
  "disabled-default",
  "launch-failure",
  "project-failure",
  "project-refused",
] as const;

const projectId = ProjectId.make("bootstrap-project");
const makeStartupDependencies = (
  scenario: (typeof bootstrapScenarios)[number],
  events: ServerLifecycleStreamEvent[],
  managed = false,
) =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make(
      scenario === "disabled-default" ? "custom" : "codex",
    );
    const recovery = {
      terminalizedRuns: 0,
      stoppedSessions: 0,
      closedRequests: 0,
      retiredEffects: 0,
      requeuedEffects: 0,
    };
    const imports = { importedThreadCount: 0, importedMessageCount: 0 };
    return Layer.mergeAll(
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
      Layer.mock(ProjectStore.ProjectStoreV2)({ listShells: () => Effect.succeed([]) }),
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
          assert.equal(input.modelSelection.instanceId, instanceId);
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
        managed,
        protocol: managed ? SERVICE_LAUNCHER_PROTOCOL : undefined,
        prepareTrial: () => Effect.undefined,
      }),
      Layer.mock(GitVcsDriver.GitVcsDriver)({}),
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
<<<<<<< HEAD
  });

it.effect.each(bootstrapScenarios)(
  "keeps bootstrap launch failures separate from project failures: %s",
  (scenario) =>
    Effect.gen(function* () {
      const events: ServerLifecycleStreamEvent[] = [];
      const dependencies = yield* makeStartupDependencies(scenario, events);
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
          }
||||||| 163c174803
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
=======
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
>>>>>>> 48308f146c
        }
      }).pipe(
        Effect.provide(ServerRuntimeStartup.layerWithOptions().pipe(Layer.provide(dependencies))),
        Effect.provideService(ServerActivation, Effect.never),
      );
    }),
);

it.effect.each([
  ["a working thread", { workingThreads: 1 }],
  ["a running part", { runningParts: 1 }],
  ["a queued run", { queuedRuns: 1 }],
  ["an owed wake", { owedWakes: 1 }],
  ["a due scheduled task", { scheduledTasksDue: 1 }],
  ["a pull request watch", { pullRequestWatches: 1 }],
  ["a held run", { heldRuns: 1 }],
  ["unreadable", { unreadable: true }],
  ["missing", null],
] as const)(
  "answers launcher checks from the activated server scope when protected work is %s",
  ([_scenario, protectedWork]) =>
    Effect.gen(function* () {
      const dependencies = yield* makeStartupDependencies("disabled-codex", [], true);
      const activation = yield* Deferred.make<void>();
      const listening = yield* Deferred.make<void>();
      const replies = yield* Queue.unbounded<ServiceLauncherChildMessage>();
      const channel = new NodeEvents.EventEmitter();
      const quietWork: RestartGuard.ProtectedWork = {
        workingThreads: 0,
        runningParts: 0,
        queuedRuns: 0,
        owedWakes: 0,
        scheduledTasksDue: 0,
        pullRequestWatches: 0,
        heldRuns: 0,
        unreadable: false,
      };
      const work = yield* Ref.make(quietWork);
      const layer = ServerRuntimeStartup.layerWithOptions({
        activate: Effect.gen(function* () {
          assert.equal(channel.listenerCount("message"), 0);
          yield* Ref.set(work, { ...quietWork, ...protectedWork });
          yield* Deferred.succeed(activation, undefined);
        }),
      }).pipe(
        Layer.provide(dependencies),
        Layer.provide(
          protectedWork === null
            ? Layer.empty
            : Layer.succeed(RestartGuard.RestartGuard, {
                ...RestartGuard.idle,
                protectedWork: Ref.get(work),
              }),
        ),
      );
      yield* Effect.gen(function* () {
        const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
        yield* startup.markHttpListening;
        yield* startup.awaitCommandReady;
        yield* Deferred.await(listening);
        channel.emit("message", { type: "quiet-check", checkId: "at-activation" });
        assert.deepEqual(yield* Queue.take(replies), {
          type: "quiet-report",
          checkId: "at-activation",
          quiet: false,
        });
        yield* Ref.set(work, quietWork);
        channel.emit("message", { type: "quiet-check", checkId: "after-work-cleared" });
        assert.deepEqual(yield* Queue.take(replies), {
          type: "quiet-report",
          checkId: "after-work-cleared",
          quiet: protectedWork !== null,
        });
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(ServerActivation, Deferred.await(activation)),
        Effect.provideService(HostProcess.Environment, {
          [SERVICE_LAUNCHER_CONTEXT_ENV]: JSON.stringify({
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            childVersion: packageJson.version,
          }),
        }),
        Effect.provideService(ServiceLauncherClient.ServiceLauncherHostProcess, {
          connected: true,
          on: (event, listener) => {
            channel.on(event, listener);
            if (event === "message") Deferred.doneUnsafe(listening, Effect.void);
          },
          off: (event, listener) => {
            channel.off(event, listener);
          },
          send: (message, callback) => {
            const offered = Queue.offerUnsafe(replies, message);
            callback?.(null);
            return offered;
          },
        }),
      );
      assert.equal(channel.listenerCount("message"), 0);
      assert.equal(channel.listenerCount("disconnect"), 0);
    }),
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

it.effect("automatic pull only updates enabled, behind, clean default-branch checkouts", () =>
  Effect.gen(function* () {
    const pulled: string[] = [];
    const workingTreeReads: string[] = [];
    const facts = (cwd: string) => ({
      isRepo: true,
      isDefaultBranch: cwd !== "/feature",
      hasUpstream: true,
      aheadCount: cwd === "/ahead" ? 1 : 0,
      behindCount: cwd === "/current" ? 0 : 1,
    });
    const git = {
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
          return { ...facts(cwd), hasWorkingTreeChanges: cwd === "/dirty" } as never;
        }),
      pullCurrentBranch: (cwd: string) =>
        Effect.sync(() => {
          pulled.push(cwd);
          return {
            status: "pulled" as const,
            refName: "main",
            upstreamRef: "origin/main",
          };
        }),
    } as unknown as GitVcsDriver.GitVcsDriver["Service"];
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
        project("/disabled"),
      ],
      overrides({
        "/clean": true,
        "/current": true,
        "/dirty": true,
        "/ahead": true,
        "/feature": true,
        "/disabled": false,
      }),
    ).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, git));

    assert.deepStrictEqual(pulled, ["/clean"]);
    assert.deepStrictEqual(workingTreeReads, ["/clean", "/dirty"]);

    pulled.length = 0;
    yield* ServerRuntimeStartup.autoPullProjects(
      [project("/inherited"), project("/opted-out"), project("/dirty")],
      { ...overrides({ "/opted-out": false }), defaultAutoPull: true },
    ).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, git));
    assert.deepStrictEqual(pulled, ["/inherited"]);
  }),
);
