import {
  PROJECT_RUNTIME_EXEC_FAILED_CODE,
  PROJECT_RUNTIME_MISSING_CODE,
  PROJECT_RUNTIME_PATH_CHECK_FAILED_CODE,
  PROJECT_RUNTIME_PROVIDER_UNSUPPORTED_CODE,
  PROJECT_RUNTIME_START_FAILED_CODE,
  PROJECT_RUNTIME_START_NOT_APPROVED_CODE,
  PROVIDER_DISPLAY_NAMES,
  RuntimeMissingError,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2TurnItem,
  type ProjectId,
  type ProjectRuntimeConfig,
  type ProjectRuntimeTarget,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderSessionId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type { ProviderAdapterV2RuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import { projectRuntimeRoutes, toRuntimePath } from "@t3tools/shared/projectRuntimes";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { EventSinkV2Shape } from "../../orchestration-v2/EventSink.ts";
import type { ProviderSessionManagerV2Shape } from "../../orchestration-v2/ProviderSessionManager.ts";
import { ProcessRunner } from "../../processRunner.ts";
import { ProjectRuntimeResolver } from "../ProjectRuntimeResolver.ts";
import { RuntimeService } from "../RuntimeService.ts";
import {
  HOST_RUNTIME_KEY,
  runtimeKey,
  stopInsideRuntime,
  type RuntimeProcessMarker,
} from "../runtimeExec.ts";
import { formatUnsharedHomeWarning } from "../runtimePathCheck.ts";
import { RuntimeProviderUnsupportedError } from "./errors.ts";

const RUNTIME_DRIVERS: ReadonlySet<string> = new Set(["claudeAgent", "codex"]);

export interface RuntimeSessionsShape {
  /** Succeeds with `undefined` for a project that runs on the host. */
  readonly target: (input: {
    readonly projectId: ProjectId;
    readonly workspaceRoot: string;
    readonly driver: ProviderDriverKind | undefined;
    readonly instanceId: ProviderInstanceId;
    readonly customHomePath?: string | undefined;
  }) => Effect.Effect<
    ProjectRuntimeTarget | undefined,
    RuntimeProviderUnsupportedError | RuntimeMissingError
  >;
  readonly ensureReady: RuntimeService["Service"]["ensureReady"];
  readonly sessionKey: (providerSessionId: ProviderSessionId) => string | undefined;
  readonly recordSessionKey: (providerSessionId: ProviderSessionId, key: string) => void;
  /** Never fails: a process that cannot be signalled is already gone, or the runtime is. */
  readonly stopInside: (input: {
    readonly runtime: ProjectRuntimeConfig;
    readonly projectRoot: string;
    readonly marker: RuntimeProcessMarker;
  }) => Effect.Effect<void>;
  /** Tells the runtime service an exec exited with the runtime's failure code. Never fails. */
  readonly reportExecExit: (input: {
    readonly projectId: ProjectId;
    readonly code: number | null;
    readonly stderr: string;
  }) => Effect.Effect<void>;
}

/** The default is host-only, so layers built without the live one behave exactly as before. */
export const RuntimeSessions = Context.Reference<RuntimeSessionsShape>(
  "t3/projectRuntimes/sessions/RuntimeSessions",
  {
    defaultValue: () => ({
      target: () => Effect.undefined,
      ensureReady: () => Effect.succeed(null),
      sessionKey: () => undefined,
      recordSessionKey: () => {},
      stopInside: () => Effect.void,
      reportExecExit: () => Effect.void,
    }),
  },
);

export const make = Effect.gen(function* () {
  const resolver = yield* ProjectRuntimeResolver;
  const runtimeService = yield* RuntimeService;
  const processContext = yield* Effect.context<ProcessRunner>();
  const sessionKeys = new Map<ProviderSessionId, string>();

  const target: RuntimeSessionsShape["target"] = Effect.fn("RuntimeSessions.target")(
    function* (input) {
      const resolution = yield* resolver.resolve({
        projectId: input.projectId,
        workspaceRoot: input.workspaceRoot,
      });
      if (resolution.kind === "host") return undefined;
      if (resolution.kind === "missing") {
        return yield* new RuntimeMissingError({
          projectId: input.projectId,
          runtimeId: resolution.runtimeId,
        });
      }
      const { runtime, runtimeId } = resolution;
      if (!projectRuntimeRoutes(runtime).agents) return undefined;
      if (input.driver === undefined || !RUNTIME_DRIVERS.has(input.driver)) {
        return yield* new RuntimeProviderUnsupportedError({
          providerLabel: (input.driver && PROVIDER_DISPLAY_NAMES[input.driver]) ?? input.instanceId,
          runtimeDisplayName: runtime.displayName,
        });
      }
      const projectTarget: ProjectRuntimeTarget = {
        projectId: input.projectId,
        runtimeId,
        projectRoot: input.workspaceRoot,
        runtime,
      };
      if (input.customHomePath === undefined) return projectTarget;
      const label = input.driver === "codex" ? "codexHome" : "claudeHome";
      return { ...projectTarget, instanceHome: { label, hostPath: input.customHomePath } };
    },
  );

  return RuntimeSessions.of({
    target,
    ensureReady: runtimeService.ensureReady,
    sessionKey: (providerSessionId) => sessionKeys.get(providerSessionId),
    recordSessionKey: (providerSessionId, key) => void sessionKeys.set(providerSessionId, key),
    stopInside: Effect.fn("RuntimeSessions.stopInside")((input) =>
      stopInsideRuntime(input).pipe(Effect.provideContext(processContext), Effect.ignore),
    ),
    reportExecExit: Effect.fn("RuntimeSessions.reportExecExit")((input) =>
      runtimeService.reportExecExit(input).pipe(Effect.ignore),
    ),
  });
});

export const layer = Layer.effect(RuntimeSessions, make);

const sessionKeyOf = (runtime: ProjectRuntimeTarget | undefined) =>
  runtime === undefined ? HOST_RUNTIME_KEY : runtimeKey(runtime.runtimeId, runtime.projectRoot);

export interface RuntimeStartNotice {
  readonly eventSink: Pick<EventSinkV2Shape, "writeIfRunCurrent">;
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly run: OrchestrationV2Run;
  readonly attempt: OrchestrationV2RunAttempt;
  readonly rootNode: OrchestrationV2ExecutionNode;
  readonly providerThreadId: OrchestrationV2ProviderThread["id"];
}

const writeRuntimeNotice = Effect.fn("RuntimeSessions.writeRuntimeNotice")(function* (
  notice: RuntimeStartNotice,
  content: {
    readonly signal: string;
    readonly title: string;
    readonly message: string;
    readonly level: "info" | "warning";
  },
) {
  const { run, attempt, rootNode, idAllocator } = notice;
  const now = yield* DateTime.now;
  const item: OrchestrationV2TurnItem = {
    id: idAllocator.derive.runSignalTurnItem({ runId: run.id, signal: content.signal }),
    threadId: run.threadId,
    runId: run.id,
    nodeId: rootNode.id,
    providerThreadId: notice.providerThreadId,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    // The sink places the item after the run's existing ones.
    ordinal: 0,
    status: "completed",
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    title: content.title,
    type: "system_notice",
    message: content.message,
    level: content.level,
  };
  const event = {
    id: yield* idAllocator.allocate.event({ threadId: run.threadId }),
    type: "turn-item.updated",
    threadId: run.threadId,
    runId: run.id,
    nodeId: rootNode.id,
    providerInstanceId: run.providerInstanceId,
    occurredAt: now,
    payload: item,
  } satisfies OrchestrationV2DomainEvent;
  yield* notice.eventSink.writeIfRunCurrent({
    threadId: run.threadId,
    runId: run.id,
    activeAttemptId: attempt.id,
    expectedStatus: "starting",
    events: [event],
  });
});

export const prepareRuntimeSession = Effect.fn("RuntimeSessions.prepare")(function* (input: {
  readonly runtimeSessions: RuntimeSessionsShape;
  readonly providerSessions: Pick<ProviderSessionManagerV2Shape, "isLive" | "release">;
  readonly policy: Pick<ProviderAdapterV2RuntimePolicy, "runtime">;
  readonly projectId: ProjectId;
  readonly providerSessionId: ProviderSessionId;
  /** Set where a notice can tell the user the provider's default home isn't shared. */
  readonly driver?: ProviderDriverKind;
  readonly notice?: RuntimeStartNotice;
}) {
  const { runtimeSessions, providerSessions, providerSessionId } = input;
  const runtime = input.policy.runtime;
  const key = sessionKeyOf(runtime);
  const recordedKey = runtimeSessions.sessionKey(providerSessionId) ?? HOST_RUNTIME_KEY;
  // A host session that never ran in a runtime needs no check at all.
  if (key === HOST_RUNTIME_KEY && recordedKey === HOST_RUNTIME_KEY) return;
  let live = yield* providerSessions.isLive(providerSessionId);
  if (live && recordedKey !== key) {
    yield* providerSessions
      .release({
        providerSessionId,
        reason: "manual_shutdown",
        detail: "The project's Run in setting changed.",
      })
      .pipe(Effect.ignore);
    live = false;
  }
  // A live process in the runtime proves it is up, so warm turns skip the status exec.
  if (live) return;
  runtimeSessions.recordSessionKey(providerSessionId, key);
  if (runtime === undefined) return;
  const { notice, driver } = input;
  const displayName = runtime.runtime.displayName;
  const defaultHome =
    runtime.instanceHome !== undefined
      ? undefined
      : driver === "codex"
        ? ("codexHome" as const)
        : driver === "claudeAgent"
          ? ("claudeHome" as const)
          : undefined;
  const ready = yield* runtimeSessions.ensureReady({
    projectId: input.projectId,
    ...(runtime.instanceHome === undefined ? {} : { extraPaths: [runtime.instanceHome] }),
    ...(defaultHome === undefined ? {} : { defaultHome }),
    onProgress: (event) =>
      notice === undefined || event._tag !== "starting"
        ? Effect.void
        : writeRuntimeNotice(notice, {
            signal: "runtime-start",
            title: "Starting runtime",
            message: `Starting ${displayName}…`,
            level: "info",
          }).pipe(Effect.ignore),
  });
  if (notice === undefined || driver === undefined) return;
  for (const home of ready?.pathCheck.unsharedHomes ?? []) {
    yield* writeRuntimeNotice(notice, {
      signal: `runtime-unshared-${home.label}`,
      title: "Runtime can't see provider history",
      message: formatUnsharedHomeWarning(
        displayName,
        PROVIDER_DISPLAY_NAMES[driver] ?? driver,
        home,
      ),
      level: "warning",
    }).pipe(Effect.ignore);
  }
});

export const runtimeFailureTitle = (code: string): string => {
  switch (code) {
    case PROJECT_RUNTIME_PROVIDER_UNSUPPORTED_CODE:
      return "Not supported in a runtime";
    case PROJECT_RUNTIME_MISSING_CODE:
      return "Runtime not configured";
    case PROJECT_RUNTIME_START_FAILED_CODE:
      return "Runtime didn't start";
    case PROJECT_RUNTIME_START_NOT_APPROVED_CODE:
      return "Runtime is stopped";
    case PROJECT_RUNTIME_PATH_CHECK_FAILED_CODE:
      return "Runtime is missing a shared folder";
    case PROJECT_RUNTIME_EXEC_FAILED_CODE:
      return "Runtime command failed";
    default:
      return "Runtime problem";
  }
};

/**
 * Moves a thread to the session of its project's current Run in; any other stored id stays.
 * `fresh` runs only when the stored id is missing or derived, since it can read the project.
 */
export const keepProviderSessionId = <E, R>(
  stored: ProviderSessionId | null | undefined,
  fresh: Effect.Effect<ProviderSessionId, E, R>,
  providerInstanceId: ProviderInstanceId,
): Effect.Effect<ProviderSessionId, E, R> => {
  if (stored == null) return fresh;
  const sharedPrefix = IdAllocator.derive.providerSession({ providerInstanceId });
  const isDerivedShared = stored === sharedPrefix || stored.startsWith(`${sharedPrefix}:`);
  return isDerivedShared ? fresh : Effect.succeed(stored);
};

type RuntimeMcpPolicy = Pick<ProviderAdapterV2RuntimePolicy, "runtime">;

export const runtimeMcpEndpoint = (endpoint: string, policy: RuntimeMcpPolicy): string => {
  const hostAddress = policy.runtime?.runtime.hostAddress;
  if (hostAddress === undefined) return endpoint;
  const url = new URL(endpoint);
  url.hostname = hostAddress;
  return url.toString();
};

export const withRuntimeMcpEndpoint = (
  mcpSession: McpProviderSessionConfig | undefined,
  policy: RuntimeMcpPolicy,
): McpProviderSessionConfig | undefined => {
  if (mcpSession === undefined || policy.runtime?.runtime.hostAddress === undefined) {
    return mcpSession;
  }
  return { ...mcpSession, endpoint: runtimeMcpEndpoint(mcpSession.endpoint, policy) };
};

/** Paths sent into the runtime are mapped; the same value with no runtime stays as it is. */
export const runtimeCwd = <Cwd extends string | null | undefined>(
  cwd: Cwd,
  runtime: ProjectRuntimeTarget | undefined,
): Cwd =>
  runtime === undefined || cwd == null ? cwd : (toRuntimePath(runtime.runtime.pathMap, cwd) as Cwd);
