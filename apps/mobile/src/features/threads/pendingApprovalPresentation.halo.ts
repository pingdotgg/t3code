import { isGenericCommandApprovalDetail } from "@t3tools/client-runtime/state/thread-requests";
import type { ProviderApprovalDecision, ProviderRequestKind } from "@t3tools/contracts";

import type { AppSymbolName } from "../../components/ui/AppSymbol";

export type ApprovalActionVariant = "primary" | "session" | "danger" | "neutral";

export function approvalKindSymbol(kind: ProviderRequestKind): AppSymbolName {
  switch (kind) {
    case "command":
      return "terminal";
    case "file-change":
      return "pencil";
    case "file-read":
      return "eye";
    case "mcp-elicitation":
      return "server.rack";
    case "permission":
      return "exclamationmark.shield";
  }
}

export function approvalOptionPresentation(decision: ProviderApprovalDecision): {
  readonly variant: ApprovalActionVariant;
  readonly icon?: AppSymbolName;
} {
  switch (decision) {
    case "accept":
      return { variant: "primary", icon: "checkmark.circle" };
    case "acceptForSession":
    case "acceptAlways":
      return { variant: "session", icon: "bolt.circle" };
    case "decline":
      return { variant: "danger", icon: "slash.circle" };
    case "cancel":
      return { variant: "neutral" };
  }
}

export function isCommandCodeDetail(
  requestKind: ProviderRequestKind,
  detail: string | undefined,
): boolean {
  return requestKind === "command" && !isGenericCommandApprovalDetail(detail);
}
