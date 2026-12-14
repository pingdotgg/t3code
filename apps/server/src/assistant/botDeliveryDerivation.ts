import type { BotDeliveryAttentionReason, DeliverySummary, WorkItem } from "@t3tools/contracts";

import { decideDelivery } from "../work-items/deliveryDecision.ts";

export interface BotDeliveryAttention {
  readonly reason: BotDeliveryAttentionReason;
  readonly progress: DeliverySummary["progress"];
  readonly requiredPullRequests: number;
  readonly mergedPullRequests: number;
  readonly changedServices: number;
  readonly releasedServices: number;
  readonly canConfirmScope: boolean;
  readonly canRefreshDelivery: boolean;
  readonly summary: string;
}

/**
 * Turns one tracked issue into an actionable delivery blocker, or `null` when there is nothing
 * a person needs to do right now. The `meituan` and `github` tracks deliberately diverge: a
 * GitHub item never mentions services, MCM plans, or a completion state.
 */
export function deriveDeliveryAttention(item: WorkItem): BotDeliveryAttention | null {
  if (item.archived || item.delivery === undefined) return null;
  const delivery = item.delivery;
  const { provider } = delivery.issue;
  const { scope, evidence } = delivery;
  const decision = decideDelivery(provider, scope, evidence);
  const synced = delivery.syncedRevision === scope.revision;
  const syncError = delivery.syncError ?? null;

  if (
    decision.progress === "delivery_complete" &&
    synced &&
    syncError === null &&
    evidence.anomaly === null
  )
    return null;

  const requiredPullRequests = scope.requiredPullRequests.length;
  const mergedPullRequests = scope.requiredPullRequests.filter((url) =>
    evidence.pullRequests.some((pr) => pr.url === url && pr.merged),
  ).length;
  const changedServices = provider === "meituan" ? scope.changedServices.length : 0;
  const releasedServices =
    provider === "meituan"
      ? scope.changedServices.filter((service) =>
          evidence.releases.some(
            (release) =>
              release.completed &&
              release.appkey === service.appkey &&
              release.target === service.target &&
              release.revision === service.revision,
          ),
        ).length
      : 0;
  const issue = `#${delivery.issue.id}`;

  const attention = (
    reason: BotDeliveryAttentionReason,
    summary: string,
    canConfirmScope: boolean,
    canRefreshDelivery: boolean,
  ): BotDeliveryAttention => ({
    reason,
    progress: decision.progress,
    requiredPullRequests,
    mergedPullRequests,
    changedServices,
    releasedServices,
    canConfirmScope,
    canRefreshDelivery,
    summary,
  });

  if (decision.progress === "delivery_exception")
    return attention(
      "delivery_exception",
      `Delivery sync reported an exception for ${issue}${evidence.anomaly ? `: ${evidence.anomaly}` : "."}`,
      false,
      true,
    );

  if (syncError !== null) {
    // Only a report that the completion state itself is missing may ask for one. ONES workflows
    // that close with their default DONE state have no separate completion state, so unrelated
    // rate-limit, auth, or network errors must stay real sync errors.
    const missingCompletionState =
      provider === "meituan" &&
      decision.progress === "delivery_complete" &&
      delivery.syncedRevision === undefined &&
      /completed state/iu.test(syncError);
    if (missingCompletionState)
      return attention(
        "missing_completion_state",
        `External issue ${issue} is complete, but its required completion state is missing. Add the completion state so delivery can close.`,
        false,
        true,
      );
    return attention(
      "sync_error",
      `Delivery status could not be synced for ${issue}: ${syncError}`,
      false,
      true,
    );
  }

  if (provider === "meituan" && decision.progress === "awaiting_plan")
    return attention(
      "awaiting_plan",
      `All required pull requests for ${issue} are merged; create an MCM release plan for ${changedServices} changed service${changedServices === 1 ? "" : "s"}.`,
      false,
      true,
    );

  if (decision.progress === "needs_confirmation") {
    // With no PR or changed service recorded there is nothing to confirm yet; an unconfirmable
    // card would only add inbox noise around work that has not produced deliverable changes.
    if (requiredPullRequests === 0 && changedServices === 0) return null;
    const confirmable = requiredPullRequests > 0 && (provider !== "meituan" || changedServices > 0);
    const summary =
      provider === "meituan"
        ? `Confirm the delivery scope for ${issue}: ${requiredPullRequests} required pull request${requiredPullRequests === 1 ? "" : "s"} and ${changedServices} changed service${changedServices === 1 ? "" : "s"}.`
        : `Confirm the delivery scope for ${issue}: ${requiredPullRequests} required pull request${requiredPullRequests === 1 ? "" : "s"}.`;
    return attention("needs_confirmation", summary, confirmable, false);
  }

  // Merely in-progress states (`awaiting_merge`, `awaiting_release`, `partially_released`)
  // need no person and must not chip at the inbox.
  return null;
}
