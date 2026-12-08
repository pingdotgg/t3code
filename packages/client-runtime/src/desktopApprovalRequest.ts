import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

export type DesktopApprovalRequestItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "desktop_approval_request" }
>;

export type DesktopApprovalRequestDisplay =
  | { readonly kind: "pending" }
  /** Inherited by a fork: only the thread that asked can answer it. */
  | { readonly kind: "pending-elsewhere"; readonly label: string }
  | {
      readonly kind: "answered";
      readonly outcome: "approved" | "not-approved";
      readonly label: string;
    };

export function desktopApprovalRequestDisplay(
  item: Pick<DesktopApprovalRequestItem, "approvalStatus">,
  visibility: "local" | "inherited" | "synthetic",
  resolve: M = mFallback,
): DesktopApprovalRequestDisplay {
  switch (item.approvalStatus) {
    case "pending":
      return visibility === "local"
        ? { kind: "pending" }
        : { kind: "pending-elsewhere", label: resolve(msg("Waiting in the original thread")) };
    case "approved":
      return { kind: "answered", outcome: "approved", label: resolve(msg("Approved")) };
    case "declined":
      return { kind: "answered", outcome: "not-approved", label: resolve(msg("Declined")) };
    case "timed_out":
      return { kind: "answered", outcome: "not-approved", label: resolve(msg("Timed out")) };
    case "cancelled":
      return { kind: "answered", outcome: "not-approved", label: resolve(msg("Cancelled")) };
  }
}

export function desktopApprovalPrompt(
  item: Pick<DesktopApprovalRequestItem, "tool" | "targetProcess">,
  resolve: M = mFallback,
): string {
  if (item.targetProcess !== undefined) {
    return resolve(msg`Allow ${{ tool: item.tool }} on ${{ target: item.targetProcess }}?`);
  }
  return resolve(msg`Allow ${{ tool: item.tool }}?`);
}

export function desktopApprovalLabel(
  item: Pick<DesktopApprovalRequestItem, "tool" | "targetProcess">,
): string {
  return item.targetProcess === undefined ? item.tool : `${item.tool} on ${item.targetProcess}`;
}

export function desktopApprovalFailureMessage(failure: unknown, resolve: M = mFallback): string {
  return typeof failure === "object" &&
    failure !== null &&
    "_tag" in failure &&
    failure._tag === "DesktopApprovalRequestError" &&
    "message" in failure &&
    typeof failure.message === "string"
    ? failure.message
    : resolve(msg("Could not send your answer. Try again."));
}
