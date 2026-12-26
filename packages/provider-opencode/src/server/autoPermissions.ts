import type { ProviderAdapterRuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";

export const usesOpenCodeAutoPermissions = (
  policy: Pick<
    ProviderAdapterRuntimePolicy,
    "runtimeMode" | "interactionMode" | "approvalPolicy" | "sandboxPolicy" | "maxRuntimeMode"
  >,
) =>
  policy.runtimeMode === "auto" &&
  policy.interactionMode !== "plan" &&
  policy.approvalPolicy === undefined &&
  policy.sandboxPolicy === undefined &&
  (policy.maxRuntimeMode === undefined || policy.maxRuntimeMode === "full-access");
