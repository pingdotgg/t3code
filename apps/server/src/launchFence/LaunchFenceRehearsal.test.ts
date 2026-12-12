import * as NodeEvents from "node:events";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The launcher uses the Node spawn interface directly.
import type * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthSessionId,
  ChatAttachmentId,
  CommandId,
  EnvironmentHttpApi,
  EnvironmentId,
  GuestMessageId,
  GuestShareId,
  ScheduledTaskWebhookDeliveryId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ScheduledTaskId,
  type ServerProvider,
  ThreadId,
  type OrchestrationV2Run,
  type ScheduledTaskUpsertInput,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import { HttpClient, HttpClientResponse, HttpRouter, HttpServer } from "effect/http";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { vi } from "vite-plus/test";

import { createPendingAttachmentId } from "../attachmentStore.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../auth/http.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import { repointLauncher } from "../cli/update.ts";
import * as BootService from "../cloud/bootService.ts";
import {
  pinnedRuntimePaths,
  posixLauncherScript,
  prunePinnedRuntimes,
} from "../cloud/pinnedRuntime.ts";
import * as ServerSelfUpdate from "../cloud/selfUpdate.ts";
import * as ServiceLauncherClient from "../cloud/serviceLauncherClient.ts";
import {
  SERVICE_LAUNCHER_CONTEXT_ENV,
  SERVICE_LAUNCHER_PROTOCOL,
  type ServiceLauncherParentMessage,
} from "../cloud/serviceProtocol.ts";
import * as ServerConfig from "../config.ts";
import * as DesktopAppUpdate from "../desktopUpdate/DesktopAppUpdate.ts";
import * as DispatchPairActions from "../dispatchPair/DispatchPairActions.ts";
import * as DispatchPairBridge from "../dispatchPair/DispatchPairBridge.ts";
import * as DispatchPairStore from "../dispatchPair/DispatchPairStore.ts";
import * as DispatchPairState from "../dispatchPair/DispatchPairState.ts";
import * as IntentExecutor from "../dispatchPair/IntentExecutor.ts";
import {
  DpPairIntent,
  type DpPairIntentsDocument,
  type DpPairReceipt,
} from "../dispatchPair/dpPairCli.ts";
import * as RestartGuard from "../dispatchPair/RestartGuard.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as OrchestratorMcp from "../mcp/OrchestratorMcpService.ts";
import * as ProjectHandlers from "../mcp/toolkits/project/handlers.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as HandoffImport from "../peer/handoff/HandoffImport.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecovery from "../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ThreadImport from "../orchestration-v2/ThreadImportService.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import { layerNoTaskFolders } from "../orchestration-v2/ProviderTurnStartService.testkit.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as DecisionAnswerFlow from "../pluginCards/core/decisionAnswerFlow.ts";
import { PluginThreadIndex } from "../pluginCards/core/PluginThreadIndex.ts";
import type { DispatchDecisionRecord } from "../pluginCards/dispatch/decisionRecord.ts";
import {
  decisionCardId,
  type DispatchDecisionSource,
} from "../pluginCards/dispatch/decisionSource.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as Repositories from "../sourceControl/SourceControlRepositoryService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import { Launcher, readServiceState, writeServiceState } from "../serviceLauncher.ts";
import * as ActivationGuard from "./ActivationGuard.ts";
import * as FenceReleaseRecovery from "./FenceReleaseRecovery.ts";
import * as LaunchFence from "./LaunchFence.ts";
import * as LaunchFenceStatusHttp from "./LaunchFenceStatusHttp.ts";

const epoch = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-10T12:00:00Z"));
const account = "scratch";
const environmentId = EnvironmentId.make("environment:rehearsal");
const projectId = ProjectId.make("project:rehearsal");
const threadId = ThreadId.make("thread:rehearsal");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const claudeInstance = ProviderInstanceId.make("claudeAgent");
const claudeDriver = ProviderDriverKind.make("claudeAgent");
const modelSelection = { instanceId, model: "gpt-5.4" };
const refusedLaunch = "This account is paused for an update. Try again after the update finishes.";
const oldVersion = "1.0.0";
const targetVersion = "1.1.0";
const target = { targetVersion, force: true };

const createThread = (id = threadId) =>
  ({
    type: "thread.create",
    commandId: CommandId.make(`create:${id}`),
    threadId: id,
    projectId,
    title: "Rehearsal",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  }) as const;

const send = (text: string, id = threadId) =>
  ({
    type: "message.dispatch",
    commandId: CommandId.make(`send:${text}`),
    threadId: id,
    messageId: MessageId.make(`message:${text}`),
    text,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  }) as const;

const codexProvider = {
  instanceId,
  driver,
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-10T12:00:00Z",
  models: [
    { slug: modelSelection.model, name: modelSelection.model, isCustom: false, capabilities: null },
  ],
  slashCommands: [],
  skills: [],
} as const satisfies ServerProvider;
const claudeProvider = {
  ...codexProvider,
  instanceId: claudeInstance,
  driver: claudeDriver,
  models: [
    {
      slug: "claude-sonnet-5-5",
      name: "Sonnet",
      aliases: ["sonnet"],
      isCustom: false,
      capabilities: null,
    },
  ],
} as const satisfies ServerProvider;

const recordingAdapter = (
  starts: string[],
  instanceId = modelSelection.instanceId,
  driver = codexProvider.driver,
): ProviderAdapter.ProviderAdapterV2["Service"] => ({
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: (input) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      return {
        instanceId,
        driver,
        providerSessionId: input.providerSessionId,
        providerSession: {
          id: input.providerSessionId,
          driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: input.runtimePolicy.cwd ?? "/workspace",
          model: input.modelSelection.model,
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
        events: Stream.never,
        ensureThread: (inputThread) =>
          Effect.succeed({
            id: ProviderThreadId.make(`provider:${inputThread.threadId}`),
            driver,
            providerInstanceId: instanceId,
            providerSessionId: input.providerSessionId,
            appThreadId: inputThread.threadId,
            ownerNodeId: null,
            nativeThreadRef: {
              driver,
              nativeId: inputThread.threadId,
              strength: "strong",
            },
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          }),
        resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
        startTurn: ({ runId }) => Effect.sync(() => void starts.push(runId)),
        steerTurn: () => Effect.die("Unexpected steer"),
        interruptTurn: () => Effect.die("Unexpected interrupt"),
        respondToRuntimeRequest: () => Effect.die("Unexpected response"),
        readThreadSnapshot: () => Effect.die("Unexpected snapshot"),
        rollbackThread: () => Effect.die("Unexpected rollback"),
        forkThread: () => Effect.die("Unexpected fork"),
      };
    }),
});

type FenceState = "open" | "closed" | "stale" | "unreadable";
const invalidFences = [
  { state: "open", message: "no fence is held" },
  { state: "stale", message: "the fence has expired" },
  { state: "unreadable", message: "the fence record cannot be read" },
] as const;

const makeProfile = Effect.fn("rehearsal.profile")(function* () {
  yield* TestClock.setTime(epoch);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "rucode-launch-rehearsal-" });
  const baseDir = path.join(root, "profile");
  const fenceDir = path.join(root, "operator");
  yield* fs.makeDirectory(fenceDir);
  yield* fs.makeDirectory(baseDir);
  const env = {
    HOME: root,
    DP_FENCE_DIR: fenceDir,
    DP_FENCE_ACCOUNT: account,
    T3CODE_LAUNCH_FENCE_ENFORCE: "true",
  };
  const fencePath = path.join(fenceDir, `${account}.json`);
  const setFence = (state: FenceState) =>
    state === "open"
      ? fs.remove(fencePath, { force: true })
      : fs.writeFileString(
          fencePath,
          state === "unreadable"
            ? "{"
            : JSON.stringify({
                v: 1,
                account,
                id: "rehearsal",
                operator: "operator",
                reason: "Rehearse update",
                closed_at: "2026-12-10T11:00:00Z",
                expires_at: state === "stale" ? "2026-12-10T12:00:00Z" : "2099-01-01T00:00:00Z",
                token_sha256: "a".repeat(64),
              }),
        );
  const config = yield* ServerConfig.ServerConfig.pipe(
    Effect.provide(ServerConfig.layerTest(root, baseDir)),
  );
  const writeRuntime = Effect.fnUntraced(function* (version: string) {
    const paths = pinnedRuntimePaths(path, baseDir, version, "linux");
    yield* fs.makeDirectory(path.dirname(paths.entryPath), { recursive: true });
    yield* fs.writeFileString(paths.entryPath, "#!/bin/sh\n");
    yield* fs.writeFileString(paths.sentinelPath, `${version}\n`);
    return paths;
  });
  const database = SqlitePersistence.layerFromPath(config.dbPath).pipe(
    Layer.provide(NodeServices.layer),
  );
  const fence = LaunchFence.layer.pipe(Layer.provide(Layer.succeed(HostProcess.Environment, env)));
  return { fs, path, root, baseDir, env, config, setFence, writeRuntime, database, fence };
});

type Profile = Effect.Success<ReturnType<typeof makeProfile>> & { readonly starts: string[] };
const withProfile = Effect.fnUntraced(function* <A, E, R>(
  test: (profile: Profile) => Effect.Effect<A, E, R>,
) {
  const profile = yield* makeProfile();
  const starts: string[] = [];
  const registry = ProviderAdapterRegistry.layerFromAdapters([
    recordingAdapter(starts),
    recordingAdapter(starts, claudeInstance, claudeDriver),
  ]);
  const replay = ProviderReplayHarness.layerWithRegistry(
    { name: "launch-fence-rehearsal" },
    registry,
    {
      databaseLayer: profile.database,
      runEffectWorker: false,
      continueThreadsAfterServerUpdate: true,
    },
  ).pipe(Layer.provide(profile.fence));
  const stores = ProjectionStore.layer.pipe(
    Layer.provideMerge(Layer.merge(profile.database, NodeCrypto.layer)),
  );
  const guard = RestartGuard.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        stores,
        Layer.mock(DispatchPairState.DispatchPairState)({ latest: Effect.succeed(null) }),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(environmentId),
        }),
      ),
    ),
  );
  const dependencies = Layer.mergeAll(replay, registry, profile.fence, stores, guard);
  const launchPaths = layerLaunchPaths(profile).pipe(Layer.provideMerge(dependencies));
  return yield* test({ ...profile, starts }).pipe(Effect.provide(launchPaths));
});

const quietWork = {
  workingThreads: 0,
  runningParts: 0,
  queuedRuns: 0,
  owedWakes: 0,
  scheduledTasksDue: 0,
  pullRequestWatches: 0,
  heldRuns: 0,
  unreadable: false,
} satisfies RestartGuard.ProtectedWork;

const spanCompletions = Effect.fnUntraced(function* (name: string) {
  const completed = yield* Queue.unbounded<void>();
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      if (span.name === name) {
        const end = span.end.bind(span);
        span.end = (...args) => {
          end(...args);
          Queue.offerUnsafe(completed, undefined);
        };
      }
      return span;
    },
  });
  return { tracer, next: Queue.take(completed) };
});

const makeScheduler = Effect.fnUntraced(function* () {
  const workers = new Map<string, Effect.Effect<void>>();
  const services = yield* Layer.build(
    ScheduledTasks.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeCrypto.layer,
          ManagedPolicy.layerTest(),
          Layer.succeed(Scheduler.Scheduler, {
            register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
              Effect.context<R>().pipe(
                Effect.map((context) => {
                  workers.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
                }),
              ),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
        ),
      ),
    ),
  );
  const scheduled = yield* ScheduledTasks.ScheduledTaskService.pipe(
    Effect.provideContext(services),
  );
  return {
    scheduled,
    tick: workers.get("scheduled-tasks")!,
    tickWebhooks: workers.get("webhook-coalescing")!,
  };
});

const taskInput = {
  id: ScheduledTaskId.make("rehearsal-task"),
  title: "Run the rehearsal task",
  prompt: "Run the rehearsal task",
  enabled: true,
  schedule: { type: "once", runAt: "2026-12-10T12:00:05.000Z" },
  projectId,
  workspaceStrategy: { type: "root" },
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  threadMode: "new_thread",
} as const satisfies ScheduledTaskUpsertInput;

const writeRun = Effect.fnUntraced(function* (run: OrchestrationV2Run, label: string) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  yield* projections.apply({
    id: EventId.make(`event:${label}`),
    type: "run.updated",
    threadId: run.threadId,
    runId: run.id,
    occurredAt: yield* DateTime.now,
    payload: run,
  });
});

const prepareRunFixture = Effect.fnUntraced(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch(createThread());
  yield* orchestrator.dispatch({
    ...send("Owed work"),
    dispatchMode: {
      type: "defer_start",
      workspaceStrategy: { type: "existing_worktree", worktreePath: "/workspace", branch: "test" },
    },
  });
  const {
    runs: [run],
    turnItems,
  } = yield* orchestrator.getThreadProjection(threadId);
  const now = yield* DateTime.now;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  for (const item of turnItems) {
    if (item.type !== "command_execution") continue;
    yield* projections.apply({
      id: EventId.make("event:preparation-finished"),
      type: "turn-item.updated",
      threadId,
      runId: run!.id,
      occurredAt: now,
      payload: { ...item, status: "completed", completedAt: now, updatedAt: now },
    });
  }
  yield* writeRun({ ...run!, status: "cancelled", startedAt: now, completedAt: now }, "quiet");
  return run!;
});

const runRecords = Orchestrator.OrchestratorV2.use((orchestrator) =>
  orchestrator.getThreadRecords(threadId, ["runs"]),
).pipe(Effect.map(({ runs }) => runs));

const processResult = (stdout = "", code = 0) => ({
  stdout,
  stderr: "",
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const makeServerUpdate = Effect.fnUntraced(function* (profile: Profile, supportsQuietCheck = true) {
  const operations: string[] = [];
  const bytes = new TextEncoder().encode("scratch runtime archive");
  const digest = yield* Effect.promise(() => crypto.subtle.digest("SHA-256", bytes));
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
  const service = yield* ServerSelfUpdate.make().pipe(
    Effect.provide(
      Layer.mergeAll(
        ServerConfig.layer(profile.config),
        ManagedPolicy.layerTest(),
        Layer.succeed(HostProcess.Platform, "linux"),
        Layer.succeed(HostProcess.Architecture, "x64"),
        Layer.succeed(HostProcess.HomeDirectory, profile.root),
        Layer.succeed(HostProcess.Environment, {
          ...profile.env,
          [SERVICE_LAUNCHER_CONTEXT_ENV]: JSON.stringify({
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            childVersion: "1.0.0",
            supportsQuietCheck,
          }),
        }),
        Layer.mock(DesktopAppUpdate.DesktopAppUpdate)({ available: false }),
        Layer.mock(ServiceLauncherClient.ServiceLauncherClient)({
          managed: true,
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          requestUpdate: () =>
            Effect.sync(() => {
              operations.push("handoff");
              return "rehearsal-update";
            }),
        }),
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
              if (request.url.endsWith("/SHA256SUMS")) {
                operations.push("checksum");
                return HttpClientResponse.fromWeb(
                  request,
                  new Response(`${hex}  t3-1.1.0-linux-x64.tar.gz\n`),
                );
              }
              operations.push("download");
              return HttpClientResponse.fromWeb(request, new Response(bytes));
            }),
          ),
        ),
        Layer.succeed(ProcessRunner.ProcessRunner, {
          run: Effect.fnUntraced(function* (input) {
            if (input.command === "busctl") return processResult("", 1);
            if (input.command === "tar") {
              operations.push("extract");
              const destination = input.args[input.args.indexOf("-C") + 1]!;
              yield* profile.fs
                .writeFileString(profile.path.join(destination, "t3"), "#!/bin/sh\n")
                .pipe(Effect.orDie);
              return processResult();
            }
            if (input.args.includes("--launcher-protocol")) {
              operations.push("preflight");
              return processResult(
                JSON.stringify({
                  status: "ready",
                  version: targetVersion,
                  launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
                }),
              );
            }
            return yield* Effect.die(
              `Unexpected update process: ${input.command} ${input.args.join(" ")}`,
            );
          }),
        }),
      ),
    ),
  );
  return { service, operations };
});

const prepareDesktop = Effect.fnUntraced(function* <E>(
  profile: Profile,
  beforeCommitCheck: Effect.Effect<void, E>,
) {
  const requested = yield* Deferred.make<string>();
  const committed: string[] = [];
  let prepared = false;
  const state = {
    enabled: true,
    status: "downloaded",
    channel: "latest",
    currentVersion: oldVersion,
    hostArch: "x64",
    appArch: "x64",
    runningUnderArm64Translation: false,
    availableVersion: targetVersion,
    downloadedVersion: targetVersion,
    releaseNotes: [],
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
    omittedReleaseCount: 0,
  } as const;
  const changes = Stream.unwrap(
    Deferred.await(requested).pipe(
      Effect.map((requestId) => {
        const report = { version: 1, type: "desktopUpdateStatus", requestId, state } as const;
        return Stream.make(
          { ...report, outcome: "ready-to-install" } as const,
          { ...report, outcome: "failed", reason: "Scratch desktop received the commit" } as const,
        );
      }),
    ),
  );
  const desktop = yield* DesktopAppUpdate.make().pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeCrypto.layer,
        ServerConfig.layer({ ...profile.config, mode: "desktop", desktopTelemetryControlFd: 5 }),
        DesktopTelemetryReceiver.layerTest({
          requestDesktopUpdate: (requestId) =>
            Deferred.succeed(requested, requestId).pipe(Effect.asVoid),
          commitDesktopUpdate: (requestId) => Effect.sync(() => void committed.push(requestId)),
          desktopUpdates: Effect.suspend(() =>
            prepared ? beforeCommitCheck.pipe(Effect.orDie) : Effect.void,
          ).pipe(Effect.as({ latest: Option.none(), changes })),
        }),
      ),
    ),
  );
  const result = yield* desktop.run(() => Effect.void);
  const token = yield* Deferred.await(requested);
  expect(result).toEqual({ targetVersion, method: "desktop-app", desktopUpdateToken: token });
  prepared = true;
  return { commit: desktop.commit(token), committed, token };
});

const makeBootService = Effect.fnUntraced(function* (profile: Profile) {
  const { path, baseDir, root } = profile;
  const commands: string[] = [];
  const manager = path.join(root, ".config", "systemd", "user");
  const configProvider = ConfigProvider.fromEnv({ env: { ...profile.env, PATH: "/usr/bin" } });
  const runner = ProcessRunner.ProcessRunner.of({
    run: (input) =>
      Effect.sync(() => {
        commands.push(`${input.command} ${input.args.join(" ")}`);
        if (input.command === "busctl") {
          return processResult(JSON.stringify({ type: "as", data: [manager] }));
        }
        if (input.command === "loginctl" && input.args[0] === "show-user") {
          return processResult(input.args.includes("--property=Name") ? "operator\n" : "yes\n");
        }
        if (input.args.includes("--version")) {
          return processResult(
            `t3 v${input.command.includes(targetVersion) ? targetVersion : oldVersion}\n`,
          );
        }
        if (input.args.includes("is-enabled")) return processResult("enabled\n");
        return processResult();
      }),
  });
  const make = (cliVersion: string) =>
    BootService.make({
      baseDir,
      logsDir: profile.config.logsDir,
      cliVersion,
      host: { execPath: "/usr/bin/t3" },
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ConfigProvider.layer(configProvider),
          Layer.succeed(HostProcess.Platform, "linux"),
          Layer.succeed(HostProcess.Architecture, "x64"),
          Layer.succeed(HostProcess.UserId, 501),
          Layer.succeed(ProcessRunner.ProcessRunner, runner),
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("Unexpected service download")),
          ),
        ),
      ),
    );
  yield* profile.writeRuntime(oldVersion);
  yield* profile.writeRuntime(targetVersion);
  const service = yield* make(oldVersion);
  const { unitPath } = yield* service.install();
  const guarded = yield* make(targetVersion).pipe(Effect.provide(ActivationGuard.layerInProcess));
  const statePath = path.join(baseDir, "runtime", "service-state.json");
  const selection = Effect.promise(() => readServiceState(statePath));
  return { guarded, commands, unitPath, selection };
});

interface ServiceActivationCase {
  readonly name: string;
  readonly action: (
    service: BootService.BootService["Service"],
    commands: string[],
  ) => Effect.Effect<void, BootService.BootServiceError>;
  readonly nextVersion: string;
  readonly command?: string;
}

const bootPaths: ReadonlyArray<ServiceActivationCase> = [
  {
    name: "service install (including t3 up)",
    action: (service: BootService.BootService["Service"]) => service.install().pipe(Effect.asVoid),
    nextVersion: targetVersion,
  },
  {
    name: "service restart",
    action: (service: BootService.BootService["Service"]) => service.restart.pipe(Effect.asVoid),
    nextVersion: oldVersion,
  },
  {
    name: "service update and web service publication",
    action: (service: BootService.BootService["Service"]) =>
      service.install({ start: false, enable: true, allowWithoutLinger: true }).pipe(Effect.asVoid),
    nextVersion: targetVersion,
  },
];

const serviceActivationCases: ReadonlyArray<ServiceActivationCase> = [
  ...bootPaths,
  {
    name: "web service start after the serving process exits",
    action: (service: BootService.BootService["Service"]) => service.startAfterExit(1234),
    nextVersion: oldVersion,
    command: "while kill -0 1234",
  },
  {
    name: "local CLI maintenance restart",
    action: (service: BootService.BootService["Service"], commands: string[]) =>
      service.withStopped(Effect.sync(() => void commands.push("maintenance operation"))),
    nextVersion: oldVersion,
    command: "maintenance operation",
  },
];

const launcherSpawn = vi.hoisted(() => ({
  current: undefined as typeof NodeChildProcess.spawn | undefined,
}));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeChildProcess>();
  const spawn = (...args: Parameters<typeof actual.spawn>) => {
    if (args[2]?.env?.[SERVICE_LAUNCHER_CONTEXT_ENV] !== undefined) {
      if (launcherSpawn.current === undefined) throw new Error("Unexpected server child");
      return launcherSpawn.current(...args);
    }
    return actual.spawn(...args);
  };
  return { ...actual, spawn: spawn as typeof actual.spawn };
});

class LauncherChild extends NodeEvents.EventEmitter {
  readonly parentMessages: Queue.Queue<ServiceLauncherParentMessage>;
  readonly env: NodeJS.ProcessEnv;
  readonly stdout = null;
  readonly stderr = null;
  exitCode: number | null = null;
  signalCode = null;
  connected = true;
  readonly ready = Promise.withResolvers<void>();

  constructor(env: NodeJS.ProcessEnv, parentMessages: Queue.Queue<ServiceLauncherParentMessage>) {
    super();
    this.env = env;
    this.parentMessages = parentMessages;
    this.on("newListener", (event) => {
      if (event === "exit") this.ready.resolve();
    });
  }

  kill() {
    this.connected = false;
    this.exitCode = 0;
    this.emit("exit", 0, null);
    this.emit("disconnect");
    return true;
  }

  send(message: ServiceLauncherParentMessage, callback: (error: Error | null) => void) {
    Queue.offerUnsafe(this.parentMessages, message);
    callback(null);
    if (message.type === "stop") this.kill();
    return true;
  }
}

const makeLauncher = Effect.fnUntraced(function* (profile: Profile) {
  const guard = yield* RestartGuard.RestartGuard;
  yield* profile.writeRuntime(oldVersion);
  yield* profile.writeRuntime(targetVersion);
  const statePath = profile.path.join(profile.baseDir, "runtime", "service-state.json");
  const initialState = { protocol: SERVICE_LAUNCHER_PROTOCOL, activeVersion: oldVersion };
  yield* Effect.promise(() => writeServiceState(statePath, initialState));

  const children = yield* Queue.unbounded<LauncherChild>();
  const messages = yield* Queue.unbounded<ServiceLauncherParentMessage>();
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      vi.useFakeTimers({ now: epoch, toFake: ["Date", "setTimeout", "clearTimeout"] });
      launcherSpawn.current = ((
        _command: string,
        _arguments: readonly string[],
        options: NodeChildProcess.SpawnOptions,
      ) => {
        const child = new LauncherChild(options.env ?? {}, messages);
        Queue.offerUnsafe(children, child);
        queueMicrotask(() => child.emit("spawn"));
        return child;
      }) as unknown as typeof NodeChildProcess.spawn;
    }),
    () =>
      Effect.sync(() => {
        launcherSpawn.current = undefined;
        vi.useRealTimers();
      }),
  );
  const launcher = new Launcher(profile.baseDir, initialState, {
    environment: profile.env,
    backupSpaceProbe: { canClone: async () => false, readFreeBytes: async () => 1024 ** 3 },
    stopChildOverIpc: true,
  });
  const running = launcher.run();
  void running.catch((error: unknown) => Queue.failCauseUnsafe(messages, Cause.die(error)));
  yield* Effect.addFinalizer(() => Effect.promise(() => launcher.stop("SIGTERM")));
  const active = yield* Queue.take(children);
  yield* Effect.promise(() => active.ready.promise);

  const listening = yield* Deferred.make<void>();
  const parentMessages = new NodeEvents.EventEmitter();
  const host = {
    connected: true,
    env: active.env,
    on: (name: "message" | "disconnect", listener: (...args: ReadonlyArray<unknown>) => void) => {
      parentMessages.on(name, listener);
      if (name === "message") Deferred.doneUnsafe(listening, Effect.void);
    },
    off: (name: "message" | "disconnect", listener: (...args: ReadonlyArray<unknown>) => void) => {
      parentMessages.off(name, listener);
    },
    send: (message: unknown, callback?: (error: Error | null) => void) => {
      active.emit("message", message);
      callback?.(null);
      return true;
    },
  };
  yield* ServiceLauncherClient.respondToServiceLauncherUpdates({
    currentVersion: oldVersion,
    checkQuiet: () => guard.protectedWork.pipe(Effect.map(RestartGuard.isQuiet)),
  }).pipe(
    Effect.provideService(ServiceLauncherClient.ServiceLauncherHostProcess, host),
    Effect.provideService(HostProcess.Environment, active.env),
    Effect.forkScoped,
  );
  yield* Deferred.await(listening);

  const request = Effect.sync(() =>
    active.emit("message", {
      type: "request-update",
      targetVersion,
      dbPath: profile.config.dbPath,
    }),
  ).pipe(Effect.andThen(Queue.take(messages)));
  const handoff = Effect.promise(() => vi.advanceTimersByTimeAsync(2_000)).pipe(
    Effect.andThen(Queue.take(messages)),
  );
  const report = (message: ServiceLauncherParentMessage) =>
    Effect.sync(() => parentMessages.emit("message", message));

  return {
    active,
    request,
    handoff,
    report,
    nextMessage: Queue.take(messages),
    nextChild: Queue.take(children),
    selection: Effect.promise(() => readServiceState(statePath)),
  };
});

const workCases = [
  { kind: "wake", counts: { owedWakes: 1 }, reason: "owed wakes 1" },
  { kind: "due task", counts: { scheduledTasksDue: 1 }, reason: "due scheduled tasks 1" },
  { kind: "queued run", counts: { queuedRuns: 1 }, reason: "queued runs 1" },
  { kind: "usage-limit hold", counts: { queuedRuns: 1, heldRuns: 1 }, reason: "held runs 1" },
] as const;

const prepareWork = Effect.fnUntraced(function* (
  profile: Profile,
  kind: (typeof workCases)[number]["kind"],
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  if (kind === "due task") {
    const { scheduled, tick } = yield* makeScheduler();
    yield* orchestrator.dispatch(createThread());
    yield* scheduled.registerRunHandler(taskInput.id, () =>
      orchestrator.dispatch(send(taskInput.prompt)).pipe(Effect.orDie, Effect.as({ threadId })),
    );
    return {
      arrive: scheduled
        .upsert(taskInput)
        .pipe(Effect.andThen(TestClock.adjust("5 seconds")), Effect.andThen(tick)),
      intact: Effect.gen(function* () {
        expect((yield* scheduled.list()).tasks).toMatchObject([
          {
            id: taskInput.id,
            nextRunAt: taskInput.schedule.runAt,
            runCount: 0,
            lastRunStatus: "never",
          },
        ]);
        expect(yield* runRecords).toEqual([]);
      }),
      recover: Effect.gen(function* () {
        yield* tick;
        yield* worker.drain();
        yield* tick;
        expect((yield* scheduled.list()).tasks).toMatchObject([
          { id: taskInput.id, runCount: 1, lastRunStatus: "succeeded", lastRunError: null },
        ]);
        const runs = yield* runRecords;
        expect(runs.map((run) => run.userMessageId)).toEqual([send(taskInput.prompt).messageId]);
        expect(profile.starts).toEqual([runs[0]!.id]);
      }),
    };
  }

  const run = yield* prepareRunFixture();
  if (kind === "wake") {
    const id = "effect:owed-restart-wake";
    const continuation = {
      id,
      threadId,
      commandId: CommandId.make("owed-wake"),
      request: { type: "provider-runtime.continue", sourceRunId: run.id },
    } as const;
    const followUps = runRecords.pipe(
      Effect.map((runs) => runs.filter((entry) => entry.restartContinuationOfRunId === run.id)),
    );
    return {
      arrive: outbox.enqueue([continuation]).pipe(Effect.andThen(worker.drain())),
      intact: Effect.gen(function* () {
        expect(Option.getOrThrow(yield* outbox.get(id))).toMatchObject({
          status: "pending",
          attemptCount: 0,
          completedAt: null,
          lastError: null,
          request: continuation.request,
        });
        expect(yield* followUps).toEqual([]);
      }),
      recover: Effect.gen(function* () {
        yield* TestClock.adjust("5 seconds");
        yield* worker.drain();
        expect(yield* worker.drain()).toBe(0);
        expect(Option.getOrThrow(yield* outbox.get(id))).toMatchObject({
          status: "succeeded",
          attemptCount: 1,
          lastError: null,
        });
        const runs = yield* followUps;
        expect(runs.map((entry) => entry.userMessageId)).toEqual([
          `message:restart-continuation:${run.id}`,
        ]);
        expect(profile.starts).toEqual([runs[0]!.id]);
      }),
    };
  }

  // This is a queue row committed by previously admitted work while the update was preparing.
  const queued = {
    ...run,
    status: "queued",
    startedAt: null,
    completedAt: null,
    queueHeld: kind === "usage-limit hold",
  } as const;
  const resume = {
    type: "queue.resume",
    commandId: CommandId.make("release-usage-limit-hold"),
    threadId,
  } as const;
  return {
    arrive: writeRun(queued, "late-queue").pipe(Effect.andThen(orchestrator.resumeQueuedRuns)),
    intact: Effect.gen(function* () {
      expect(yield* runRecords).toEqual([queued]);
      expect(profile.starts).toEqual([]);
    }),
    recover: Effect.gen(function* () {
      if (queued.queueHeld) {
        yield* TestClock.adjust("11 minutes");
        yield* orchestrator.resumeQueuedRuns;
        expect(yield* runRecords).toEqual([queued]);
        yield* orchestrator.dispatch(resume);
      }
      yield* orchestrator.resumeQueuedRuns;
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();
      expect((yield* runRecords).map(({ id, status }) => [id, status])).toEqual([
        [run.id, "running"],
      ]);
      expect(profile.starts).toEqual([run.id]);
    }),
  };
});

const boundaries = [
  { boundary: "server update RPC after preflight", kind: "rpc" },
  { boundary: "desktop commit after subscription", kind: "desktop" },
  { boundary: "launcher before stopping the child", kind: "launcher" },
  ...bootPaths.map((path) => ({ boundary: path.name, kind: "boot" as const, path })),
] as const;

it.layer(NodeServices.layer)("scratch launch fence interlocks", (it) => {
  it.effect.each(
    boundaries.flatMap((boundary) =>
      workCases.map((work) => ({ ...boundary, work, workKind: work.kind })),
    ),
  )("$boundary refuses a late $workKind and recovers the original work once", (trial) =>
    withProfile((profile) =>
      Effect.gen(function* () {
        const guard = yield* RestartGuard.RestartGuard;
        const work = yield* prepareWork(profile, trial.workKind);
        const setupBoot =
          trial.kind === "boot" && "path" in trial ? yield* makeBootService(profile) : undefined;
        yield* profile.setFence("closed");
        expect(yield* guard.protectedWork).toEqual(quietWork);
        const arrive = Effect.gen(function* () {
          yield* work.arrive;
          expect(yield* guard.protectedWork).toEqual({ ...quietWork, ...trial.work.counts });
          yield* work.intact;
        }).pipe(Effect.orDie);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const lateWork = arrive.pipe(
          Effect.provideService(Orchestrator.OrchestratorV2, orchestrator),
          Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
        );

        if (trial.kind === "rpc") {
          const { service, operations } = yield* makeServerUpdate(profile);
          const error = yield* service
            .update(target, (stage) => (stage === "installing" ? lateWork : Effect.void))
            .pipe(Effect.flip);
          expect(error.launchFence?.state).toBe("closed");
          expect(error.reason).toContain(trial.work.reason);
          expect(operations).toEqual(["checksum", "download", "extract", "preflight"]);
        } else if (trial.kind === "desktop") {
          const desktop = yield* prepareDesktop(profile, lateWork);
          const error = yield* desktop.commit.pipe(Effect.flip);
          expect(error.launchFence?.state).toBe("closed");
          expect(error.reason).toContain(trial.work.reason);
          expect(desktop.committed).toEqual([]);
        } else if (trial.kind === "launcher") {
          const launcher = yield* makeLauncher(profile);
          const accepted = yield* launcher.request;
          expect(accepted).toMatchObject({ type: "update-accepted", updateId: expect.any(String) });
          const check = yield* launcher.handoff;
          expect(check).toMatchObject({ type: "quiet-check", checkId: expect.any(String) });
          yield* lateWork;
          yield* launcher.report(check);
          expect(yield* launcher.nextMessage).toMatchObject({
            type: "update-aborted",
            reason: "The server is not quiet.",
          });
          expect(launcher.active.exitCode).toBeNull();
          expect(yield* launcher.selection).toEqual({
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: oldVersion,
          });
        } else if (setupBoot !== undefined && "path" in trial) {
          yield* ActivationGuard.checkForHome(profile.baseDir).pipe(
            Effect.provide(ActivationGuard.layerInProcess),
          );
          const before = yield* setupBoot.selection;
          const unit = yield* profile.fs.readFileString(setupBoot.unitPath);
          setupBoot.commands.length = 0;
          yield* lateWork;
          const error = yield* trial.path
            .action(setupBoot.guarded, setupBoot.commands)
            .pipe(Effect.flip);
          expect(error).toMatchObject({ _tag: "ActivationRefusedError", reason: "protected-work" });
          expect(yield* setupBoot.selection).toEqual(before);
          expect(yield* profile.fs.readFileString(setupBoot.unitPath)).toBe(unit);
          expect(
            setupBoot.commands.filter((command) =>
              /systemctl --user (stop|restart|daemon-reload)/.test(command),
            ),
          ).toEqual([]);
        } else {
          throw new Error("Missing boot service boundary");
        }

        yield* work.intact;
        yield* profile.setFence("open");
        yield* work.recover;
      }),
    ),
  );

  it.effect.each(invalidFences)(
    "server update progress refuses an $state fence before download and allows a valid hold",
    ({ state, message }) =>
      withProfile((profile) =>
        Effect.gen(function* () {
          const { service, operations } = yield* makeServerUpdate(profile);
          const update = ServerSelfUpdate.updateProgressStream(service, target).pipe(
            Stream.runCollect,
          );
          yield* profile.setFence(state);
          expect((yield* update.pipe(Effect.flip)).reason).toContain(message);
          expect(operations).toEqual([]);
          yield* profile.setFence("closed");
          expect(yield* update).toContainEqual({
            type: "complete",
            result: { method: "boot-service", targetVersion, updateId: "rehearsal-update" },
          });
          expect(operations).toEqual(["checksum", "download", "extract", "preflight", "handoff"]);
        }),
      ),
  );

  it.effect.each(invalidFences)(
    "server update refuses when the prepared fence changes to $state",
    ({ state, message }) =>
      withProfile((profile) =>
        Effect.gen(function* () {
          yield* profile.setFence("closed");
          const { service, operations } = yield* makeServerUpdate(profile);
          const error = yield* service
            .update(target, (stage) =>
              stage === "installing" ? profile.setFence(state).pipe(Effect.orDie) : Effect.void,
            )
            .pipe(Effect.flip);
          expect(error.reason).toContain(message);
          expect(operations).toEqual(["checksum", "download", "extract", "preflight"]);
        }),
      ),
  );

  it.effect.each(invalidFences)(
    "desktop commit refuses when the prepared fence changes to $state",
    ({ state, message }) =>
      withProfile((profile) =>
        Effect.gen(function* () {
          yield* profile.setFence("closed");
          let changeFence = true;
          const desktop = yield* prepareDesktop(
            profile,
            Effect.suspend(() => (changeFence ? profile.setFence(state) : Effect.void)),
          );
          expect((yield* desktop.commit.pipe(Effect.flip)).reason).toContain(message);
          expect(desktop.committed).toEqual([]);
          changeFence = false;
          yield* profile.setFence("closed");
          expect((yield* desktop.commit.pipe(Effect.flip)).reason).toBe(
            "Scratch desktop received the commit",
          );
          expect(desktop.committed).toEqual([desktop.token]);
        }),
      ),
  );

  it.effect.each(
    serviceActivationCases.flatMap((path) => invalidFences.map((fence) => ({ ...path, ...fence }))),
  )(
    "$name refuses a prepared fence that changes to $state",
    ({ state, action, nextVersion, command }) =>
      withProfile((profile) =>
        Effect.gen(function* () {
          const { guarded, selection, unitPath, commands } = yield* makeBootService(profile);
          yield* profile.setFence("closed");
          yield* ActivationGuard.checkForHome(profile.baseDir).pipe(
            Effect.provide(ActivationGuard.layerInProcess),
          );
          const initial = yield* selection;
          const unit = yield* profile.fs.readFileString(unitPath);
          yield* profile.setFence(state);
          commands.length = 0;
          expect(yield* action(guarded, commands).pipe(Effect.flip)).toMatchObject({
            _tag: "ActivationRefusedError",
            reason: state,
          });
          expect(yield* selection).toEqual(initial);
          expect(yield* profile.fs.readFileString(unitPath)).toBe(unit);
          expect(
            commands.filter((command) =>
              /systemctl --user (stop|restart|daemon-reload)|systemd-run|maintenance operation/.test(
                command,
              ),
            ),
          ).toEqual([]);
          yield* profile.setFence("closed");
          yield* action(guarded, commands);
          expect(yield* selection).toMatchObject({ activeVersion: nextVersion });
          if (command !== undefined)
            expect(commands).toContainEqual(expect.stringContaining(command));
        }),
      ),
  );

  it.effect.each(invalidFences)(
    "launcher rejects an $state fence and accepts a fresh quiet hold",
    ({ state, message }) =>
      withProfile((profile) =>
        Effect.gen(function* () {
          const launcher = yield* makeLauncher(profile);
          yield* profile.setFence(state);
          expect(yield* launcher.request).toMatchObject({
            type: "update-rejected",
            reason: expect.stringContaining(message),
          });
          expect(yield* launcher.selection).toEqual({
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: oldVersion,
          });
          expect(launcher.active.exitCode).toBeNull();

          yield* profile.setFence("closed");
          expect(yield* launcher.request).toMatchObject({ type: "update-accepted" });
          const check = yield* launcher.handoff;
          expect(check).toMatchObject({ type: "quiet-check" });
          yield* launcher.report(check);
          expect(yield* launcher.nextMessage).toEqual({ type: "stop" });
          const trial = yield* launcher.nextChild;
          yield* Effect.promise(() => trial.ready.promise);
          const { update } = yield* launcher.selection;
          expect(update).toMatchObject({ targetVersion, status: "pending" });
          trial.emit("message", { type: "prepared", updateId: update?.id });
          expect(yield* launcher.nextMessage).toEqual({ type: "committed", updateId: update?.id });
          expect(yield* launcher.selection).toMatchObject({ activeVersion: targetVersion });
        }),
      ),
  );

  it.effect.each(invalidFences)(
    "launcher rechecks the fence after quiet when it becomes $state",
    ({ state, message }) =>
      withProfile((profile) =>
        Effect.gen(function* () {
          yield* profile.setFence("closed");
          const launcher = yield* makeLauncher(profile);
          expect(yield* launcher.request).toMatchObject({ type: "update-accepted" });
          const check = yield* launcher.handoff;
          expect(check).toMatchObject({ type: "quiet-check" });
          yield* profile.setFence(state);
          yield* launcher.report(check);
          expect(yield* launcher.nextMessage).toMatchObject({
            type: "update-aborted",
            reason: expect.stringContaining(message),
          });
          expect(yield* launcher.selection).toEqual({
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: oldVersion,
          });
          expect(launcher.active.exitCode).toBeNull();
        }),
      ),
  );

  it.effect("an old launcher refuses a forced update while a compatible launcher can proceed", () =>
    withProfile((profile) =>
      Effect.gen(function* () {
        yield* profile.setFence("closed");
        const older = yield* makeServerUpdate(profile, false);
        expect((yield* older.service.update(target).pipe(Effect.flip)).reason).toContain(
          "t3 service install",
        );
        expect(older.operations).toEqual([]);
        const current = yield* makeServerUpdate(profile);
        expect(yield* current.service.update(target)).toEqual({
          targetVersion,
          method: "boot-service",
          updateId: "rehearsal-update",
        });
      }),
    ),
  );
});

function layerLaunchPaths(profile: Effect.Success<ReturnType<typeof makeProfile>>) {
  const settings = ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true });
  const receipts = CommandReceiptStore.layer.pipe(Layer.provide(profile.database));
  const threads = ThreadManagement.layer.pipe(Layer.provide(Layer.merge(settings, receipts)));
  const dependencies = Layer.mergeAll(
    threads,
    settings,
    receipts,
    IdAllocator.layer,
    ServerConfig.layer(profile.config),
    ProviderRegistryMock.layer([codexProvider, claudeProvider]),
    Layer.mock(ProjectService.ProjectService)({
      getById: (id) =>
        Effect.succeed(
          id !== projectId
            ? Option.none()
            : Option.some({
                id,
                title: "Scratch project",
                workspaceRoot: profile.root,
                repositoryIdentity: null,
                faviconPath: null,
                defaultModelSelection: modelSelection,
                defaultThreadEnvMode: "local",
                scripts: [],
                trackedFolders: [],
                pinnedAt: null,
                archivedAt: null,
                createdAt: "2026-12-10T12:00:00Z",
                updatedAt: "2026-12-10T12:00:00Z",
                deletedAt: null,
              }),
        ),
    }),
    DocumentText.layer,
    Layer.mock(GitVcsDriver.GitVcsDriver)({}),
    Layer.mock(HandoffImport.HandoffImport)({}),
    WorktreeSetupTracker.layer,
    Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ get: () => Effect.succeed(null) }),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: profile.root,
      isScratchProject: () => Effect.succeed(false),
      folderForThread: () => Effect.succeedNone,
    }),
    Layer.mock(GitWorkflow.GitWorkflowService)({ currentBranch: () => Effect.succeed("main") }),
    Layer.mock(CheckpointStore.CheckpointStore)({}),
    Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
    Layer.mock(TerminalManager.TerminalManager)({}),
    Layer.mock(TextGeneration.TextGeneration)({}),
    layerNoTaskFolders,
  );
  return Layer.mergeAll(
    IntentExecutor.layer,
    ThreadImport.layer.pipe(
      Layer.provide(NodeCrypto.layerDigest),
      Layer.provide(Layer.succeed(HostProcess.HomeDirectory, profile.root)),
      Layer.provide(Layer.succeed(HostProcess.Environment, profile.env)),
    ),
    OrchestratorMcp.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ScheduledTasks.ScheduledTaskService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(Repositories.SourceControlRepositoryService)({}),
        ),
      ),
    ),
  ).pipe(Layer.provideMerge(ThreadLaunch.layer.pipe(Layer.provideMerge(dependencies))));
}

const launchInput = {
  commandId: CommandId.make("launch:first-message"),
  threadId,
  projectId,
  title: "Scratch thread",
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  workspaceStrategy: { type: "root", branch: "main" },
  initialMessage: {
    messageId: MessageId.make("message:launch"),
    text: "First message",
    attachments: [],
  },
  createdBy: "user",
  creationSource: "web",
} as const satisfies ThreadLaunch.ThreadLaunchInput;

const mcpThreadScope = {
  environmentId,
  requestNamespace: "thread:rehearsal",
  thread: {
    threadId,
    providerSessionId: "provider-session:rehearsal",
    providerInstanceId: instanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
} satisfies McpInvocationContext.McpInvocationScope;

const mcpClientScope = (linked: boolean): McpInvocationContext.McpInvocationScope => ({
  ...mcpThreadScope,
  thread: undefined,
  requestNamespace: linked ? "client:peer" : "client:local",
  client: { sessionId: "scratch-client", label: "Workstation", access: "full-access", linked },
});

const decodeIntent = Schema.decodeUnknownEffect(DpPairIntent);
const mcpRefusal = { code: "invalid_request", message: refusedLaunch };
const heldStates = ["closed", "stale", "unreadable"] as const;

it.layer(NodeServices.layer)("scratch launch fence bypass matrix", (it) => {
  it.effect.each(heldStates)("interactive send and duplicate admission with a %s fence", (state) =>
    withProfile((profile) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const command = send("Interactive launch");
        const launch = orchestrator.dispatch(command);
        yield* orchestrator.dispatch(createThread());
        const before = yield* orchestrator.getThreadEventSequence(threadId);
        yield* profile.setFence(state);
        const errors = yield* Effect.all([Effect.flip(launch), Effect.flip(launch)], {
          concurrency: 2,
        });
        for (const error of errors) {
          expect(error).toMatchObject({ _tag: "LaunchFenceHeldError", hold: { state } });
        }
        expect(yield* runRecords).toEqual([]);
        expect(yield* orchestrator.getThreadEventSequence(threadId)).toBe(before);
        expect(profile.starts).toEqual([]);

        yield* profile.setFence("open");
        yield* launch;
        expect((yield* launch).replayed).toBe(true);
        yield* worker.drain();
        const [run] = yield* runRecords;
        expect(profile.starts).toEqual([run!.id]);
        expect(run?.userMessageId).toBe(command.messageId);
      }),
    ),
  );

  it.effect("queue resume preserves the queued run while held and starts it at release", () =>
    withProfile((profile) =>
      Effect.gen(function* () {
        const work = yield* prepareWork(profile, "queued run");
        yield* profile.setFence("closed");
        yield* work.arrive;
        yield* work.intact;
        yield* profile.setFence("open");
        yield* work.recover;
      }),
    ),
  );

  it.effect("new thread with first message leaves no orphan and launches after release", () =>
    withProfile((profile) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const launch = ThreadMessageIntake.launchThread(launchInput);
        yield* profile.setFence("closed");
        expect(yield* launch.pipe(Effect.flip)).toMatchObject({
          cause: { _tag: "LaunchFenceHeldError", message: refusedLaunch },
        });
        expect(yield* orchestrator.getThreadShell(threadId)).toBeNull();
        yield* profile.setFence("open");
        expect(yield* launch).toMatchObject({
          threadId,
          resumed: false,
          projection: { runs: [{ userMessageId: launchInput.initialMessage.messageId }] },
        });
      }),
    ),
  );

  it.effect.each(["local MCP", "linked peer MCP"] as const)(
    "%s send and launch are refused until release",
    (caller) =>
      withProfile((profile) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* orchestrator.dispatch(createThread());
          const mcp = yield* OrchestratorMcp.OrchestratorMcpService;
          const scope = mcpClientScope(caller === "linked peer MCP");
          const sendMessage = mcp.sendToThread(scope, {
            threadId,
            message: "MCP prompt",
            clientRequestId: "send",
          });
          const toolkit = yield* ProjectToolkit.pipe(
            Effect.provide(McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer)),
          );
          const launch = toolkit
            .handle("t3_thread_launch", {
              title: "MCP launch",
              message: "MCP launch prompt",
              clientRequestId: "launch",
              projectId,
            })
            .pipe(
              Stream.unwrap,
              Stream.runCollect,
              Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            );

          yield* profile.setFence("closed");
          expect(yield* sendMessage.pipe(Effect.flip)).toMatchObject(mcpRefusal);
          expect((yield* launch).at(-1)?.result).toMatchObject(mcpRefusal);
          expect((yield* orchestrator.getThreadProjection(threadId)).messages).toEqual([]);
          yield* profile.setFence("open");
          yield* sendMessage;
          expect(
            (yield* orchestrator.getThreadProjection(threadId)).messages.map(
              (message) => message.text,
            ),
          ).toEqual(["MCP prompt"]);
          expect((yield* launch).at(-1)?.result).toMatchObject({
            projectId,
            threadId: expect.stringMatching(/^mcp:launch:/),
            runId: expect.stringMatching(/^run:/),
          });
        }),
      ),
  );

  it.effect("MCP delegate and create with a prompt leave no child work while held", () =>
    withProfile((profile) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const mcp = yield* OrchestratorMcp.OrchestratorMcpService;
        yield* orchestrator.dispatch(createThread());
        yield* orchestrator.dispatch(send("Parent work"));
        const delegate = mcp.delegateTask(mcpThreadScope, {
          task: "Review the build",
          clientRequestId: "delegate",
        });
        const create = mcp.createThreads(mcpThreadScope, {
          threads: [{ prompt: "Check the build" }],
          clientRequestId: "create",
        });
        yield* profile.setFence("closed");
        expect(yield* delegate.pipe(Effect.flip)).toMatchObject(mcpRefusal);
        expect(yield* create.pipe(Effect.flip)).toMatchObject(mcpRefusal);
        expect((yield* orchestrator.getThreadRecords(threadId, ["subagents"])).subagents).toEqual(
          [],
        );
        yield* profile.setFence("open");
        yield* delegate;
        expect(
          (yield* orchestrator.getThreadRecords(threadId, ["subagents"])).subagents,
        ).toMatchObject([{ prompt: "Review the build", status: "running" }]);
        expect((yield* create).threads).toMatchObject([{ runId: expect.stringMatching(/^run:/) }]);
      }),
    ),
  );

  it.effect(
    "dispatch pair launch intent stays queued and the bridge writes one launch receipt after release",
    () =>
      withProfile((profile) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const sink = yield* EventSink.EventSinkV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* orchestrator.dispatch(createThread());
          const intent = yield* decodeIntent({
            v: 1,
            type: "pair-intent",
            id: "rehearse.g1.1",
            initiative: "rehearse",
            generation: 1,
            seq: 1,
            at: "2026-12-10T12:00:00Z",
            kind: "launch",
            role: "driver",
            payload: {
              parent_thread_id: threadId,
              cwd: profile.root,
              title: "Driver",
              provider: "claudeAgent",
              model: "sonnet",
              permission_mode: "bypassPermissions",
              prompt: "Run the trial",
              brief_path: profile.path.join(profile.root, "brief.md"),
              incarnation: 1,
            },
          });
          const pair = {
            initiative: intent.initiative,
            generation: intent.generation,
            environment_id: environmentId,
            parent_thread_id: threadId,
            state: "running",
            stage: "",
            intents: [intent],
          } satisfies DpPairIntentsDocument["pairs"][number];
          const receipts: DpPairReceipt[] = [];
          const runner = ProcessRunner.ProcessRunner.of({
            run: ({ args, stdin }) =>
              Effect.sync(() => {
                const verb = args[1];
                if (verb === "intents") {
                  const [receipt] = receipts;
                  const pairs =
                    receipt === undefined
                      ? [pair]
                      : args.includes("--pending")
                        ? []
                        : [{ ...pair, intents: [{ ...intent, receipt }] }];
                  return processResult(JSON.stringify({ v: 1, type: "pair-intents", pairs }));
                }
                if (verb === "state")
                  return processResult(JSON.stringify({ v: 1, type: "pair-state", pairs: [] }));
                if (verb === "receipt") {
                  const receipt = JSON.parse(String(stdin)) as DpPairReceipt;
                  receipts.push(receipt);
                  return processResult(
                    JSON.stringify({
                      v: 1,
                      type: "pair-receipt",
                      ok: true,
                      intent: receipt.intent,
                      stage: receipt.stage,
                      duplicate: false,
                      state: "running",
                    }),
                  );
                }
                throw new Error(`Unexpected dp command: ${args.join(" ")}`);
              }),
          });
          yield* profile.fs.writeFileString(profile.path.join(profile.root, "dp"), "", {
            mode: 0o755,
          });
          yield* profile.fs.makeDirectory(profile.path.join(profile.root, ".pairs"));
          const { tracer, next } = yield* spanCompletions("DispatchPairBridge.pass");
          yield* profile.setFence("closed");

          const services = yield* Layer.build(
            DispatchPairBridge.layer.pipe(
              Layer.provide(Layer.merge(DispatchPairActions.layer, DispatchPairState.layer)),
              Layer.provide(DispatchPairStore.layerMemory),
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(ProcessRunner.ProcessRunner, runner),
                  Layer.mock(ServerEnvironment.ServerEnvironment)({
                    getEnvironmentId: Effect.succeed(environmentId),
                  }),
                  Layer.succeed(HostProcess.Environment, {
                    ...profile.env,
                    PATH: profile.root,
                    DISPATCH_INITIATIVES_ROOT: profile.root,
                  }),
                ),
              ),
            ),
          ).pipe(Effect.withTracer(tracer));
          const bridge = yield* DispatchPairBridge.DispatchPairBridge.pipe(
            Effect.provideContext(services),
          );
          const seat = ThreadId.make("thread:dp-pair:dpi-25ad64e1d8fce2a86af78467602a02893e411874");
          const messageId = MessageId.make(
            "message:dp-pair:dpi-25ad64e1d8fce2a86af78467602a02893e411874",
          );
          yield* next;
          yield* bridge.kick;
          yield* next;
          expect(yield* orchestrator.getThreadShell(seat)).toBeNull();
          expect(receipts).toEqual([]);
          expect(yield* worker.drain()).toBe(0);

          yield* profile.setFence("open");
          yield* bridge.kick;
          yield* next;
          expect(receipts).toMatchObject([
            {
              intent: intent.id,
              environment_id: environmentId,
              stage: "accepted",
              thread_id: seat,
              message_id: messageId,
              delivery: "started",
            },
          ]);
          const started = yield* sink.stream({ threadId: seat, eventType: "run.updated" }).pipe(
            Stream.filter(
              ({ event }) => event.type === "run.updated" && event.payload.status === "starting",
            ),
            Stream.runHead,
          );
          expect(Option.isSome(started)).toBe(true);
          yield* worker.drain();
          yield* bridge.kick;
          yield* next;
          expect(receipts).toHaveLength(1);
          const projection = yield* orchestrator.getThreadProjection(seat);
          expect(projection.messages.map((message) => [message.id, message.text])).toEqual([
            [messageId, "Run the trial"],
          ]);
          expect(projection.runs.map(({ status }) => status)).toEqual(["running"]);
          expect(profile.starts).toEqual([projection.runs[0]!.id]);
        }),
      ),
  );

  it.effect.each(heldStates)(
    "runtime pruning preserves the restore runtime with a %s fence",
    (state) =>
      withProfile((profile) =>
        Effect.gen(function* () {
          const old = yield* profile.writeRuntime(oldVersion);
          const current = yield* profile.writeRuntime(targetVersion);
          yield* profile.fs.utimes(old.sentinelPath, 0, 0);
          const prune = prunePinnedRuntimes({
            baseDir: profile.baseDir,
            keep: [targetVersion],
          }).pipe(
            Effect.provideService(HostProcess.Platform, "darwin"),
            Effect.provideService(ProcessRunner.ProcessRunner, {
              run: () => Effect.succeed(processResult("n/bin/sh\n")),
            }),
          );
          yield* profile.setFence(state);
          expect(yield* prune).toEqual([]);
          expect(yield* profile.fs.readFileString(old.entryPath)).toBe("#!/bin/sh\n");
          yield* profile.setFence("open");
          expect(yield* prune).toEqual([oldVersion]);
          expect(yield* profile.fs.exists(old.entryPath)).toBe(false);
          expect(yield* profile.fs.readFileString(current.entryPath)).toBe("#!/bin/sh\n");
        }),
      ),
  );

  it.effect.each(invalidFences)(
    "t3 update keeps the old launcher with a $state fence",
    ({ state }) =>
      withProfile((profile) =>
        Effect.gen(function* () {
          const old = yield* profile.writeRuntime(oldVersion);
          const next = yield* profile.writeRuntime(targetVersion);
          const shim = profile.path.join(profile.root, "t3");
          yield* profile.fs.symlink(old.entryPath, shim);
          const repoint = repointLauncher({
            launchedAs: shim,
            baseDir: profile.baseDir,
            targetEntryPath: next.entryPath,
          }).pipe(
            Effect.provide(ActivationGuard.layerCli(() => Effect.die("No server is running"))),
            Effect.provideService(HostProcess.Environment, profile.env),
            Effect.provideService(HostProcess.Platform, "linux"),
          );
          yield* profile.setFence(state);
          expect(yield* repoint.pipe(Effect.flip)).toMatchObject({
            _tag: "ActivationRefusedError",
            reason: state,
          });
          expect(yield* profile.fs.readLink(shim)).toBe(old.entryPath);
          yield* profile.setFence("closed");
          expect(yield* repoint).toEqual(Option.some(shim));
          expect(yield* profile.fs.readFileString(shim)).toBe(posixLauncherScript(next.entryPath));
        }),
      ),
  );
});

it.layer(NodeServices.layer)("scratch launch fence recovery", (it) => {
  it.effect("guest submission stays pending until the owner can dispatch it", () =>
    withProfile((profile) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const shareId = GuestShareId.make("share:rehearsal");
        const guestMessageId = GuestMessageId.make("guest-message:rehearsal");
        yield* orchestrator.dispatch(createThread());
        yield* orchestrator.dispatch({
          type: "thread.guest-share.open",
          commandId: CommandId.make("open-share"),
          threadId,
          shareId,
          host: "rehearsal.invalid",
          expiresAt: "2026-12-11T12:00:00Z",
        });
        yield* orchestrator.dispatch({
          type: "thread.guest-share.redeem",
          commandId: CommandId.make("redeem-share"),
          threadId,
          shareId,
          guestName: "Sam",
        });
        yield* profile.setFence("closed");
        yield* orchestrator.dispatch({
          type: "thread.guest-message.submit",
          commandId: CommandId.make("guest-submits"),
          threadId,
          shareId,
          guestMessageId,
          text: "Keep this message",
        });
        const dispatch = orchestrator.dispatch({
          ...send("Owner sends guest message"),
          guestMessageId,
        });
        expect(yield* dispatch.pipe(Effect.flip)).toMatchObject({ _tag: "LaunchFenceHeldError" });
        expect((yield* orchestrator.getThreadShell(threadId))?.pendingGuestMessageCount).toBe(1);
        expect(yield* runRecords).toEqual([]);

        yield* profile.setFence("open");
        yield* dispatch;
        const projection = yield* orchestrator.getThreadProjection(threadId);
        expect(
          projection.thread.guestShare?.messages.map(({ id, status }) => [id, status]),
        ).toEqual([[guestMessageId, "sent"]]);
        expect(projection.messages.map(({ text }) => text)).toEqual([
          "Message from guest Sam, sent by the owner:\n\nKeep this message",
        ]);
      }),
    ),
  );

  it.effect("scheduled tick and Run now keep a due task armed while held", () =>
    withProfile((profile) =>
      Effect.gen(function* () {
        const work = yield* prepareWork(profile, "due task");
        const { scheduled } = yield* makeScheduler();
        yield* profile.setFence("closed");
        yield* work.arrive;
        expect(yield* scheduled.runNow({ id: taskInput.id }).pipe(Effect.flip)).toMatchObject({
          cause: { _tag: "LaunchFenceHeldError", message: refusedLaunch },
        });
        yield* work.intact;
        yield* profile.setFence("open");
        yield* work.recover;
      }),
    ),
  );

  it.effect("webhooks keep pending deliveries and leave new relay attempts unclaimed", () =>
    withProfile((profile) =>
      Effect.gen(function* () {
        const { scheduled, tickWebhooks } = yield* makeScheduler();
        const { task } = yield* scheduled.upsert({
          ...taskInput,
          schedule: {
            type: "webhook",
            dedupe: { coalesceKey: "{{body.key}}", coalesceWindowSeconds: 10 },
          },
        });
        const bodyText = '{"key":"a"}';
        const request = {
          hookId: task.id,
          token: task.webhook!.path.split("/").at(-1)!,
          method: "POST",
          path: `/api/hooks/${task.id}`,
          query: "",
          headers: { "content-type": "application/json" },
          body: new TextEncoder().encode(bodyText),
          bodyText,
          relayDeliveryId: "pending",
        };
        const id = ScheduledTaskWebhookDeliveryId.make("delivery:relay:pending");
        const deliver = scheduled.triggerWebhook(request);
        expect(yield* deliver).toEqual({ _tag: "accepted", deliveryId: id, outcome: "accepted" });
        yield* profile.setFence("closed");
        yield* TestClock.adjust("10 seconds");
        yield* tickWebhooks;
        expect(yield* scheduled.triggerWebhook({ ...request, relayDeliveryId: "retry" })).toEqual({
          _tag: "rate_limited",
          outcome: "rate_limited",
        });
        const sql = yield* SqlClient.SqlClient;
        const pending = sql`SELECT delivery_id, state FROM scheduled_task_webhook_pending`;
        expect(yield* pending).toEqual([{ delivery_id: id, state: "pending" }]);
        expect(
          yield* sql`SELECT relay_delivery_id FROM scheduled_task_webhook_relay_deliveries`,
        ).toEqual([{ relay_delivery_id: "pending" }]);
        expect((yield* scheduled.list()).tasks[0]?.runCount).toBe(0);

        yield* profile.setFence("open");
        const { tracer, next } = yield* spanCompletions(
          "ScheduledTaskService.dispatchPendingWebhook",
        );
        yield* tickWebhooks.pipe(Effect.withTracer(tracer));
        yield* next;
        expect((yield* scheduled.list()).tasks).toMatchObject([
          { id: task.id, runCount: 1, lastRunStatus: "succeeded" },
        ]);
        expect(yield* scheduled.triggerWebhook(request)).toEqual({
          _tag: "accepted",
          deliveryId: id,
          outcome: "duplicate",
        });
        expect(yield* pending).toEqual([]);
      }),
    ),
  );

  it.effect("provider session start and effect replay preserve the original attempt", () =>
    withProfile((profile) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const command = send("Accepted before close");
        yield* orchestrator.dispatch(createThread());
        yield* orchestrator.dispatch(command);
        const [run] = yield* runRecords;
        yield* profile.setFence("closed");
        yield* worker.drain();
        const effects = outbox
          .listByCommandId(command.commandId)
          .pipe(
            Effect.map((rows) =>
              rows.filter(({ request }) => request.type === "provider-turn.start"),
            ),
          );
        expect(yield* effects).toMatchObject([
          {
            status: "pending",
            attemptCount: 0,
            completedAt: null,
            lastError: null,
            request: { type: "provider-turn.start", runId: run!.id },
          },
        ]);
        expect(profile.starts).toEqual([]);
        yield* profile.setFence("open");
        yield* TestClock.adjust("5 seconds");
        yield* worker.drain();
        expect(yield* worker.drain()).toBe(0);
        expect(yield* effects).toMatchObject([{ status: "succeeded", attemptCount: 1 }]);
        expect(profile.starts).toEqual([run!.id]);
      }),
    ),
  );

  it.effect("boot recovery keeps an unattended resend durable until release", () =>
    withProfile((profile) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const recovery = yield* ProviderRuntimeRecovery.make;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        yield* orchestrator.dispatch(createThread());
        yield* orchestrator.dispatch({
          ...send("Resend after boot"),
          createdBy: "agent",
          creationSource: "mcp",
        });
        const [run] = yield* runRecords;
        yield* profile.setFence("closed");
        yield* recovery.recover;
        const resend = outbox.listByCommandId(CommandId.make(`command:restart-resend:${run!.id}`));
        yield* worker.drain();
        expect(yield* resend).toMatchObject([
          {
            request: { type: "provider-turn.start", runId: run!.id },
            status: "pending",
            attemptCount: 0,
          },
        ]);
        expect(profile.starts).toEqual([]);
        yield* profile.setFence("open");
        yield* TestClock.adjust("5 seconds");
        yield* worker.drain();
        expect(yield* resend).toMatchObject([{ status: "succeeded", attemptCount: 1 }]);
        expect(profile.starts).toEqual([run!.id]);
      }),
    ),
  );

  it.effect(
    "release recovery runs a restart continuation once after the operator removes the file",
    () =>
      withProfile((profile) =>
        Effect.gen(function* () {
          const work = yield* prepareWork(profile, "wake");
          const recovered = yield* Deferred.make<void>();
          yield* profile.setFence("closed");
          yield* work.arrive;
          yield* FenceReleaseRecovery.start({
            initiallyHeld: true,
            recover: (yield* EffectWorker.OrchestrationEffectWorkerV2)
              .drain()
              .pipe(
                Effect.orDie,
                Effect.andThen(Deferred.succeed(recovered, undefined)),
                Effect.asVoid,
              ),
          });
          yield* TestClock.adjust("5 seconds");
          yield* work.intact;
          expect(yield* Deferred.isDone(recovered)).toBe(false);
          yield* profile.setFence("open");
          yield* TestClock.adjust("5 seconds");
          yield* Deferred.await(recovered);
          expect(profile.starts).toHaveLength(1);
        }),
      ),
  );
});

class RehearsalFenceApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.launchFence,
) {}

it.layer(NodeServices.layer)("scratch launch fence operator and decision paths", (it) => {
  it.effect(
    "operator status tracks live contents, work and release without exposing the digest",
    () =>
      withProfile((profile) =>
        Effect.gen(function* () {
          const guard = yield* RestartGuard.RestartGuard;
          const fence = yield* LaunchFence.LaunchFence;
          const clock = yield* Clock.Clock;
          const routes = HttpApiBuilder.layer(RehearsalFenceApi).pipe(
            Layer.provide(LaunchFenceStatusHttp.layer),
            Layer.provide(
              AuthHttp.layerAuthenticatedAuth.pipe(
                Layer.provide(
                  Layer.mock(EnvironmentAuth.EnvironmentAuth)({
                    authenticateHttpRequest: () =>
                      Effect.succeed({
                        sessionId: AuthSessionId.make("operator-session"),
                        subject: "operator",
                        method: "bearer-access-token",
                        scopes: ["diagnostics:read"],
                      }),
                  }),
                ),
              ),
            ),
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(RestartGuard.RestartGuard, guard),
                Layer.succeed(LaunchFence.LaunchFence, fence),
                Layer.succeed(HostProcess.Environment, profile.env),
              ),
            ),
            Layer.provideMerge(Layer.succeed(Clock.Clock, clock)),
            Layer.provide(HttpServer.layerServices),
          );
          const { handler } = yield* Effect.acquireRelease(
            Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
            (web) => Effect.promise(() => web.dispose()),
          );
          const status = Effect.gen(function* () {
            const response = yield* Effect.promise(() =>
              handler(new Request("http://scratch.invalid/api/launch-fence")),
            );
            expect(response.status).toBe(200);
            expect(response.headers.get("cache-control")).toBe("no-store");
            const body = yield* Effect.promise(() => response.text());
            expect(body).not.toContain("token_sha256");
            expect(body).not.toContain("a".repeat(64));
            return JSON.parse(body) as unknown;
          });
          const work = yield* prepareWork(profile, "queued run");
          for (const state of heldStates) {
            yield* profile.setFence(state);
            expect(yield* status).toMatchObject({
              hold: { state },
              okToUpdate: state === "closed",
            });
          }
          yield* profile.setFence("closed");
          yield* work.arrive;
          expect(yield* status).toMatchObject({
            hold: { state: "closed" },
            okToUpdate: false,
            protectedWork: { queuedRuns: 1, quiet: false },
          });
          yield* profile.setFence("open");
          expect(yield* status).toMatchObject({
            hold: null,
            okToUpdate: false,
            protectedWork: { queuedRuns: 1, quiet: false },
          });
          yield* work.recover;
        }),
      ),
  );

  it.effect("decision-card answer stays open while held and can be sent after release", () =>
    withProfile((profile) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* orchestrator.dispatch(createThread());
        const transcriptPath = profile.path.join(profile.root, "scratch-session.jsonl");
        yield* profile.fs.writeFileString(transcriptPath, "");
        yield* profile.fs.writeFileString(profile.path.join(profile.root, "dp"), "", {
          mode: 0o755,
        });
        const record = yield* Ref.make<DispatchDecisionRecord>({
          dir: profile.root,
          schema: "decision/1",
          id: "build",
          kind: "guard-failure",
          part: "server",
          wave: 1,
          phase: "test",
          question: "What should happen next?",
          options: [{ key: "retry", label: "Retry the build", command: "dp retry" }],
          default: "",
          defaultReason: "",
          raisedAt: "2026-12-10T11:00:00Z",
          applyAfter: "0001-01-01T00:00:00Z",
          state: "open",
          choice: "",
          chosenBy: "",
          resolvedAt: "",
        });
        const progress = yield* Queue.unbounded<string | null>();
        const writes = yield* Queue.unbounded<ProcessRunner.ProcessRunInput>();
        const source: DispatchDecisionSource = {
          id: "scratch-decision",
          recognize: () => [],
          resolve: () => Effect.succeed(null),
          changes: Stream.empty,
          live: Effect.succeed({
            decisions: [],
            waitingThreadIds: [],
            lastActivityByInitiative: new Map(),
          }),
          progressChanges: Stream.empty,
          findDecision: () =>
            Ref.get(record).pipe(Effect.map((current) => ({ record: current, threadId }))),
          setProgress: (_id, _card, next) =>
            Queue.offer(progress, next?.status ?? null).pipe(Effect.asVoid),
        };
        const flow = yield* DecisionAnswerFlow.make(source, () => Effect.succeed(true)).pipe(
          Effect.provideService(HostProcess.Environment, { PATH: profile.root }),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provide(
            Layer.merge(
              Layer.mock(PluginThreadIndex)({
                claudeTranscript: () =>
                  Effect.succeed({ sessionId: "scratch-session", transcriptPath }),
              }),
              Layer.mock(ProcessRunner.ProcessRunner)({
                run: (input) =>
                  Ref.update(record, (current) => ({
                    ...current,
                    state: "answered" as const,
                    choice: "retry",
                  })).pipe(Effect.andThen(Queue.offer(writes, input)), Effect.as(processResult())),
              }),
            ),
          ),
        );
        const answer = flow.answer({
          threadId,
          cardId: decisionCardId(profile.root, "build"),
          optionKey: "retry",
        });
        yield* profile.setFence("closed");
        expect(yield* answer.pipe(Effect.flip)).toMatchObject({
          reason: "unavailable",
          detail: refusedLaunch,
        });
        expect(yield* Queue.clear(progress)).toEqual(["posting", null]);
        expect(yield* Queue.size(writes)).toBe(0);
        expect((yield* Ref.get(record)).state).toBe("open");
        expect((yield* orchestrator.getThreadProjection(threadId)).messages).toEqual([]);

        yield* profile.setFence("open");
        expect(yield* answer).toEqual({ delivery: "started" });
        const text = "Decision build: Retry the build (retry)";
        expect(
          (yield* orchestrator.getThreadProjection(threadId)).messages.map(
            (message) => message.text,
          ),
        ).toEqual([text]);
        yield* profile.fs.writeFileString(
          transcriptPath,
          `${JSON.stringify({
            type: "user",
            uuid: "retry-message",
            sessionId: "scratch-session",
            timestamp: "2026-12-10T12:00:00Z",
            message: { role: "user", content: [{ type: "text", text }] },
          })}\n`,
        );
        expect((yield* Queue.take(writes)).args).toContain(`${transcriptPath}:retry-message`);
        expect((yield* Ref.get(record)).state).toBe("answered");
      }),
    ),
  );
});

it.layer(NodeServices.layer)("scratch MCP continuation paths", (it) => {
  it.effect(
    "linked thread import admits history while holding its continuation until release",
    () =>
      withProfile((profile) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const toolkit = yield* ProjectToolkit.pipe(
            Effect.provide(McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer)),
          );
          const importThread = toolkit
            .handle("t3_thread_import", {
              source: {
                environmentId: EnvironmentId.make("environment:source"),
                threadId: ThreadId.make("thread:source"),
                handoffId: "handoff:rehearsal",
              },
              projectId,
              title: "Moved thread",
              modelSelection,
              messages: [],
              continuationPrompt: "Continue the moved work",
            })
            .pipe(
              Stream.unwrap,
              Stream.runCollect,
              Effect.provideService(
                McpInvocationContext.McpInvocationContext,
                mcpClientScope(true),
              ),
            );
          yield* profile.setFence("closed");
          const held = (yield* importThread).at(-1)?.result;
          expect(held).toMatchObject({ projectId, created: true, runId: null });
          const imported = ThreadId.make(String(held && "threadId" in held ? held.threadId : ""));
          expect((yield* orchestrator.getThreadProjection(imported)).runs).toEqual([]);
          yield* profile.setFence("open");
          expect((yield* importThread).at(-1)?.result).toMatchObject({
            threadId: imported,
            created: false,
            runId: expect.stringMatching(/^run:/),
          });
          const projection = yield* orchestrator.getThreadProjection(imported);
          expect(projection.messages.map((message) => message.text)).toEqual([
            "Continue the moved work",
          ]);
        }),
      ),
  );

  it.effect("attachment-only launch keeps the original upload when it is refused", () =>
    withProfile((profile) =>
      Effect.gen(function* () {
        const id = ChatAttachmentId.make(createPendingAttachmentId()!);
        const file = `${id}.png`;
        yield* profile.fs.makeDirectory(profile.config.attachmentsDir, { recursive: true });
        yield* profile.fs.writeFile(
          profile.path.join(profile.config.attachmentsDir, file),
          new Uint8Array([1, 2, 3]),
        );
        const launch = ThreadMessageIntake.launchThread({
          ...launchInput,
          initialMessage: {
            ...launchInput.initialMessage,
            text: "",
            attachments: [
              { type: "image", id, name: "image.png", mimeType: "image/png", sizeBytes: 3 },
            ],
          },
        });
        yield* profile.setFence("closed");
        expect(yield* launch.pipe(Effect.flip)).toMatchObject({
          cause: { _tag: "LaunchFenceHeldError" },
        });
        expect(yield* profile.fs.readDirectory(profile.config.attachmentsDir)).toEqual([file]);
        yield* profile.setFence("open");
        expect((yield* launch).projection.messages).toMatchObject([
          {
            id: launchInput.initialMessage.messageId,
            attachments: [{ name: "image.png", sizeBytes: 3 }],
          },
        ]);
      }),
    ),
  );

  it.effect("fresh-context MCP send starts only after release", () =>
    withProfile((profile) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const mcp = yield* OrchestratorMcp.OrchestratorMcpService;
        yield* orchestrator.dispatch(createThread());
        const fresh = mcp.sendToThread(mcpClientScope(false), {
          threadId,
          message: "Start with fresh context",
          clientRequestId: "fresh",
          freshContext: true,
        });
        yield* profile.setFence("closed");
        expect(yield* fresh.pipe(Effect.flip)).toMatchObject(mcpRefusal);
        expect(yield* runRecords).toEqual([]);
        yield* profile.setFence("open");
        yield* fresh;
        expect(
          (yield* orchestrator.getThreadProjection(threadId)).messages.map(({ text }) => text),
        ).toEqual(["Start with fresh context"]);
      }),
    ),
  );
});

it.layer(NodeServices.layer)("scratch owed wake recovery", (it) => {
  it.effect("an unread steer remains owed and is delivered once after release", () =>
    withProfile((profile) =>
      Effect.gen(function* () {
        const source = yield* prepareRunFixture();
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const ids = yield* IdAllocator.IdAllocatorV2;
        const guard = yield* RestartGuard.RestartGuard;
        const messageId = MessageId.make("message:unread-steer");
        const text = "Remember the unread follow-up";
        const now = yield* DateTime.now;
        yield* profile.setFence("closed");
        yield* projections.apply({
          id: EventId.make("event:unread-steer-message"),
          type: "message.updated",
          threadId,
          runId: source.id,
          occurredAt: now,
          payload: {
            id: messageId,
            threadId,
            runId: source.id,
            nodeId: null,
            createdBy: "user",
            creationSource: "web",
            role: "user",
            text,
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
          },
        });
        yield* projections.apply({
          id: EventId.make("event:unread-steer-item"),
          type: "turn-item.updated",
          threadId,
          runId: source.id,
          occurredAt: now,
          payload: {
            id: ids.derive.userTurnItem({ messageId }),
            threadId,
            runId: source.id,
            nodeId: null,
            providerThreadId: source.providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 2,
            status: "pending",
            title: null,
            startedAt: null,
            completedAt: null,
            updatedAt: now,
            type: "user_message",
            inputIntent: "steer",
            messageId,
            createdBy: "user",
            creationSource: "web",
            text,
            attachments: [],
          },
        });
        const followUps = runRecords.pipe(
          Effect.map((runs) => runs.filter((run) => run.userMessageId === messageId)),
        );
        yield* orchestrator.recoverDelegatedTasks;
        expect(yield* followUps).toEqual([]);
        expect((yield* guard.protectedWork).owedWakes).toBe(1);

        const recovered = yield* Deferred.make<void>();
        yield* FenceReleaseRecovery.start({
          initiallyHeld: true,
          recover: orchestrator.recoverDelegatedTasks.pipe(
            Effect.andThen(Deferred.succeed(recovered, undefined)),
            Effect.asVoid,
          ),
        });
        yield* profile.setFence("open");
        yield* TestClock.adjust("5 seconds");
        yield* Deferred.await(recovered);
        const [queued] = yield* followUps;
        expect(yield* followUps).toMatchObject([
          { userMessageId: messageId, status: "queued", queueHeld: true },
        ]);
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make("resume-unread-steer"),
          threadId,
        });
        yield* worker.drain();
        yield* orchestrator.recoverDelegatedTasks;
        expect(yield* followUps).toMatchObject([
          { id: queued!.id, userMessageId: messageId, status: "running" },
        ]);
        expect(profile.starts).toEqual([queued!.id]);
      }),
    ),
  );
});

it.layer(NodeServices.layer)("scratch fence expiry", (it) => {
  it.effect("expiry instant keeps admission closed and invalidates update authorization", () =>
    withProfile((profile) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const guard = ActivationGuard.checkForHome(profile.baseDir).pipe(
          Effect.provide(ActivationGuard.layerInProcess),
        );
        const dispatch = orchestrator.dispatch(send("Sent at expiry"));
        yield* orchestrator.dispatch(createThread());
        yield* profile.setFence("stale");
        yield* TestClock.setTime(epoch - 1);
        yield* guard;
        expect(yield* dispatch.pipe(Effect.flip)).toMatchObject({
          _tag: "LaunchFenceHeldError",
          hold: { state: "closed" },
        });
        yield* TestClock.adjust(1);
        expect(yield* guard.pipe(Effect.flip)).toMatchObject({ reason: "stale" });
        expect(yield* dispatch.pipe(Effect.flip)).toMatchObject({
          _tag: "LaunchFenceHeldError",
          hold: { state: "stale" },
        });
        yield* TestClock.adjust(1);
        expect(yield* guard.pipe(Effect.flip)).toMatchObject({ reason: "stale" });
        expect(yield* runRecords).toEqual([]);
        yield* profile.setFence("open");
        yield* dispatch;
        expect(yield* runRecords).toMatchObject([
          { userMessageId: "message:Sent at expiry", status: "starting" },
        ]);
      }),
    ),
  );
});
