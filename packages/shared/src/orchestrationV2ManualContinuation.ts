import {
  isDeliveredProviderTurn,
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { RunId } from "@t3tools/contracts/baseSchemas";

export const MANUAL_RETRY_PROMPT =
  "Retry the interrupted task from the last verified step. Use the conversation history to recover the original request, then finish and verify all remaining authorized work now. " +
  "The failure was not a request to pause. Do not stop at a recap or a plan. Respect my latest instructions, scope and approvals. " +
  "Check what completed and what is still running before acting. Do not repeat completed, running or uncertain state-changing actions. " +
  "If one step is blocked, continue independent work. Report verified results and any concrete blocker that still prevents completion.";

const SWARM_LEAD_COMMAND_RE = /^\/swarm(?:\s|$)/iu;
const SWARM_LEAD_DELEGATION_PREFIX =
  "Use the provider's native swarm if available. Otherwise use T3 Code's delegate_task to delegate this task.";

type ContinuationRunLink = Pick<
  OrchestrationV2Run,
  "restartContinuationOfRunId" | "manualContinuationOfRunId" | "usageLimitContinuationOfRunId"
>;

export function continuationSourceRunId(run: ContinuationRunLink | undefined): RunId | undefined {
  return (
    run?.restartContinuationOfRunId ??
    run?.manualContinuationOfRunId ??
    run?.usageLimitContinuationOfRunId
  );
}

/** Walks restart/manual/usage-limit continuation links back to the originating run. */
export function rootContinuationRun<T extends Pick<OrchestrationV2Run, "id"> & ContinuationRunLink>(
  run: T,
  runs: ReadonlyArray<T>,
): T {
  const runsById = new Map(runs.map((candidate) => [candidate.id, candidate]));
  let current = run;
  const visited = new Set<RunId>([current.id]);
  for (;;) {
    const sourceId = continuationSourceRunId(current);
    if (sourceId === undefined || visited.has(sourceId)) return current;
    const source = runsById.get(sourceId);
    if (source === undefined) return current;
    visited.add(sourceId);
    current = source;
  }
}

/** Returns rootRunId plus every non-rolled-back continuation run whose chain leads back to rootRunId. */
export function continuationChainRunIds<
  T extends Pick<OrchestrationV2Run, "id"> &
    ContinuationRunLink & { readonly status?: OrchestrationV2Run["status"] },
>(rootRunId: RunId, runs: ReadonlyArray<T>): ReadonlySet<RunId> {
  const runsById = new Map(runs.map((candidate) => [candidate.id, candidate]));
  const chain = new Set<RunId>([rootRunId]);
  const leadsToRoot = (run: T): boolean => {
    const visited = new Set<RunId>();
    let current: T | undefined = run;
    while (current !== undefined && !visited.has(current.id)) {
      if (chain.has(current.id)) return true;
      visited.add(current.id);
      const sourceId = continuationSourceRunId(current);
      if (sourceId === undefined) return false;
      current = runsById.get(sourceId);
    }
    return false;
  };
  for (const run of runs) {
    if (run.status === "rolled_back") continue;
    if (leadsToRoot(run)) chain.add(run.id);
  }
  return chain;
}

/** Latest non-rolled-back run in rootRunId's continuation chain (or rootRunId itself). */
export function latestContinuationRun<
  T extends Pick<OrchestrationV2Run, "id" | "ordinal" | "status"> & ContinuationRunLink,
>(rootRunId: RunId, runs: ReadonlyArray<T>): T | undefined {
  const chain = continuationChainRunIds(rootRunId, runs);
  let latest: T | undefined;
  for (const run of runs) {
    if (!chain.has(run.id) || run.status === "rolled_back") continue;
    if (latest === undefined || run.ordinal >= latest.ordinal) latest = run;
  }
  return latest ?? runs.find((run) => run.id === rootRunId);
}

export function isSwarmLeadMessage(
  message: Pick<OrchestrationV2ConversationMessage, "text" | "context"> | undefined,
): boolean {
  if (message === undefined) return false;
  const mode = message.context?.team?.mode;
  if (mode === "swarm" || mode === "compare") return true;
  if (message.context?.team !== undefined) return false;
  const trimmed = message.text.trim();
  return SWARM_LEAD_COMMAND_RE.test(trimmed) || trimmed.startsWith(SWARM_LEAD_DELEGATION_PREFIX);
}

export function supportsManualFailureRetry(
  failure: OrchestrationV2ProviderFailure | null,
): boolean {
  return (
    failure !== null &&
    failure.code !== ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE &&
    (failure.class === "usage_limit" ||
      failure.class === "provider_error" ||
      failure.class === "transport_error" ||
      failure.class === "unknown")
  );
}

export const AUTOMATIC_RETRY_LOOP_WINDOW_MS = 5 * 60 * 1_000;
export const AUTOMATIC_CRASH_RETRY_DELAYS_MS: ReadonlyArray<number> = [0, 3_000, 10_000];
export const AUTOMATIC_OUTAGE_RETRY_DELAYS_MS: ReadonlyArray<number> = [3_000, 15_000, 45_000];

const NON_RETRYABLE_AUTO_CODES = new Set([
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  "BINVALID_ARGUMENT",
  "-32000",
  "-32002",
  "subscription_sharing_unsupported_capability",
  "provider_storage_full",
  "invalid_encrypted_content",
]);

const NON_RETRYABLE_AUTO_MESSAGE_RE =
  /\b(?:The agent did not accept the model|Sign in with ChatGPT|The provider needs you to sign in|no space left on device|database or disk is full|SQLITE_FULL|SQLITE_IOERR|invalid_encrypted_content|subscription_sharing_unsupported_capability|BINVALID_ARGUMENT|access_denied)\b|\b(?:HTTP|status)["']?\s*[:=]?\s*(?:400|401|403|404|413|422)\b|\bunexpected status (?:400|401|403|404|413|422)\b/iu;

const OUTAGE_OR_RATE_LIMIT_CODES = new Set([
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "NETWORK_ERROR",
  "STREAM_IDLE_TIMEOUT",
  "429",
  "502",
  "503",
  "504",
  "529",
]);

const OUTAGE_OR_RATE_LIMIT_MESSAGE_RE =
  /\b(?:ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|error sending request|idle timeout|timed out|TLS|SSL|certificate|Could not renew|SQLITE_BUSY|sent nothing for \d+ minutes?|429|502|503|504|529|Too Many Requests|Service Unavailable|Bad Gateway|Gateway Timeout)\b/iu;

/**
 * True for transient outages (DNS, offline/timeouts, 429/5xx, silence timeouts, SQLITE_BUSY,
 * session renewal blips) that benefit from longer retry spacing than a fast process crash.
 */
export function isOutageOrRateLimitFailure(
  failure: OrchestrationV2ProviderFailure | null,
): boolean {
  if (failure === null) return false;
  if (failure.code !== null && OUTAGE_OR_RATE_LIMIT_CODES.has(failure.code)) return true;
  return OUTAGE_OR_RATE_LIMIT_MESSAGE_RE.test(failure.message);
}

/**
 * Retryable provider/transport/runtime failures that any eligible agent can recover from
 * automatically. Excludes usage_limit (handled by usageLimitRecovery), permanent auth/validation/
 * model/storage/4xx errors, explicit retryable===false failures, and interactive verification gates.
 */
export function supportsAutomaticFailureRetry(
  failure: OrchestrationV2ProviderFailure | null,
): boolean {
  return (
    failure !== null &&
    failure.retryable !== false &&
    failure.verificationUrl === undefined &&
    (failure.code === null || !NON_RETRYABLE_AUTO_CODES.has(failure.code)) &&
    (failure.class === "provider_error" ||
      failure.class === "transport_error" ||
      failure.class === "unknown") &&
    !NON_RETRYABLE_AUTO_MESSAGE_RE.test(failure.message)
  );
}

export const supportsAutomaticLeadFailureRetry = supportsAutomaticFailureRetry;

/** Returns the bounded backoff delay for the given zero-based retry count, or undefined when capped. */
export function automaticFailureRetryDelayMsForCount(
  failure: OrchestrationV2ProviderFailure | null,
  retries: number,
): number | undefined {
  const schedule = isOutageOrRateLimitFailure(failure)
    ? AUTOMATIC_OUTAGE_RETRY_DELAYS_MS
    : AUTOMATIC_CRASH_RETRY_DELAYS_MS;
  return schedule[retries];
}

export function unsentContinuationSource(
  run: ContinuationRunLink | undefined,
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts" | "providerTurns">,
) {
  let sourceId = continuationSourceRunId(run);
  if (sourceId === undefined) return undefined;
  const runs = new Map(projection.runs.map((source) => [source.id, source]));
  const acceptedAttempts = new Set(
    projection.providerTurns.filter(isDeliveredProviderTurn).map((turn) => turn.runAttemptId),
  );
  const latestAttempt = (
    runId: OrchestrationV2Run["id"],
    matches: (attempt: (typeof projection.attempts)[number]) => boolean,
  ) =>
    Math.max(
      0,
      ...projection.attempts
        .filter((attempt) => attempt.runId === runId && matches(attempt))
        .map((attempt) => attempt.attemptOrdinal),
    );
  const visited = new Set<OrchestrationV2Run["id"]>();
  while (sourceId !== undefined && !visited.has(sourceId)) {
    visited.add(sourceId);
    const source = runs.get(sourceId);
    if (source === undefined) return undefined;
    const accepted = latestAttempt(sourceId, (attempt) => acceptedAttempts.has(attempt.id));
    // An accepted attempt delivered everything before it; only a later steering restart's message is unsent.
    const restarted = latestAttempt(sourceId, (attempt) => attempt.reason === "steering_restart");
    if (restarted > accepted) return source;
    if (accepted > 0) return undefined;
    const nextSourceId = continuationSourceRunId(source);
    if (nextSourceId === undefined) return source;
    sourceId = nextSourceId;
  }
  return undefined;
}

export function unsentManualContinuationSource(
  run: Pick<OrchestrationV2Run, "manualContinuationOfRunId"> | undefined,
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts" | "providerTurns">,
) {
  if (run?.manualContinuationOfRunId === undefined) return undefined;
  return unsentContinuationSource(
    {
      manualContinuationOfRunId: run.manualContinuationOfRunId,
      restartContinuationOfRunId: undefined,
      usageLimitContinuationOfRunId: undefined,
    },
    projection,
  );
}
