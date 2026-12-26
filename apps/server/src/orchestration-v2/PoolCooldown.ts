import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProviderFailure,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";

const POOL_COOLDOWN_BACKOFF_SECONDS = 15;
const POOL_EXHAUSTED =
  /\b(?:auth_unavailable|no auth available|all (?:credentials|routes|accounts)\b[^.\r\n]*\bcooling down)\b/i;
const COOLDOWN_REASON = /\b(?:cool(?:ing)?[- ]?down|quota|rate[-_ ]?limit(?:ed|ing)?)\b/i;

/** A gateway 503 saying every pooled credential is cooling down, with no time to retry at. */
function isPoolCooldownFailure(failure: OrchestrationV2ProviderFailure | null): boolean {
  return (
    failure !== null &&
    failure.class === "provider_error" &&
    failure.code === "api_error_503" &&
    failure.resetAt == null &&
    POOL_EXHAUSTED.test(failure.message) &&
    COOLDOWN_REASON.test(failure.message)
  );
}

type WakeMessage = Pick<
  OrchestrationV2ConversationMessage,
  "createdBy" | "notification" | "delegatedCompletion"
>;

/** Nobody sent it: a background notification or a delegated result the server delivers itself. */
export function isAutomaticWake(message: WakeMessage): boolean {
  return (
    message.createdBy === "agent" &&
    (message.notification !== undefined || message.delegatedCompletion !== undefined)
  );
}

/** When wakes may reach the provider again after `latest` failed on a pool cooldown. */
export function poolCooldownEndsAt(
  latest: OrchestrationV2Run | null,
  turnItems: OrchestrationV2ThreadProjection["turnItems"],
): DateTime.Utc | undefined {
  return latest?.status === "failed" &&
    latest.completedAt !== null &&
    isPoolCooldownFailure(latestRootProviderFailure(latest, turnItems))
    ? DateTime.add(latest.completedAt, { seconds: POOL_COOLDOWN_BACKOFF_SECONDS })
    : undefined;
}

/**
 * The time an automatic wake waits for when the thread's latest executed run just failed on a
 * pool cooldown of the same provider: started at once, it only repeats the failure.
 */
export function poolCooldownStartAt(input: {
  readonly latest: OrchestrationV2Run | null;
  readonly turnItems: OrchestrationV2ThreadProjection["turnItems"];
  readonly providerInstanceId: ProviderInstanceId;
  readonly message: WakeMessage;
  readonly now: DateTime.Utc;
}): DateTime.Utc | undefined {
  const { latest } = input;
  // The cheap checks come first: almost every automatic start ends here.
  if (
    latest?.status !== "failed" ||
    latest.providerInstanceId !== input.providerInstanceId ||
    !isAutomaticWake(input.message)
  )
    return undefined;
  const endsAt = poolCooldownEndsAt(latest, input.turnItems);
  return endsAt !== undefined && DateTime.isGreaterThan(endsAt, input.now) ? endsAt : undefined;
}
