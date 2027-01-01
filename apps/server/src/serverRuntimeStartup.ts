import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_MODEL } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { Project } from "@t3tools/contracts/project";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_PROVIDER_INTERACTION_MODE } from "@t3tools/contracts/providerPolicy";
import { sendingTelemetryTier } from "@t3tools/contracts/server";
import {
  DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL,
  DEFAULT_SERVER_SETTINGS,
  resolveProviderInstanceEnabled,
} from "@t3tools/contracts/settings";
import { replaceHiddenModel } from "@t3tools/shared/listedModels";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import { autoBootstrapModelSelection } from "./autoBootstrapModelSelection.ts";
import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as ServiceLauncherClient from "./cloud/serviceLauncherClient.ts";
import { flushCompileCache } from "./compileCache.ts";
import * as ServerConfig from "./config.ts";
import * as DeviceService from "./device/DeviceService.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as Keybindings from "./keybindings.ts";
import * as OrchestrationMilestones from "./milestones/OrchestrationMilestones.ts";
import * as EffectWorker from "./orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ProviderRuntimeRecovery from "./orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as ThreadLaunch from "./orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as LegacyV1ThreadImporter from "./orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as ManagedProjectFolders from "./project/ManagedProjectFolders.ts";
import * as ProjectService from "./project/ProjectService.ts";
import * as ProviderRegistry from "./provider/ProviderRegistry.ts";
import * as AgentAwarenessRelay from "./relay/AgentAwarenessRelay.ts";
import { forkParked, forkParkedFiber, ParkedWork } from "./serverActivation.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as ServerSettings from "./serverSettings.ts";
import { headlessServeOutput, resolveLocalOrigin } from "./startupAccess.ts";
import * as AnalyticsService from "./telemetry/AnalyticsService.ts";
import * as HealthTelemetry from "./telemetry/HealthTelemetry.ts";
import { getServerOwners } from "./telemetry/Identify.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import { VcsAutomaticFetchInterval } from "./vcs/VcsAutomaticFetchInterval.ts";
import { remoteRefreshFailureDelay } from "./vcs/VcsStatusBroadcaster.ts";

export class ServerRuntimeStartupError extends Schema.TaggedError<ServerRuntimeStartupError>()(
  "ServerRuntimeStartupError",
  {
    mode: ServerConfig.RuntimeMode,
    host: Schema.NullOr(Schema.String),
    port: Schema.Number,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Server runtime startup failed before command readiness.";
  }
}

export class ServerRuntimeStartup extends Context.Service<
  ServerRuntimeStartup,
  {
    readonly awaitCommandReady: Effect.Effect<void, ServerRuntimeStartupError>;
    readonly markHttpListening: Effect.Effect<void>;
    readonly enqueueCommand: <A, E>(
      effect: Effect.Effect<A, E>,
    ) => Effect.Effect<A, E | ServerRuntimeStartupError>;
    /**
     * Saves restart intent and stops background work and provider sessions. The server runs it
     * before any other layer closes; runs after the first wait for it and do nothing more.
     */
    readonly shutdown: Effect.Effect<void>;
  }
>()("t3/serverRuntimeStartup") {}

// Work that ignores interruption must not hold shutdown inside the service launcher's 5 s
// kill window. Child processes are force-killed after 1 s (see processRunner.ts).
const PARKED_WORK_STOP_TIMEOUT = "1 second";

interface QueuedCommand {
  readonly run: Effect.Effect<void, never>;
}

type CommandReadinessState = "pending" | "ready" | ServerRuntimeStartupError;

interface CommandGate {
  readonly awaitCommandReady: Effect.Effect<void, ServerRuntimeStartupError>;
  readonly signalCommandReady: Effect.Effect<void>;
  readonly failCommandReady: (error: ServerRuntimeStartupError) => Effect.Effect<void>;
  readonly enqueueCommand: <A, E>(
    effect: Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | ServerRuntimeStartupError>;
}

const settleQueuedCommand = <A, E>(deferred: Deferred.Deferred<A, E>, exit: Exit.Exit<A, E>) =>
  Exit.isSuccess(exit)
    ? Deferred.succeed(deferred, exit.value)
    : Deferred.failCause(deferred, exit.cause);

export const makeCommandGate = Effect.gen(function* () {
  const commandReady = yield* Deferred.make<void, ServerRuntimeStartupError>();
  const commandQueue = yield* Queue.unbounded<QueuedCommand>();
  const commandReadinessState = yield* Ref.make<CommandReadinessState>("pending");

  const commandWorker = Effect.forever(
    Queue.take(commandQueue).pipe(Effect.flatMap((command) => command.run)),
  );
  yield* Effect.forkScoped(commandWorker);

  const enqueueCommand = Effect.fn("serverRuntimeStartup.enqueueCommand")(function* <A, E>(
    effect: Effect.Effect<A, E>,
  ): Effect.fn.Return<A, E | ServerRuntimeStartupError> {
    const readinessState = yield* Ref.get(commandReadinessState);
    if (readinessState === "ready") {
      return yield* effect;
    }
    if (readinessState !== "pending") {
      return yield* readinessState;
    }

    const result = yield* Deferred.make<A, E | ServerRuntimeStartupError>();
    yield* Queue.offer(commandQueue, {
      run: Deferred.await(commandReady).pipe(
        Effect.flatMap(() => effect),
        Effect.exit,
        Effect.flatMap((exit) => settleQueuedCommand(result, exit)),
      ),
    });
    return yield* Deferred.await(result);
  });

  return {
    awaitCommandReady: Deferred.await(commandReady),
    signalCommandReady: Effect.gen(function* () {
      yield* Ref.set(commandReadinessState, "ready");
      yield* Deferred.succeed(commandReady, undefined).pipe(Effect.orDie);
    }),
    failCommandReady: Effect.fn("serverRuntimeStartup.failCommandReady")(function* (error) {
      yield* Ref.set(commandReadinessState, error);
      yield* Deferred.fail(commandReady, error).pipe(Effect.orDie);
    }),
    enqueueCommand,
  } satisfies CommandGate;
});

const recordStartupHeartbeat = Effect.gen(function* () {
  const analytics = yield* AnalyticsService.AnalyticsService;
  const tier = sendingTelemetryTier(yield* analytics.status);
  if (tier === "off") return;
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ThreadManagement.ThreadManagementService;

  const { threadCount, projectCount } = yield* Effect.all({
    projects: projects.snapshot,
    threadCount: threads.countThreads(),
  }).pipe(
    Effect.map(({ projects: projectSnapshot, threadCount }) => ({
      projectCount: projectSnapshot.projects.length,
      threadCount,
    })),
    Effect.catch((cause) =>
      Effect.logWarning("failed to gather V2 startup counts for telemetry", {
        cause,
      }).pipe(
        Effect.as({
          threadCount: 0,
          projectCount: 0,
        }),
      ),
    ),
  );

  yield* analytics.record("server.boot.heartbeat", {
    threadCount,
    projectCount,
    ...(tier === "full" ? yield* fullStartupProperties : {}),
  });
  yield* analytics.recordOwners(yield* getServerOwners, "server");
});

const fullStartupProperties = Effect.gen(function* () {
  const settings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(DEFAULT_SERVER_SETTINGS),
        onSome: (service) => service.getSettings,
      }),
    ),
    Effect.orElseSucceed(() => DEFAULT_SERVER_SETTINGS),
  );
  const instances = Object.values(settings.providerInstances);
  return {
    providerInstanceCount: instances.length,
    enabledDrivers: [
      ...new Set(instances.filter(resolveProviderInstanceEnabled).map(({ driver }) => driver)),
    ].toSorted(),
    nonDefaultSettingKeys: Struct.keys(DEFAULT_SERVER_SETTINGS)
      .filter(
        (key) =>
          !key.startsWith("telemetryTier") &&
          JSON.stringify(settings[key]) !== JSON.stringify(DEFAULT_SERVER_SETTINGS[key]),
      )
      .toSorted(),
    dbSetupMs: SqlitePersistence.lastSetup.durationMs,
    dbMigrated: SqlitePersistence.lastSetup.migrated,
  };
});

export const getAutoBootstrapThreadModelSelection = (): ModelSelection => ({
  instanceId: ProviderInstanceId.make("codex"),
  model: DEFAULT_MODEL,
});

interface AutoBootstrapWelcomeTargets {
  readonly bootstrapProjectId?: ProjectId;
  readonly bootstrapThreadId?: ThreadId;
  // True when this start made the project or thread. The web first-run gate opens the Welcome
  // page only for a workspace whose one project and thread it can prove are that new.
  readonly bootstrapProjectCreated?: boolean;
  readonly bootstrapThreadCreated?: boolean;
}

// A slow scan that succeeds (e.g. a dirty checkout that stays behind) waits this many times its own
// duration, so a huge checkout cannot keep Git busy around the clock.
const AUTO_PULL_DURATION_PACING_FACTOR = 4;
const AUTO_PULL_MAX_PACING_DELAY = Duration.minutes(15);

export interface AutoPullPacing {
  readonly interval: Duration.Duration;
  readonly roots: Map<string, { readonly consecutiveFailures: number; readonly retryAtMs: number }>;
}

export const autoPullProjects = Effect.fn("autoPullProjects")(function* (
  projects: ReadonlyArray<Pick<Project, "id" | "workspaceRoot" | "autoPull">>,
  settings = DEFAULT_SERVER_SETTINGS,
  pacing?: AutoPullPacing,
) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const workflow = yield* GitWorkflowService.GitWorkflowService;
  const workspaceRoots = [
    ...new Set(
      projects
        .filter((project) => resolveProjectSettings(settings, project.id).settings.defaultAutoPull)
        .map((project) => project.workspaceRoot),
    ),
  ];
  const passStartedAtMs = yield* Clock.currentTimeMillis;
  const dueRoots = pacing
    ? workspaceRoots.filter((cwd) => (pacing.roots.get(cwd)?.retryAtMs ?? 0) <= passStartedAtMs)
    : workspaceRoots;

  yield* Effect.forEach(
    dueRoots,
    (cwd) =>
      Effect.gen(function* () {
        const startedAtMs = yield* Clock.currentTimeMillis;
        // The driver reports a missing or non-Git folder as a successful non-repository status,
        // so it backs off like a failure without being logged as one.
        let notARepository = false;
        const failure = yield* Effect.gen(function* () {
          // Startup checks once, so it waits for the fetch rather than reading the old references.
          // The remote status is cheap; the working-tree scan runs only for a checkout that is behind.
          const remote = yield* git
            .statusDetailsRemote(cwd, { includeAheadOfDefault: false })
            .pipe(Effect.provideService(GitVcsDriver.AwaitStatusFetch, true));
          const skip = (reason: string) =>
            Effect.logDebug("Skipped automatic project pull", { cwd, reason });
          if (!remote.isRepo) {
            notARepository = true;
            return yield* skip("not-a-repository");
          }
          if (!remote.isDefaultBranch || remote.branch === null)
            return yield* skip("not-on-default-branch");
          if (!remote.hasUpstream) return yield* skip("no-upstream");
          if (remote.aheadCount > 0) return yield* skip("local-commits");
          if (remote.behindCount <= 0) return;

          const result = yield* workflow.autoPullDefaultBranch(cwd, remote.branch);
          if (typeof result === "string") return yield* skip(result);
          yield* Effect.logDebug("Automatic project pull completed", {
            cwd,
            status: result.status,
            refName: result.refName,
          });
        }).pipe(
          Effect.as(undefined),
          Effect.catch((cause) => Effect.succeed({ cause })),
        );
        if (!pacing) {
          if (failure)
            yield* Effect.logWarning("Automatic project pull failed", { cwd, ...failure });
          return;
        }
        const finishedAtMs = yield* Clock.currentTimeMillis;
        const backOff = failure !== undefined || notARepository;
        const consecutiveFailures = backOff
          ? (pacing.roots.get(cwd)?.consecutiveFailures ?? 0) + 1
          : 0;
        const nextDelayMs = Math.max(
          Math.min(
            (finishedAtMs - startedAtMs) * AUTO_PULL_DURATION_PACING_FACTOR,
            Duration.toMillis(AUTO_PULL_MAX_PACING_DELAY),
          ),
          backOff
            ? Duration.toMillis(remoteRefreshFailureDelay(consecutiveFailures, pacing.interval))
            : 0,
        );
        pacing.roots.set(cwd, { consecutiveFailures, retryAtMs: finishedAtMs + nextDelayMs });
        if (failure) {
          yield* Effect.logWarning("Automatic project pull failed", {
            cwd,
            ...failure,
            consecutiveFailures,
            nextDelayMs,
          });
        }
      }),
    { concurrency: 4, discard: true },
  );
});

const resolveWelcomeBase = Effect.gen(function* () {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const segments = serverConfig.cwd.split(/[/\\]/).filter(Boolean);
  const projectName = segments.at(-1)?.trim() || "project";

  return {
    cwd: serverConfig.cwd,
    projectName,
  } as const;
});

const resolveAutoBootstrapWelcomeTargets = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const randomUUID = random.uuidV4();
  const serverConfig = yield* ServerConfig.ServerConfig;
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const threadLaunch = yield* ThreadLaunch.ThreadLaunchService;
  const path = yield* Path.Path;

  let bootstrapProjectId: ProjectId | undefined;
  let bootstrapThreadId: ThreadId | undefined;
  let bootstrapProjectCreated = false;
  let bootstrapThreadCreated = false;

  if (serverConfig.autoBootstrapProjectFromCwd) {
    const threadModelSelection = getAutoBootstrapThreadModelSelection();
    const bootstrapped = yield* projects
      .bootstrap({
        commandId: CommandId.make(yield* randomUUID),
        projectId: ProjectId.make(yield* randomUUID),
        title: path.basename(serverConfig.cwd) || "project",
        workspaceRoot: serverConfig.cwd,
      })
      .pipe(
        // A folder the project rules refuse must not stop the server from starting there.
        Effect.catchTags({
          ProjectInvalidError: (error) =>
            Effect.logWarning("Skipped bootstrap project", { detail: error.detail }).pipe(
              Effect.as(undefined),
            ),
        }),
      );
    if (bootstrapped === undefined) return {} satisfies AutoBootstrapWelcomeTargets;
    const { project } = bootstrapped;
    bootstrapProjectCreated = bootstrapped.created;
    const existingThreadId = yield* threads.findWelcomeThreadId(project.id);
    if (existingThreadId === null) {
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const settings = yield* serverSettings.getSettings;
      const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
      const launched = yield* threadLaunch
        .launch({
          commandId: CommandId.make(yield* randomUUID),
          projectId: project.id,
          title: "New thread",
          modelSelection:
            replaceHiddenModel(
              { settings, providers },
              project.id,
              resolveProjectSettings(settings, project.id, project).settings.defaultModelSelection,
            ) ?? autoBootstrapModelSelection(settings, threadModelSelection),
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: resolveProjectSettings(settings, project.id, project).settings
            .defaultRuntimeMode,
          workspaceStrategy: { type: "root" },
          createdBy: "system",
          creationSource: "server",
        })
        .pipe(
          // The bootstrap thread is optional; its launch must not prevent opening the app.
          Effect.catchTags({
            ThreadManagementProviderInstanceDisabledError: (error) =>
              Effect.logInfo("Skipped bootstrap thread because its provider instance is disabled", {
                projectId: project.id,
                instanceId: error.instanceId,
              }).pipe(Effect.as(undefined)),
            ThreadLaunchError: (error) =>
              Effect.logWarning("Failed to launch bootstrap thread", {
                projectId: project.id,
                operation: error.operation,
              }).pipe(Effect.as(undefined)),
          }),
        );
      bootstrapProjectId = project.id;
      bootstrapThreadId = launched?.threadId;
      bootstrapThreadCreated = launched !== undefined;
    } else {
      bootstrapProjectId = project.id;
      bootstrapThreadId = existingThreadId;
    }
  }

  return {
    ...(bootstrapProjectId ? { bootstrapProjectId, bootstrapProjectCreated } : {}),
    ...(bootstrapThreadId ? { bootstrapThreadId, bootstrapThreadCreated } : {}),
  } satisfies AutoBootstrapWelcomeTargets;
});

/** Prints the one-time admin pairing URL to stdout only; logger records reach trace files and collectors. */
export const announceStartupPairingUrl = (pairingUrl: string) =>
  Effect.logInfo("Authentication required. Open T3 Code using the pairing URL.").pipe(
    Effect.andThen(Console.log(`  pairingUrl: ${pairingUrl}`)),
  );

// Pairing tokens belong only in announceStartupPairingUrl's stdout output.
export const logBrowserAutoOpenUnavailable = Effect.logInfo("browser auto-open unavailable", {
  hint: "Open the pairing URL above in your browser.",
});

export const maybeOpenBrowser = Effect.fn("serverRuntimeStartup.maybeOpenBrowser")(function* (
  target: string,
) {
  const serverConfig = yield* ServerConfig.ServerConfig;
  if (serverConfig.noBrowser) {
    return;
  }
  const externalLauncher = yield* ExternalLauncher.ExternalLauncher;

  yield* externalLauncher.launchBrowser(target).pipe(
    // A failed launch records its command line on the span, so this call stays out of traces.
    Effect.withTracerEnabled(false),
    Effect.catch(() => logBrowserAutoOpenUnavailable),
  );
});

const runStartupPhase = <A, E, R>(phase: string, effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    // Use span attributes; annotations would follow long-lived forked fibers for the server's lifetime.
    Effect.withSpan(`server.startup.${phase}`, { attributes: { "startup.phase": phase } }),
  );

/**
 * Web mode prints the one-time pairing URL; the browser opens on the pairing page without it,
 * because another OS account can read the launcher's command line.
 */
export const openStartupBrowser = Effect.gen(function* () {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const target =
    serverConfig.devUrl?.toString() ?? resolveLocalOrigin(serverConfig.host, serverConfig.port);
  if (serverConfig.mode !== "desktop") {
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    yield* announceStartupPairingUrl(yield* serverAuth.issueStartupPairingUrl(target));
  }
  yield* runStartupPhase("browser.open", maybeOpenBrowser(target));
});

interface StartupOptions {
  /**
   * How long shutdown may run once restart intent is durable before the process exits anyway.
   * Everything left is safe to cut: Claude's group watchers stop the CLIs when this process
   * ends, fork-exec callers rejoin their jobs, and the next start reconciles the rest.
   */
  readonly shutdownBackstop?: Duration.Duration;
  readonly activate?: Effect.Effect<void>;
  readonly awaitAuxiliaryParked?: Effect.Effect<void>;
  readonly awaitTailscaleServePublished?: Effect.Effect<boolean>;
  readonly abort?: (error: ServerRuntimeStartupError) => Effect.Effect<void>;
}

const startEffectWorkerWithRelay = Effect.fn("ServerRuntimeStartup.startEffectWorkerWithRelay")(
  function* <WorkerContext, RelayContext>(input: {
    readonly runWorker: Effect.Effect<void, never, WorkerContext>;
    readonly startRelay: Effect.Effect<void, never, RelayContext>;
    readonly workerFiberRef: Ref.Ref<Fiber.Fiber<void, never> | null>;
  }) {
    const workerFiber = yield* forkParkedFiber(input.runWorker);
    yield* Ref.set(input.workerFiberRef, workerFiber);
    yield* input.startRelay.pipe(
      Effect.onError(() =>
        Ref.getAndSet(input.workerFiberRef, null).pipe(
          Effect.flatMap((ownedWorkerFiber) =>
            ownedWorkerFiber === null
              ? Effect.void
              : Fiber.interrupt(ownedWorkerFiber).pipe(Effect.asVoid),
          ),
        ),
      ),
    );
  },
);

// Info-level, so a stop that hangs in production shows the step it waits on.
const shutdownStep = Effect.fn("ServerRuntimeStartup.shutdownStep")(function* <A, E>(
  name: string,
  effect: Effect.Effect<A, E>,
) {
  const startedAt = yield* Clock.currentTimeMillis;
  yield* Effect.logInfo(`Shutdown: ${name}`);
  return yield* effect.pipe(
    Effect.ensuring(
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) =>
          Effect.logInfo(`Shutdown: ${name} done`, { durationMs: now - startedAt }),
        ),
      ),
    ),
  );
});

export const shutdownRuntime = Effect.fn("ServerRuntimeStartup.shutdownRuntime")(function* <
  PrepareError,
>(input: {
  readonly parkedWork: FiberSet.FiberSet<unknown, unknown> | undefined;
  readonly workerFiberRef: Ref.Ref<Fiber.Fiber<void, never> | null>;
  readonly prepareForShutdown: Effect.Effect<void, PrepareError>;
  /** Runs once restart intent is durable, or failed to be. */
  readonly afterIntent?: Effect.Effect<void>;
  readonly shutdownSessions: Effect.Effect<void>;
}) {
  const workerFiber = yield* Ref.getAndSet(input.workerFiberRef, null);
  if (workerFiber !== null) {
    yield* shutdownStep(
      "stopping the effect worker",
      Fiber.interrupt(workerFiber).pipe(Effect.ignore),
    );
  }
  // Background loops live in layers that close after this one, so they would keep
  // fetching, settling, and writing until the end of shutdown.
  const stopParkedWork = Effect.gen(function* () {
    if (input.parkedWork === undefined) return;
    // Detached, so the timeout can give up on a fiber still inside an uninterruptible step.
    const stopping = yield* FiberSet.clear(input.parkedWork).pipe(
      Effect.forkDetach({ startImmediately: true }),
    );
    yield* Fiber.await(stopping).pipe(Effect.timeoutOption(PARKED_WORK_STOP_TIMEOUT));
  });
  // Restart intent goes first: the service launcher SIGKILLs an updating server 5 s after
  // SIGTERM, and a chat cut without it never resumes. Each write is its own transaction, so
  // loops still running cannot tear it. It must also be durable before sessions record
  // their release. The rest of recovery waits for startup, which reconciles every restart.
  yield* shutdownStep("saving restart intent", input.prepareForShutdown).pipe(
    Effect.ensuring(
      (input.afterIntent ?? Effect.void).pipe(
        Effect.andThen(shutdownStep("stopping background work", stopParkedWork)),
        Effect.andThen(shutdownStep("stopping provider sessions", input.shutdownSessions)),
      ),
    ),
  );
});

const runOrderedV2StartupPhases = Effect.fn("serverRuntimeStartup.runOrderedV2StartupPhases")(
  function* <
    Import,
    Recovery,
    Bootstrap,
    ImportError,
    RecoveryError,
    DelegationError,
    WorkerError,
    BootstrapError,
    ImportContext,
    RecoveryContext,
    DelegationContext,
    WorkerContext,
    BootstrapContext,
  >(input: {
    readonly importLegacyShells: Effect.Effect<Import, ImportError, ImportContext>;
    readonly recover: Effect.Effect<Recovery, RecoveryError, RecoveryContext>;
    readonly recoverDelegatedTasks: Effect.Effect<void, DelegationError, DelegationContext>;
    readonly startEffectWorker: Effect.Effect<void, WorkerError, WorkerContext>;
    readonly autoBootstrap: Effect.Effect<Bootstrap, BootstrapError, BootstrapContext>;
  }) {
    yield* input.importLegacyShells;
    const recovery = yield* input.recover;
    yield* input.recoverDelegatedTasks;
    yield* input.startEffectWorker;
    const bootstrap = yield* input.autoBootstrap;
    return { recovery, bootstrap } as const;
  },
);

const make = Effect.fn("serverRuntimeStartup.make")(function* (options?: StartupOptions) {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const keybindings = yield* Keybindings.Keybindings;
  const legacyV1ThreadImporter = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
  const providerRuntimeRecovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const milestones = yield* OrchestrationMilestones.OrchestrationMilestones;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const devices = yield* DeviceService.DeviceService;
  const agentAwarenessRelay = yield* AgentAwarenessRelay.AgentAwarenessRelay;
  const lifecycleEvents = yield* ServerLifecycleEvents.ServerLifecycleEvents;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const random = yield* SecureRandom.SecureRandom;
  const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;
  const healthTelemetry = yield* Effect.serviceOption(HealthTelemetry.HealthTelemetry);

  const commandGate = yield* makeCommandGate;
  const httpListening = yield* Deferred.make<void>();
  const effectWorkerFiber = yield* Ref.make<Fiber.Fiber<void, never> | null>(null);

  const parkedWork = yield* ParkedWork;

  // Detached, so closing the layers it outlives cannot cancel it. runMain exits the process
  // as soon as shutdown finishes, so it never fires after a shutdown that ends in time.
  const armBackstop = Effect.gen(function* () {
    const backstop = options?.shutdownBackstop;
    if (backstop === undefined) return;
    yield* Effect.sleep(backstop).pipe(
      Effect.andThen(
        Effect.logWarning("Shutdown: still running after restart intent was saved; exiting", {
          backstopMs: Duration.toMillis(backstop),
        }),
      ),
      Effect.andThen(Effect.sync(() => process.exit(130))),
      Effect.forkDetach,
    );
  });
  const shutdown = yield* Effect.cached(
    Effect.gen(function* () {
      const startedAt = yield* Clock.currentTimeMillis;
      yield* Effect.logInfo("Shutdown: started");
      yield* commandGate.failCommandReady(
        new ServerRuntimeStartupError({
          mode: serverConfig.mode,
          host: serverConfig.host ?? null,
          port: serverConfig.port,
          cause: "Server runtime is shutting down.",
        }),
      );
      yield* shutdownRuntime({
        parkedWork,
        workerFiberRef: effectWorkerFiber,
        prepareForShutdown: providerRuntimeRecovery.prepareForShutdown,
        afterIntent: armBackstop,
        shutdownSessions: providerSessions.shutdown.pipe(
          Effect.ensuring(
            devices.stopLocalHelpers.pipe(
              Effect.withSpan("server.shutdown.deviceHelpers"),
              Effect.ignoreCause({ log: true }),
            ),
          ),
        ),
      });
      yield* Effect.logInfo("Shutdown: runtime stopped", {
        durationMs: (yield* Clock.currentTimeMillis) - startedAt,
      });
    }).pipe(
      Effect.withSpan("server.shutdown"),
      Effect.catchCause((cause) =>
        Effect.logWarning("V2 orchestration shutdown failed", {
          cause: Cause.pretty(cause),
        }),
      ),
    ),
  );
  yield* Effect.addFinalizer(() => shutdown);

  const startup = Effect.gen(function* () {
    yield* Effect.logDebug("startup phase: starting keybindings runtime");
    yield* runStartupPhase(
      "keybindings.start",
      keybindings.start.pipe(
        Effect.catch((error) =>
          Effect.logWarning("failed to start keybindings runtime", {
            path: error.configPath,
            detail: error.detail,
            cause: error.cause,
          }),
        ),
      ),
    );

    yield* Effect.logDebug("startup phase: starting server settings runtime");
    yield* runStartupPhase(
      "settings.start",
      serverSettings.start.pipe(
        Effect.catch((error) =>
          Effect.logWarning("failed to start server settings runtime", {
            path: error.settingsPath,
            operation: error.operation,
            providerInstanceId: error.providerInstanceId,
            environmentVariable: error.environmentVariable,
            cause: error.cause,
          }),
        ),
      ),
    );

    const welcomeBase = yield* resolveWelcomeBase;
    const environment = yield* serverEnvironment.getDescriptor;
    const legacyMigrationThreadCount = yield* legacyV1ThreadImporter.pendingThreadCount;
    if (legacyMigrationThreadCount > 0) {
      yield* lifecycleEvents.publish({
        version: 1,
        type: "legacyThreadMigration",
        payload: {
          status: "running",
          totalThreadCount: legacyMigrationThreadCount,
        },
      });
    }
    const { recovery, bootstrap: bootstrapTargets } = yield* runOrderedV2StartupPhases({
      importLegacyShells: runStartupPhase(
        "orchestration-v2.legacy-v1.import-shells",
        legacyV1ThreadImporter.reconcileShells.pipe(
          Effect.tap((summary) =>
            summary.importedThreadCount === 0
              ? Effect.void
              : Effect.logInfo("Imported legacy v1 thread shells", summary),
          ),
        ),
      ),
      recover: runStartupPhase("orchestration-v2.recovery", providerRuntimeRecovery.recover),
      recoverDelegatedTasks: runStartupPhase(
        "orchestration-v2.delegated-tasks.recover",
        orchestrator.recoverDelegatedTasks,
      ),
      // Recovery can rebind a thread to the folder it was launched with, and the worker starts turns.
      startEffectWorker: runStartupPhase(
        "projects.relocate-scratch",
        managedFolders.relocateScratchProject,
      ).pipe(
        Effect.andThen(
          runStartupPhase(
            "orchestration-v2.effect-worker.start",
            startEffectWorkerWithRelay({
              runWorker: EffectWorker.runDaemon,
              startRelay: agentAwarenessRelay.start(),
              workerFiberRef: effectWorkerFiber,
            }),
          ),
        ),
      ),
      autoBootstrap: (serverConfig.autoBootstrapProjectFromCwd
        ? runStartupPhase(
            "welcome.autobootstrap",
            resolveAutoBootstrapWelcomeTargets.pipe(
              Effect.provideService(SecureRandom.SecureRandom, random),
            ),
          )
        : Effect.succeed({})
      ).pipe(Effect.map((targets): AutoBootstrapWelcomeTargets => targets)),
    });
    yield* Effect.logInfo("V2 orchestration recovery completed", recovery);
    // Reads alongside the phases below; joined before activation lets commands in.
    const milestonesStarted = yield* Effect.forkScoped(
      runStartupPhase("milestones.start", milestones.start()),
    );
    // Runs after activation: the status check fetches every enabled project's
    // remote, and awaiting it here held command readiness for that long.
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    const automaticFetchInterval = yield* VcsAutomaticFetchInterval;
    const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
    const autoPullRoots: AutoPullPacing["roots"] = new Map();
    const autoPullEnabledProjects = Effect.gen(function* () {
      const projects = yield* projectStore.listShells();
      const settings = yield* serverSettings.getSettings;
      const interval = yield* automaticFetchInterval;
      yield* autoPullProjects(projects, settings, {
        interval: Duration.isZero(interval) ? DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL : interval,
        roots: autoPullRoots,
      });
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Failed to load projects for automatic pull", { cause }),
      ),
    );
    // Status subscriptions only poll roots someone views, so unviewed roots are pulled here.
    const autoPullOnFetchInterval = Effect.gen(function* () {
      const interval = yield* automaticFetchInterval;
      yield* Effect.sleep(
        Duration.isZero(interval) ? DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL : interval,
      );
      if (!Duration.isZero(interval) && (yield* backgroundPolicy.shouldRunHostWork)) {
        yield* autoPullEnabledProjects;
      }
    }).pipe(Effect.forever);
    yield* runStartupPhase("projects.auto-pull", autoPullEnabledProjects).pipe(
      Effect.andThen(autoPullOnFetchInterval),
      forkParked,
    );

    const importPendingTranscripts = legacyV1ThreadImporter.importPendingTranscripts.pipe(
      Effect.tap((summary) =>
        summary.importedThreadCount === 0
          ? Effect.void
          : Effect.logInfo("Hydrated legacy v1 thread transcripts", summary),
      ),
    );
    yield* (
      legacyMigrationThreadCount > 0
        ? importPendingTranscripts.pipe(
            Effect.tap(() =>
              lifecycleEvents.publish({
                version: 1,
                type: "legacyThreadMigration",
                payload: {
                  status: "complete",
                  totalThreadCount: legacyMigrationThreadCount,
                },
              }),
            ),
          )
        : importPendingTranscripts
    ).pipe(forkParked);

    yield* forkParked(
      Effect.gen(function* () {
        yield* Effect.logDebug("startup phase: recording startup heartbeat");
        yield* recordStartupHeartbeat.pipe(
          Effect.withSpan("server.startup.heartbeat.record", {
            attributes: { "startup.phase": "heartbeat.record" },
          }),
          Effect.ignoreCause({ log: true }),
        );
        if (serverConfig.startupPresentation === "headless") {
          yield* Effect.logDebug("startup phase: headless access info");
          const output = yield* headlessServeOutput({
            serviceManaged: launcher.managed,
            ...(options?.awaitTailscaleServePublished
              ? { awaitTailscaleServePublished: options.awaitTailscaleServePublished }
              : {}),
          });
          yield* runStartupPhase("headless.output", Console.log(output));
        } else {
          yield* Effect.logDebug("startup phase: browser open check");
          yield* openStartupBrowser;
        }
      }),
    );

    yield* Effect.logDebug("startup phase: waiting for http listener");
    yield* runStartupPhase("http.wait", Deferred.await(httpListening));
    yield* runStartupPhase("auxiliary-roots.parked", options?.awaitAuxiliaryParked ?? Effect.void);

    const updateOutcome = yield* launcher.prepareTrial({ baseDir: serverConfig.baseDir });
    if (updateOutcome !== undefined && Option.isSome(healthTelemetry)) {
      yield* healthTelemetry.value.updateSettled(updateOutcome);
    }

    yield* Effect.logDebug("startup phase: publishing welcome event", {
      environmentId: environment.environmentId,
      cwd: welcomeBase.cwd,
      projectName: welcomeBase.projectName,
      bootstrapProjectId: bootstrapTargets.bootstrapProjectId,
      bootstrapThreadId: bootstrapTargets.bootstrapThreadId,
    });
    yield* runStartupPhase(
      "welcome.publish",
      lifecycleEvents.publish({
        version: 1,
        type: "welcome",
        payload: {
          environment,
          ...welcomeBase,
          ...bootstrapTargets,
        },
      }),
    );

    yield* Fiber.join(milestonesStarted);
    yield* options?.activate ?? Effect.void;
    yield* Effect.logDebug("Accepting commands");
    yield* commandGate.signalCommandReady;
    yield* Effect.logDebug("startup phase: publishing ready event");
    yield* runStartupPhase(
      "ready.publish",
      lifecycleEvents.publish({
        version: 1,
        type: "ready",
        payload: {
          at: DateTime.formatIso(yield* DateTime.now),
          environment,
          ...(updateOutcome === undefined ? {} : { updateOutcome }),
        },
      }),
    );
    yield* Effect.logDebug("startup phase: complete");
    yield* flushCompileCache;
  }).pipe(
    Effect.withSpan("server.startup", {
      kind: "server",
      root: true,
      attributes: {
        "server.mode": serverConfig.mode,
        "server.port": serverConfig.port,
        "server.host": serverConfig.host ?? "default",
      },
    }),
  );

  yield* Effect.forkScoped(
    Effect.exit(startup).pipe(
      Effect.flatMap((startupExit) => {
        if (Exit.isSuccess(startupExit)) return Effect.void;
        const error = new ServerRuntimeStartupError({
          mode: serverConfig.mode,
          host: serverConfig.host ?? null,
          port: serverConfig.port,
          cause: startupExit.cause,
        });
        return Effect.logError("server runtime startup failed", {
          cause: Cause.pretty(startupExit.cause),
        }).pipe(
          Effect.andThen(commandGate.failCommandReady(error)),
          Effect.andThen(options?.abort?.(error) ?? Effect.void),
        );
      }),
    ),
  );

  return {
    awaitCommandReady: commandGate.awaitCommandReady,
    markHttpListening: Deferred.succeed(httpListening, undefined),
    enqueueCommand: commandGate.enqueueCommand,
    shutdown,
  } satisfies ServerRuntimeStartup["Service"];
});

export const layerWithOptions = (options?: StartupOptions) =>
  Layer.effect(ServerRuntimeStartup, make(options));
