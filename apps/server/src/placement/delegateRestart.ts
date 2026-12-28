import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isDelegatedAppThread,
  isProviderNativeSubagentThread,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import {
  DEFAULT_WEEKLY_MOVE_SLACK_SESSIONS,
  type PlacementPolicy,
} from "@t3tools/contracts/placement";
import {
  PLACEMENT_LIMIT_WAIT_MS,
  placementAcceptsNewWork,
  type PlacementProfileDecision,
  placementWaitsForReset,
  sameEntry,
} from "@t3tools/shared/placement";
import { isUsageSpent } from "@t3tools/shared/usageLimits";
import { MODEL_NOT_FOUND_FAILURE_CODE } from "@t3tools/provider-core/server/failure";

/** Restarts of one delegate counted against the cap fall in this rolling window. */
const RESTART_WINDOW_MS = 60 * 60_000;
const RESTART_MAX_ATTEMPTS_PER_HOUR = 3;
/** The wait before the first, second and third restart within the window. */
export const RESTART_BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;
/** A delegate whose run ended longer ago than this is left for its owner. */
export const RESTART_MAX_AGE_MS = 6 * 60 * 60_000;
/** Without a reported reset, a usage-limited account is not retried sooner than this. */
const USAGE_LIMIT_SAME_ACCOUNT_COOLDOWN_MS = 10 * 60_000;

export type RestartCause =
  | "usage_limit"
  | "unroutable_model"
  | "provider_error"
  | "transport_error"
  | "host_restart"
  | "interrupted"
  | "unknown_error";

const CAUSE_LABELS: Record<RestartCause, string> = {
  usage_limit: "usage limit",
  unroutable_model: "a model its provider could not route",
  provider_error: "provider error",
  transport_error: "transport error",
  host_restart: "host restart",
  interrupted: "unexpected interruption",
  unknown_error: "unexpected failure",
};

/** App-owned delegates (local or remote); excludes provider-native subagents that cannot take messages. */
export const isRestartableDelegate = (thread: OrchestrationV2ThreadShell): boolean =>
  isDelegatedAppThread(thread) && !isProviderNativeSubagentThread(thread);

// Errors a retry cannot fix: credentials, billing, a bad request, or a person's cancellation.
const NON_RETRYABLE_PATTERNS = [
  "permission denied",
  "permission_error",
  "validation_error",
  "authentication_error",
  "invalid_request_error",
  "invalid api key",
  "invalid_api_key",
  "api key is invalid",
  "unauthorized",
  "forbidden",
  "401 ",
  "status 401",
  "http 401",
  "402 ",
  "status 402",
  "status: 402",
  "status=402",
  "http 402",
  "error 402",
  "code 402",
  "payment required",
  "payment_required",
  "billing",
  "insufficient credit",
  "insufficient_credits",
  "insufficient balance",
  "insufficient_balance",
  "insufficient account funds",
  "insufficient funds",
  "insufficient_funds",
  "credit balance",
  "out of credits",
  "purchase credits",
  "spend limit",
  "account suspended",
  "403 ",
  "status 403",
  "http 403",
  "400 bad request",
  "status 400",
  "bad request",
  "model not found",
  "unknown model",
  "not configured",
  "unsupported model",
  "invalid model",
  "context length exceeded",
  "prompt is too long",
  "stopped by user",
  "canceled by user",
  "cancelled by user",
  "user cancelled",
  "user canceled",
];

function isNonRetryableError(error: string): boolean {
  const lower = error.toLowerCase();
  return lower.length > 0 && NON_RETRYABLE_PATTERNS.some((pattern) => lower.includes(pattern));
}

const isHostRestartError = (lower: string) =>
  lower.includes("server restart") ||
  lower.includes("restarted") ||
  lower.includes("shut down") ||
  lower.includes("shutdown") ||
  lower.includes("recovered");

/**
 * Why a stopped run is worth restarting, or null when it is not. Runs the adapters end for
 * stalling arrive here as transport or provider failures.
 */
export function classifyRestartCause(
  thread: Pick<
    OrchestrationV2ThreadShell,
    "status" | "lastErrorClass" | "lastErrorCode" | "lastError"
  >,
): RestartCause | null {
  // Another account can run it, though the request reads as a non-retryable bad request.
  if (thread.status === "failed" && thread.lastErrorCode === MODEL_NOT_FOUND_FAILURE_CODE) {
    return "unroutable_model";
  }
  // So can it when this one is out of credit, which reads as a billing error.
  if (thread.status === "failed" && thread.lastErrorClass === "usage_limit") return "usage_limit";
  const error = typeof thread.lastError === "string" ? thread.lastError : "";
  if (isNonRetryableError(error)) return null;
  const lower = error.toLowerCase();
  switch (thread.status) {
    case "failed":
      switch (thread.lastErrorClass ?? "unknown") {
        case "transport_error":
          return "transport_error";
        case "provider_error":
          return "provider_error";
        case "unknown":
          return "unknown_error";
        default:
          return null;
      }
    // A bare cancellation is a person or the parent; only a host restart is unexpected.
    case "cancelled":
      return isHostRestartError(lower) ? "host_restart" : null;
    case "interrupted":
      return isHostRestartError(lower) ? "host_restart" : "interrupted";
    default:
      return null;
  }
}

/** One automatic restart this server made, or gave up making, for a delegate's failed run. */
export interface RestartRecord {
  readonly runId: string;
  readonly at: number;
  readonly state: "continued" | "gave_up";
}

export type DelegateRestartOutcome =
  | { readonly type: "not_eligible" }
  | { readonly type: "already_continued" }
  | { readonly type: "already_gave_up" }
  | { readonly type: "waiting_for_reset" }
  | { readonly type: "backoff"; readonly readyAt: number }
  | { readonly type: "waiting_for_capacity" }
  | { readonly type: "gave_up"; readonly cause: RestartCause; readonly reason: string }
  | {
      readonly type: "restart";
      readonly to: ModelSelection;
      readonly cause: RestartCause;
      readonly attempt: number;
      readonly reason: string;
      readonly prompt: string;
    };

function restartReason(
  cause: RestartCause,
  from: ModelSelection,
  to: ModelSelection,
  attempt: number,
) {
  const of = `attempt ${attempt} of ${RESTART_MAX_ATTEMPTS_PER_HOUR}`;
  return sameEntry(from, to)
    ? `Restarting delegate after ${CAUSE_LABELS[cause]} (${of}).`
    : `Restarting delegate on ${to.model} after ${CAUSE_LABELS[cause]} on ${from.model} (${of}).`;
}

function restartPrompt(from: ModelSelection, to: ModelSelection, reason: string) {
  const summary = reason.trim().replace(/\.$/, "");
  const finish =
    "Inspect the current workspace and conversation state, then continue where you left off and finish the delegated task.";
  return sameEntry(from, to)
    ? `Your previous run stopped before finishing (${summary}). ${finish}`
    : `Your previous run on ${from.model} stopped before finishing (${summary}). You are continuing on ${to.model}. ${finish}`;
}

/**
 * Whether a thread on an exhausted entry waits for its limits to reset instead of moving: every
 * spent window resets within PLACEMENT_LIMIT_WAIT_MS and no other entry is about to waste its
 * weekly allowance.
 */
function entryWaitsForReset(
  decision: PlacementProfileDecision,
  current: ModelSelection,
  policy: PlacementPolicy,
  now: number,
) {
  const limit = policy.weeklyMoveSlackSessions ?? DEFAULT_WEEKLY_MOVE_SLACK_SESSIONS;
  let own: PlacementProfileDecision["ranked"][number] | undefined;
  for (const entry of decision.ranked) {
    if (sameEntry(entry.selection, current)) {
      own = entry;
    } else if (
      entry.state === "promoted" &&
      placementAcceptsNewWork(entry) &&
      entry.weeklySlackSessions !== undefined &&
      entry.weeklySlackSessions <= limit
    ) {
      return false;
    }
  }
  if (own?.state !== "exhausted") return false;
  let spent = false;
  for (const window of [own.session, own.weekly]) {
    if (window === undefined || !isUsageSpent(window.usedPercent)) continue;
    const reset = Date.parse(window.resetsAt ?? "");
    if (!Number.isFinite(reset) || reset - now > PLACEMENT_LIMIT_WAIT_MS) return false;
    spent = true;
  }
  return spent;
}

function restartTarget(input: {
  readonly cause: RestartCause;
  readonly current: ModelSelection;
  readonly decision: PlacementProfileDecision;
  readonly failedAt: number;
  readonly usageLimitResetAt: number;
  readonly limitLifted: boolean;
  readonly now: number;
}): ModelSelection | null {
  const other = () =>
    input.decision.ranked.find(
      (entry) => !sameEntry(entry.selection, input.current) && placementAcceptsNewWork(entry),
    )?.selection ?? null;
  if (input.cause !== "usage_limit") return input.decision.next;
  const own = input.decision.ranked.find((entry) => sameEntry(entry.selection, input.current));
  if (input.limitLifted && own && placementAcceptsNewWork(own)) return own.selection;
  if (Number.isFinite(input.usageLimitResetAt)) {
    return input.usageLimitResetAt <= input.now ? input.decision.next : other();
  }
  const next = input.decision.next;
  if (
    next !== null &&
    (!sameEntry(next, input.current) ||
      input.now - input.failedAt >= USAGE_LIMIT_SAME_ACCOUNT_COOLDOWN_MS)
  ) {
    return next;
  }
  return other();
}

/**
 * Whether a stopped delegate in a placement profile restarts now, waits, gives up, or is left
 * alone. `history` holds this thread's earlier restarts, oldest first. The caller has already
 * checked that nobody is waiting on the thread (stop, settle, snooze, owner input, parent).
 */
export function evaluateDelegateRestart(input: {
  readonly thread: Pick<
    OrchestrationV2ThreadShell,
    "status" | "lastErrorClass" | "lastErrorCode" | "lastError" | "latestRunId" | "modelSelection"
  >;
  readonly failedAt: number;
  readonly usageLimitResetAt: number;
  /** The account that stopped the run may take work again before that reset. */
  readonly limitLifted?: boolean;
  readonly decision: PlacementProfileDecision;
  readonly policy: PlacementPolicy;
  readonly history: ReadonlyArray<RestartRecord>;
  readonly now: number;
}): DelegateRestartOutcome {
  const { thread, decision, policy, history, now } = input;
  const cause = classifyRestartCause(thread);
  if (cause === null || thread.latestRunId === null) return { type: "not_eligible" };
  const failedAt = Math.min(input.failedAt, now);
  if (now - failedAt > RESTART_MAX_AGE_MS) return { type: "not_eligible" };
  const runId = thread.latestRunId;
  if (history.some((record) => record.runId === runId && record.state === "gave_up")) {
    return { type: "already_gave_up" };
  }
  if (history.some((record) => record.runId === runId && record.state === "continued")) {
    return { type: "already_continued" };
  }
  const recent = history.filter(
    (record) => record.state === "continued" && record.at >= now - RESTART_WINDOW_MS,
  );
  // The cap goes first so a looping delegate cannot sit waiting on a near reset.
  if (recent.length >= RESTART_MAX_ATTEMPTS_PER_HOUR) {
    return {
      type: "gave_up",
      cause,
      reason: `Stopped restarting delegate after ${recent.length} attempts in the last hour (last stop: ${CAUSE_LABELS[cause]}).`,
    };
  }
  const current = thread.modelSelection;
  const to = restartTarget({
    cause,
    current,
    decision,
    failedAt,
    usageLimitResetAt: input.usageLimitResetAt,
    limitLifted: input.limitLifted === true,
    now,
  });
  const resumesHere =
    input.limitLifted === true && cause === "usage_limit" && to !== null && sameEntry(to, current);
  if (
    !resumesHere &&
    cause === "usage_limit" &&
    (entryWaitsForReset(decision, current, policy, now) ||
      (input.usageLimitResetAt > now &&
        placementWaitsForReset({
          decision,
          policy,
          current,
          failedAtMs: failedAt,
          resetAtMs: input.usageLimitResetAt,
        })))
  ) {
    return { type: "waiting_for_reset" };
  }
  // Another account fixes a spent or unroutable one at once; waiting only lets its parent move on.
  const movesOffAccount =
    to !== null &&
    (cause === "usage_limit" || cause === "unroutable_model") &&
    !sameEntry(to, current);
  const anchor = Math.max(recent.at(-1)?.at ?? failedAt, failedAt);
  const readyAt =
    anchor + (movesOffAccount || resumesHere ? 0 : RESTART_BACKOFF_MS[recent.length]!);
  if (now < readyAt) return { type: "backoff", readyAt };
  if (to === null) return { type: "waiting_for_capacity" };
  const attempt = recent.length + 1;
  const reason = restartReason(cause, current, to, attempt);
  return {
    type: "restart",
    to,
    cause,
    attempt,
    reason,
    prompt: restartPrompt(current, to, reason),
  };
}
