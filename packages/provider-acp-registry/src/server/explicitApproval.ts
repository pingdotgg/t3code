import type { ProviderApprovalOption } from "@t3tools/contracts";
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
