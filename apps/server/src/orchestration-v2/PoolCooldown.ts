import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import {
  latestExecutedRun,
  latestRootProviderFailure,
  runRanAfter,
} from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import { isBufferedProviderNotification } from "./NotificationMailbox.ts";

const POOL_COOLDOWN_BACKOFF_SECONDS = [15, 30, 60] as const;
const MAX_POOL_COOLDOWN_BACKOFF_SECONDS = Math.max(...POOL_COOLDOWN_BACKOFF_SECONDS);
const POOL_COOLDOWN_EXHAUSTED =
  /\b(?:auth_unavailable|no auth available|all (?:credentials|routes|accounts)\b(?:[^.\r\n]|\.\d)*\bcooling down)\b/i;
const POOL_COOLDOWN_REASON =
  /(?:^|[^a-z0-9])(?:cool(?:ing)?[-_ ]?down|quota|rate[-_ ]?limit(?:ed|ing)?)(?:$|[^a-z0-9])/i;

function isExplicitPoolCooldownFailure(
  failure: ReturnType<typeof latestRootProviderFailure>,
): boolean {
  if (
    failure === null ||
    failure.class !== "provider_error" ||
    failure.code !== "api_error_503" ||
    failure.resetAt != null
  ) {
    return false;
  }
  return (
    POOL_COOLDOWN_EXHAUSTED.test(failure.message) && POOL_COOLDOWN_REASON.test(failure.message)
  );
}

/**
 * Durable automatic notifications that send a new prompt to the provider. Buffered provider
 * continuations drain frames the provider already produced in memory, so they neither prevent a
 * gateway request nor survive a restart.
 */
export function isAutomaticNotificationPrompt(
  message: Pick<
    OrchestrationV2ConversationMessage,
    "createdBy" | "creationSource" | "notification" | "delegatedCompletion"
  >,
): boolean {
  return (
    message.createdBy === "agent" &&
    !isBufferedProviderNotification(message) &&
    (message.notification !== undefined || message.delegatedCompletion !== undefined)
  );
}

/**
 * Whether an executed run is a non-failed buffered provider continuation. Such runs drain
 * in-memory output and are neutral for cooldown backoff; any failed run (whether explicit 503
 * pool cooldown or another provider error) still counts as the latest outcome.
 */
export function isNeutralBufferedCooldownRun(
  run: Pick<OrchestrationV2Run, "status">,
  message:
    | Pick<
        OrchestrationV2ConversationMessage,
        "createdBy" | "creationSource" | "notification" | "delegatedCompletion"
      >
    | undefined,
): boolean {
  return (
    run.status !== "failed" && message !== undefined && isBufferedProviderNotification(message)
  );
}

/**
 * Latest executed run that counts toward pool cooldown decisions, skipping neutral buffered
 * provider continuations.
 */
export function latestCooldownRelevantRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
): OrchestrationV2Run | null {
  const messagesById = new Map(
    projection.messages.map((message) => [message.id, message] as const),
  );
  const relevantRuns = projection.runs.filter(
    (run) => !isNeutralBufferedCooldownRun(run, messagesById.get(run.userMessageId)),
  );
  return latestExecutedRun(relevantRuns);
}

/**
 * Fast-path check on a possibly trimmed command projection: only threads with a failed run on
 * this provider inside the max backoff window whose latest executed run is a 503 pool cooldown,
 * a neutral buffered continuation, or missing its user message need full user-message/error
 * history to compute cooldown backoff accurately.
 */
export function needsFullCooldownHistory(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages" | "turnItems">,
  providerInstanceId: ProviderInstanceId,
  now: DateTime.Utc,
): boolean {
  const hasRecentProviderFailure = projection.runs.some(
    (run) =>
      run.status === "failed" &&
      run.providerInstanceId === providerInstanceId &&
      DateTime.isGreaterThan(
        DateTime.add(run.completedAt ?? run.requestedAt, {
          seconds: MAX_POOL_COOLDOWN_BACKOFF_SECONDS,
        }),
        now,
      ),
  );
  if (!hasRecentProviderFailure) return false;
  const latest = latestExecutedRun(projection.runs);
  if (latest === null) return false;
  if (
    latest.providerInstanceId === providerInstanceId &&
    isExplicitPoolCooldownFailure(latestRootProviderFailure(latest, projection.turnItems))
  ) {
    return true;
  }
  const latestMessage = projection.messages.find((message) => message.id === latest.userMessageId);
  return latestMessage === undefined || isNeutralBufferedCooldownRun(latest, latestMessage);
}

/**
 * Short, bounded backoff for automatic notifications when the thread's latest consecutive
 * cooldown-relevant runs failed on this provider with an explicit 503 pool cooldown and no reset
 * deadline. Neutral buffered provider continuations are skipped so they neither bypass nor reset
 * backoff escalation.
 */
export function poolCooldownBackoffUntil(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages" | "turnItems">,
  providerInstanceId: ProviderInstanceId,
  now: DateTime.Utc,
): DateTime.Utc | undefined {
  const messagesById = new Map(
    projection.messages.map((message) => [message.id, message] as const),
  );
  const relevantRuns = projection.runs.filter(
    (run) => !isNeutralBufferedCooldownRun(run, messagesById.get(run.userMessageId)),
  );
  const latest = latestExecutedRun(relevantRuns);
  const cooledDown = (run: OrchestrationV2Run) =>
    run.providerInstanceId === providerInstanceId &&
    isExplicitPoolCooldownFailure(latestRootProviderFailure(run, projection.turnItems));
  if (latest === null || !cooledDown(latest)) return undefined;
  let consecutive = 1;
  let oldest = latest;
  while (consecutive < POOL_COOLDOWN_BACKOFF_SECONDS.length) {
    const newer = oldest;
    const previous = latestExecutedRun(relevantRuns.filter((run) => runRanAfter(newer, run)));
    if (previous === null || !cooledDown(previous)) break;
    oldest = previous;
    consecutive += 1;
  }
  const delaySeconds = POOL_COOLDOWN_BACKOFF_SECONDS[consecutive - 1]!;
  const until = DateTime.add(latest.completedAt ?? latest.requestedAt, { seconds: delaySeconds });
  return DateTime.isGreaterThan(until, now) ? until : undefined;
}

/**
 * Whether an unheld queued run is an automatic notification waiting on `latest`'s provider
 * after a pool cooldown. It waits for the cooldown, not for a person, so the failure must not
 * hold it and a restart must not drop it.
 */
export function waitsOutPoolCooldown(
  run: OrchestrationV2Run,
  message: Parameters<typeof isAutomaticNotificationPrompt>[0],
  providerInstanceId: ProviderInstanceId,
  latest: OrchestrationV2Run | null,
  turnItems: OrchestrationV2ThreadProjection["turnItems"],
): boolean {
  return (
    run.queueHeld !== true &&
    isAutomaticNotificationPrompt(message) &&
    latest !== null &&
    providerInstanceId === latest.providerInstanceId &&
    isExplicitPoolCooldownFailure(latestRootProviderFailure(latest, turnItems))
  );
}
