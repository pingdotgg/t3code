import {
  ProjectionStoreThreadNotFoundError,
  type ProjectionRecordField,
  type ProjectionRecordFilter,
} from "../orchestration-v2/ProjectionStore.ts";
import { CommandId, EnvironmentId, ThreadId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  isProviderNativeSubagentThread,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  orchestratorMcpReadOnlySubagentSend,
} from "@t3tools/contracts/orchestratorMcp";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  isRuntimeModeAbove,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import {
  hasThreadLinks,
  parseThreadLinkHref,
  threadLinkCandidates,
  threadLinkRefs,
} from "@t3tools/shared/threadLinks";
import { hasPendingBackgroundSubagent } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { OrchestratorV2Error } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { resolveInteractionMode, resolveRuntimeMode } from "./delegatedTaskModes.ts";
import { fencingLinkOrigin } from "./linkOrigin.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";

const isThreadNotFoundError = Schema.is(ProjectionStoreThreadNotFoundError);

const delegatedTaskPrefix = "thread:delegated-task:";

const launchHash = /^[0-9a-f]{64}$/;

const encodedDelegatedTaskId = (threadId: ThreadId) => {
  if (!threadId.startsWith(delegatedTaskPrefix)) return null;
  const rest = threadId.slice(delegatedTaskPrefix.length);
  // encodeURIComponent throws on lone surrogates, which a JSON string can carry.
  if (!rest.isWellFormed()) return null;
  const encoded = encodeURIComponent(rest);
  return encoded === rest ? null : ThreadId.make(`${delegatedTaskPrefix}${encoded}`);
};

// Reads only: a copied id with raw colons names the stored encoded id; a partly encoded one stays ambiguous.
export const readableDelegatedTaskId = (threadId: ThreadId) => {
  const rest = threadId.slice(delegatedTaskPrefix.length);
  return rest.includes(":") && !rest.includes("%") ? encodedDelegatedTaskId(threadId) : null;
};

const suggestedThreadId = (threadId: ThreadId) => {
  if (launchHash.test(threadId)) return ThreadId.make(`mcp:launch:${threadId}`);
  if (!threadId.startsWith(delegatedTaskPrefix)) return ThreadId.make(`mcp:${threadId}`);
  return encodedDelegatedTaskId(threadId);
};

// Attached-thread context ids are the thread id behind a `thread_` kind prefix.
const attachedThreadContextPrefix = "thread_";

// A pasted link (bare, Markdown, or hosted) names its thread; only this environment's can be read here.
const candidateThreadIds = (threadId: ThreadId, environmentId: EnvironmentId) => {
  if (!hasThreadLinks(threadId)) {
    const ids = [threadId];
    if (
      threadId.startsWith(attachedThreadContextPrefix) &&
      threadId.length > attachedThreadContextPrefix.length
    ) {
      ids.push(ThreadId.make(threadId.slice(attachedThreadContextPrefix.length)));
    }
    return ids.flatMap((id) => {
      const suggested = suggestedThreadId(id);
      const candidates = suggested === null ? [] : [suggested];
      return id === threadId ? candidates : [id, ...candidates];
    });
  }
  const link = parseThreadLinkHref(threadId);
  const refs =
    link === null
      ? threadLinkRefs(threadId, environmentId)
      : threadLinkCandidates(link, environmentId);
  return refs.filter((ref) => ref.environmentId === environmentId).map((ref) => ref.threadId);
};

/**
 * Agents paste bare uuids for `mcp:<uuid>` threads, bare hashes for `mcp:launch:<hash>` threads, unencoded delegated-task ids, `thread_` attached-thread context ids, and thread links.
 * The id is never rewritten, so permission checks keyed on it still hold; the miss
 * only names a live thread the caller could read by its full id. Ids from another
 * machine miss here too. The link hint is static: listing links probes peers.
 */
export const threadNotFound = Effect.fn("OrchestratorMcpService.threadNotFound")(function* (
  threads: Pick<ThreadManagement.ThreadManagementService["Service"], "getThreadShell">,
  scope: McpInvocationContext.McpInvocationScope,
  threadId: ThreadId,
  message: string,
) {
  if ((threadId as string) === (scope.environmentId as string)) {
    return yield* new OrchestratorMcpFailure({
      code: "thread_not_found",
      message: `\`${threadId}\` is this environment's id, not a thread id. In \`t3-thread://v2/<environmentId>/<threadId>\`, pass the final segment as \`threadId\`.`,
    });
  }
  const peerLinks = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  if (Option.isSome(peerLinks)) {
    const linked = yield* peerLinks.value
      .get(EnvironmentId.make(threadId))
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isSome(linked)) {
      return yield* new OrchestratorMcpFailure({
        code: "thread_not_found",
        message: `\`${threadId}\` is a linked environment's id, not a thread id. Pass it as \`environmentId\`, and pass the final segment of \`t3-thread://v2/<environmentId>/<threadId>\` as \`threadId\`.`,
      });
    }
  }
  let suggested: ThreadId | null = null;
  for (const candidate of candidateThreadIds(threadId, scope.environmentId)) {
    const shell = yield* threads.getThreadShell(candidate).pipe(Effect.orElseSucceed(() => null));
    if (shell !== null && shell.deletedAt === null) {
      suggested = candidate;
      break;
    }
  }
  if (suggested !== null && hasThreadLinks(threadId)) {
    return yield* new OrchestratorMcpFailure({
      code: "thread_not_found",
      message: `\`${threadId}\` is a thread link, not a thread id. Pass \`${suggested}\` instead.`,
    });
  }
  const mcpHint = suggested === null ? "" : ` Did you mean \`${suggested}\`?`;
  const caller =
    scope.thread === undefined
      ? null
      : yield* threads.getThreadShell(scope.thread.threadId).pipe(Effect.orElseSucceed(() => null));
  // A peer link's caller would be pointed at this machine's links, and a fenced one may not use them.
  const linksHint =
    scope.linkedEnvironments === false ||
    scope.client?.linked === true ||
    fencingLinkOrigin({ scope, caller: caller ?? undefined }) !== undefined
      ? ""
      : " Thread ids belong to one environment: for a thread on a linked one, find it with `t3_environment_links` and pass its `environmentId` to a tool that takes one.";
  return yield* new OrchestratorMcpFailure({
    code: "thread_not_found",
    message: `${message}${mcpHint}${linksHint}`,
  });
});

export const unavailable = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "The operation could not be completed.",
  });

export const dispatchFailure = (
  error: OrchestratorV2Error | ThreadManagement.ThreadManagementProviderInstanceDisabledError,
) =>
  error._tag === "ThreadManagementProviderInstanceDisabledError" ||
  error._tag === "OrchestratorRuntimeModeAboveCeilingError" ||
  error._tag === "OrchestratorProviderSelectionBusyError"
    ? new OrchestratorMcpFailure({ code: "invalid_request", message: error.message })
    : error._tag === "OrchestratorSteerBlockedByQuestionError" ||
        error._tag === "OrchestratorSubagentThreadReadOnlyError" ||
        error._tag === "OrchestratorThreadMovedError"
      ? new OrchestratorMcpFailure({ code: "thread_not_sendable", message: error.message })
      : (error._tag === "OrchestratorDispatchError" ||
            error._tag === "OrchestratorCommandRejectedError") &&
          typeof error.cause === "string" &&
          error.cause.length > 0
        ? new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: Array.from(error.cause).slice(0, 1000).join(""),
          })
        : error._tag === "OrchestratorCommandPreviouslyRejectedError"
          ? new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: Array.from(error.detail).slice(0, 1000).join(""),
            })
          : unavailable();

export interface CallerLimits {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

export type CallerThread = Pick<
  OrchestrationV2ThreadShell,
  | "id"
  | "projectId"
  | "deletedAt"
  | "archivedAt"
  | "runtimeMode"
  | "interactionMode"
  | "providerInstanceId"
  | "activeRunId"
  | "pendingBackgroundTasks"
  | "linkOrigin"
>;

export interface Caller {
  readonly scope: McpInvocationContext.McpInvocationScope;
  readonly threads: ThreadManagement.ThreadManagementService["Service"];
  readonly caller: CallerThread | undefined;
  readonly limits: CallerLimits;
}

export const readCaller = Effect.fn("mcp.readCaller")(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (!scope.capabilities.has("orchestration")) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This credential cannot control threads.",
    });
  }
  return yield* loadCaller();
});

export const loadCaller = Effect.fn("mcp.loadCaller")(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threads = yield* ThreadManagement.ThreadManagementService;
  if (scope.thread === undefined) {
    return {
      scope,
      threads,
      caller: undefined,
      limits: McpInvocationContext.clientModeCeiling(scope.client),
    } satisfies Caller;
  }
  const notFound = new OrchestratorMcpFailure({
    code: "thread_not_found",
    message: "The calling thread was not found.",
  });
  const records = yield* threads
    .getThreadRecords(scope.thread.threadId, ["runs"], {
      runStatuses: ThreadManagement.ACTIVE_RUN_STATUSES,
    })
    .pipe(
      Effect.mapError((error) =>
        error._tag === "OrchestratorProjectionError" && isThreadNotFoundError(error.cause)
          ? notFound
          : unavailable(),
      ),
    );
  if (records.thread.deletedAt !== null) {
    return yield* notFound;
  }
  const activeRun = ThreadManagement.latestActiveRun(records);
  // Active runs and archived threads need no full shell snapshot; only an idle unarchived caller
  // may still be acting from a provider background subagent.
  const caller: CallerThread | null =
    activeRun !== undefined || records.thread.archivedAt !== null
      ? {
          id: records.thread.id,
          projectId: records.thread.projectId,
          deletedAt: records.thread.deletedAt,
          archivedAt: records.thread.archivedAt,
          runtimeMode: records.thread.runtimeMode,
          interactionMode: records.thread.interactionMode,
          providerInstanceId: records.thread.providerInstanceId,
          activeRunId: activeRun?.id ?? null,
          pendingBackgroundTasks: [],
          ...(records.thread.linkOrigin === undefined
            ? {}
            : { linkOrigin: records.thread.linkOrigin }),
        }
      : yield* threads.getThreadShell(scope.thread.threadId).pipe(Effect.mapError(unavailable));
  if (caller === null || caller.deletedAt !== null) {
    return yield* notFound;
  }
  return {
    scope,
    threads,
    caller,
    limits: { runtimeMode: caller.runtimeMode, interactionMode: caller.interactionMode },
  } satisfies Caller;
});

// A peer link's approved access, not the caller's own modes, refused a target running above it.
const refusedByLinkAccess = (
  client: McpInvocationContext.McpClientCaller | undefined,
  target: Pick<OrchestrationV2ThreadShell, "runtimeMode">,
) =>
  client?.linked === true &&
  client.access !== "read-only" &&
  isRuntimeModeAbove(target.runtimeMode, client.access) &&
  (client.narrowedTo === undefined ||
    isRuntimeModeAbove(client.narrowedTo.runtimeMode, client.access));

export const assertTargetWithinLimits = (
  limits: CallerLimits,
  target: Pick<OrchestrationV2ThreadShell, "id" | "runtimeMode" | "interactionMode">,
  client?: McpInvocationContext.McpClientCaller,
) =>
  resolveRuntimeMode(limits.runtimeMode, target.runtimeMode).pipe(
    Effect.andThen(resolveInteractionMode(limits.interactionMode, target.interactionMode)),
    Effect.asVoid,
    Effect.mapError(
      (error) =>
        new OrchestratorMcpFailure({
          code: error.code,
          message: refusedByLinkAccess(client, target)
            ? `Thread "${target.id}" runs in ${target.runtimeMode}/${target.interactionMode}, above the environment link's approved ${limits.runtimeMode} access, not the caller's own mode. Link the environments again with broader access to allow this. This call does not create an approval request. Have the user act directly in the target thread through an authorized client.`
            : `Thread "${target.id}" runs in ${target.runtimeMode}/${target.interactionMode}, above this caller's ${limits.runtimeMode}/${limits.interactionMode} limit. For linked calls, this limit is also capped by the link's approved access. This call does not create an approval request. Have the user act directly in the target thread through an authorized client.`,
        }),
    ),
  );

/** Sends refuse provider-run subagents before any dispatch or claim, so the refusal can name the parent. */
export const assertSendableThread = (
  target: Pick<OrchestrationV2ThreadShell, "id" | "lineage" | "creationSource">,
  callerId: ThreadId | undefined,
) =>
  isProviderNativeSubagentThread(target)
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "thread_not_sendable",
          message: orchestratorMcpReadOnlySubagentSend({
            threadId: target.id,
            parentThreadId: target.lineage.parentThreadId,
            callerIsParent: callerId === target.lineage.parentThreadId,
          }),
        }),
      )
    : Effect.void;

/** Background subagents retain credentials until provider exit; archived threads and other instances cannot act. */
export const isLiveCallerShell = (
  shell: Pick<
    OrchestrationV2ThreadShell,
    "archivedAt" | "activeRunId" | "providerInstanceId" | "pendingBackgroundTasks"
  > | null,
  providerInstanceId: ProviderInstanceId | undefined,
) =>
  shell !== null &&
  shell.archivedAt === null &&
  shell.providerInstanceId === providerInstanceId &&
  (shell.activeRunId !== null ||
    hasPendingBackgroundSubagent(shell.pendingBackgroundTasks, providerInstanceId));

/** Thread callers need a live run or its background subagent in an unarchived thread. OAuth clients rely on their session and ceiling. */
export function assertLiveCaller({ caller, scope }: Caller) {
  if (caller === undefined) return Effect.void;
  return isLiveCallerShell(caller, scope.thread?.providerInstanceId)
    ? Effect.void
    : Effect.fail(
        new OrchestratorMcpFailure({
          code: "parent_not_active",
          message: "The calling provider no longer owns an active thread run.",
        }),
      );
}

export const assertFullAccess = (context: Caller, message: string) =>
  context.limits.runtimeMode === "full-access" && context.limits.interactionMode === "default"
    ? Effect.void
    : Effect.fail(new OrchestratorMcpFailure({ code: "capability_denied", message }));

/**
 * For work whose definition picks its own modes: the caller must hold the broadest modes a
 * thread may run in here, full access or an administrator's ceiling below it.
 */
export const assertBroadestAccess = (context: Caller, what: string) => {
  const broadest = context.scope.runtimeModeCeiling ?? "full-access";
  return !isRuntimeModeAbove(broadest, context.limits.runtimeMode) &&
    context.limits.interactionMode === "default"
    ? Effect.void
    : Effect.fail(
        new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `Only a caller with ${broadest}/default access can ${what}, because that work picks its own modes. This caller is limited to ${context.limits.runtimeMode}/${context.limits.interactionMode}.`,
        }),
      );
};

/** A linked caller may be an agent in a thread of its own, which cannot supply a target here. */
export const targetRequired = (
  scope: McpInvocationContext.McpInvocationScope,
  target: "projectId" | "threadId",
) =>
  new OrchestratorMcpFailure({
    code: "target_required",
    message:
      scope.client?.linked === true
        ? `Pass ${target} explicitly for calls to a linked environment.`
        : `Pass ${target}: this MCP client is not running inside a T3 thread.`,
  });

export const resolveProjectId = (context: Caller, projectId: ProjectId | undefined) =>
  projectId !== undefined
    ? Effect.succeed(projectId)
    : context.caller !== undefined
      ? Effect.succeed(context.caller.projectId)
      : Effect.fail(targetRequired(context.scope, "projectId"));

const resolveThreadId = (context: Caller, threadId: ThreadId | undefined) =>
  threadId !== undefined
    ? Effect.succeed(threadId)
    : context.caller !== undefined
      ? Effect.succeed(context.caller.id)
      : Effect.fail(targetRequired(context.scope, "threadId"));

export const readThread = Effect.fn("mcp.readThread")(function* <
  K extends ProjectionRecordField = never,
>(threadId?: ThreadId, fields: ReadonlyArray<K> = [], filter?: ProjectionRecordFilter) {
  const context = yield* readCaller();
  const targetId = yield* resolveThreadId(context, threadId);
  const shell = yield* context.threads.getThreadShell(targetId).pipe(Effect.mapError(unavailable));
  if (shell === null || shell.deletedAt !== null) {
    return yield* threadNotFound(
      context.threads,
      context.scope,
      targetId,
      "The thread was not found.",
    );
  }
  const projection = yield* context.threads
    .getProjectThreadRecords({ projectId: shell.projectId, threadId: targetId }, fields, {
      turnItemTypes: ["user_input_request"],
      ...filter,
    })
    .pipe(
      Effect.mapError((error) =>
        error._tag === "ThreadManagementThreadNotFoundError"
          ? new OrchestratorMcpFailure({
              code: "thread_not_found",
              message: "The thread was not found.",
            })
          : unavailable(),
      ),
    );
  return { ...context, projection };
});

// Return recoverable handles before common MCP client timeouts and T3 Connect's ~100 s idle drop.
export const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
export const MAX_WAIT_TIMEOUT_MS = 45_000;

export const validateThreadWaitTimeoutMs = (
  timeoutMs: number | undefined,
): Effect.Effect<number, OrchestratorMcpFailure> => {
  if (timeoutMs === undefined) return Effect.succeed(DEFAULT_WAIT_TIMEOUT_MS);
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1) {
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `timeoutMs (${timeoutMs}) must be between 1 and ${MAX_WAIT_TIMEOUT_MS} ms for t3_thread_wait (default ${DEFAULT_WAIT_TIMEOUT_MS}).`,
      }),
    );
  }
  if (timeoutMs > MAX_WAIT_TIMEOUT_MS) {
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `timeoutMs (${timeoutMs}) exceeds the ${MAX_WAIT_TIMEOUT_MS} ms maximum for t3_thread_wait. Pass timeoutMs <= ${MAX_WAIT_TIMEOUT_MS} (default ${DEFAULT_WAIT_TIMEOUT_MS}) and call again on timeout.`,
      }),
    );
  }
  return Effect.succeed(timeoutMs);
};

/** A fixed-length id, so a long key fits in the scratch folder name derived from it. */
export const launchCommandId = Effect.fn("mcp.launchCommandId")(function* (
  namespace: string,
  key: string,
) {
  const crypto = yield* Digest.Digest;
  // oxlint-disable-next-line effecttsgo/global-json-in-effect -- a JSON pair keeps the caller apart from the key.
  const bytes = new TextEncoder().encode(JSON.stringify([namespace, key]));
  const digest = yield* crypto.digest(Digest.sha256, bytes).pipe(Effect.mapError(unavailable));
  return CommandId.make(`mcp:launch:${Hex.encode(digest)}`);
});

export const newCommandId = Effect.fn("mcp.newCommandId")(function* () {
  const random = yield* SecureRandom.SecureRandom;
  return CommandId.make(`mcp:${yield* random.uuidV4()}`);
});
