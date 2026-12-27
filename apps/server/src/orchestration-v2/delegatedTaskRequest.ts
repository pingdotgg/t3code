import type { OrchestrationV2RuntimeRequest } from "@t3tools/contracts/orchestrationV2";
import { ProviderRequestKind } from "@t3tools/contracts/providerPolicy";
import * as Schema from "effect/Schema";

export const isApprovalRequestKind = Schema.is(ProviderRequestKind);

// Resolutions must still reach the parent when the request is no longer live.
export function isDelegatedTaskRequest(request: OrchestrationV2RuntimeRequest) {
  return request.kind === "user_input" || isApprovalRequestKind(request.kind);
}

export function needsParentNotice(request: OrchestrationV2RuntimeRequest) {
  return (
    request.status === "pending" &&
    (request.kind === "user_input" ||
      (request.responseCapability.type === "live" && isApprovalRequestKind(request.kind)))
  );
}
