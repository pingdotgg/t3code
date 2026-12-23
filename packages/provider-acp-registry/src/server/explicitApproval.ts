import type { ProviderApprovalOption } from "@t3tools/contracts/providerPolicy";
import {
  acpPermissionDisposition,
  type AcpRuntimePolicy,
} from "@t3tools/provider-acp/server/clientPolicy";
import type * as EffectAcpSchema from "effect-acp/compat";

export function explicitApprovalDisposition(
  policy: AcpRuntimePolicy,
  request: EffectAcpSchema.RequestPermissionRequest,
) {
  return acpPermissionDisposition(policy, request) === "deny" ? "deny" : "ask";
}

export function explicitApprovalOptions(
  request: EffectAcpSchema.RequestPermissionRequest,
): ReadonlyArray<ProviderApprovalOption> {
  const allow = request.options.find((option) => option.kind === "allow_once");
  return [
    ...(allow === undefined ? [] : [{ decision: "accept" as const, label: allow.name }]),
    { decision: "decline", label: "Reject" },
  ];
}

export function explicitAnswerableOptions(request: EffectAcpSchema.RequestPermissionRequest) {
  return request.options.filter(
    (option) => option.kind === "allow_once" || option.kind === "reject_once",
  );
}

/** Only compatible local brokers consume this request. It never grants permission. */
export function sandboxReviewEnvironment(settings: {
  readonly source: string;
  readonly sandboxDecisionModel?: string;
  readonly sandboxReviewModel?: string;
  readonly sandboxReviewPolicy?: string;
}) {
  if (settings.source !== "local") return undefined;
  const review = {
    decisionModel: settings.sandboxDecisionModel || undefined,
    reviewModel: settings.sandboxReviewModel || undefined,
    policy: settings.sandboxReviewPolicy || undefined,
  };
  if (!Object.values(review).some(Boolean)) return undefined;
  return { T3CODE_SANDBOX_REVIEW: JSON.stringify(review) };
}
