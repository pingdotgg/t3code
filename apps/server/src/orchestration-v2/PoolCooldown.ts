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

const POOL_COOLDOWN_BACKOFF_SECONDS = [15, 30, 60] as const;
const POOL_COOLDOWN_EXHAUSTED =
  /\b(?:auth_unavailable|no auth available|all (?:credentials|routes|accounts)\b[^.\r\n]*\bcooling down)\b/i;
const POOL_COOLDOWN_REASON = /\b(?:cool(?:ing)?[- ]?down|quota|rate[-_ ]?limit(?:ed|ing)?)\b/i;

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

export function isAutomaticNotificationPrompt(
  message: Pick<
    OrchestrationV2ConversationMessage,
    "createdBy" | "notification" | "delegatedCompletion"
  >,
): boolean {
  return (
    message.createdBy === "agent" &&
    (message.notification !== undefined || message.delegatedCompletion !== undefined)
  );
}

/**
 * Short, bounded backoff for automatic notifications when the thread's latest consecutive runs
 * failed on this provider with an explicit 503 pool cooldown and no reset deadline.
 */
export function poolCooldownBackoffUntil(
  latest: OrchestrationV2Run | null,
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems">,
  providerInstanceId: ProviderInstanceId,
  now: DateTime.Utc,
): DateTime.Utc | undefined {
  const cooledDown = (run: OrchestrationV2Run) =>
    run.providerInstanceId === providerInstanceId &&
    isExplicitPoolCooldownFailure(latestRootProviderFailure(run, projection.turnItems));
  if (latest === null || !cooledDown(latest)) return undefined;
  let consecutive = 1;
  let oldest = latest;
  while (consecutive < POOL_COOLDOWN_BACKOFF_SECONDS.length) {
    const newer = oldest;
    const previous = latestExecutedRun(projection.runs.filter((run) => runRanAfter(newer, run)));
    if (previous === null || !cooledDown(previous)) break;
    oldest = previous;
    consecutive += 1;
  }
  const delaySeconds = POOL_COOLDOWN_BACKOFF_SECONDS[consecutive - 1]!;
  const until = DateTime.add(latest.completedAt ?? latest.requestedAt, { seconds: delaySeconds });
  return DateTime.isGreaterThan(until, now) ? until : undefined;
}

/**
 * Whether a queued run is an automatic notification that arrived after `latest` failed with a pool
 * cooldown. It waits for the cooldown, not for a person, so the failure must not hold it.
 */
export function waitsOutPoolCooldown(
  run: OrchestrationV2Run,
  message: Parameters<typeof isAutomaticNotificationPrompt>[0],
  latest: OrchestrationV2Run | null,
  turnItems: OrchestrationV2ThreadProjection["turnItems"],
): boolean {
  return (
    run.queueHeld !== true &&
    isAutomaticNotificationPrompt(message) &&
    latest !== null &&
    latest.completedAt !== null &&
    DateTime.isGreaterThan(run.requestedAt, latest.completedAt) &&
    isExplicitPoolCooldownFailure(latestRootProviderFailure(latest, turnItems))
  );
}
