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
 * Short, bounded backoff for automatic notifications when the thread's latest consecutive
 * prompt-sending runs failed on this provider with an explicit 503 pool cooldown and no reset
 * deadline. Buffered provider continuations are neutral because they drain in-memory output
 * without making a new gateway request.
 */
export function poolCooldownBackoffUntil(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages" | "turnItems">,
  providerInstanceId: ProviderInstanceId,
  now: DateTime.Utc,
): DateTime.Utc | undefined {
  const bufferedMessageIds = new Set(
    projection.messages.filter(isBufferedProviderNotification).map((message) => message.id),
  );
  const promptRuns = projection.runs.filter((run) => !bufferedMessageIds.has(run.userMessageId));
  const latest = latestExecutedRun(promptRuns);
  const cooledDown = (run: OrchestrationV2Run) =>
    run.providerInstanceId === providerInstanceId &&
    isExplicitPoolCooldownFailure(latestRootProviderFailure(run, projection.turnItems));
  if (latest === null || !cooledDown(latest)) return undefined;
  let consecutive = 1;
  let oldest = latest;
  while (consecutive < POOL_COOLDOWN_BACKOFF_SECONDS.length) {
    const newer = oldest;
    const previous = latestExecutedRun(promptRuns.filter((run) => runRanAfter(newer, run)));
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
