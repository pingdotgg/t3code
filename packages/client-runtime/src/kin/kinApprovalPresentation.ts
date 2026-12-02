import {
  KinActionId,
  KinPendingActionState,
  kinApprovalActionIdOf,
  type KinWidget,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const KIN_RETIRED_APPROVAL_NOTICE = "Approvals were removed from Avalon Flow.";

/** What a chat message's approval widget says: which action, and where it stood when drawn. */
export interface KinApprovalWidgetView {
  readonly actionId: KinActionId;
  readonly state: KinPendingActionState | null;
  readonly closed: boolean;
  readonly revision: number;
}

const WidgetState = Schema.Struct({
  actionId: KinActionId,
  state: Schema.optional(KinPendingActionState),
});
const decodeWidgetState = Schema.decodeUnknownOption(WidgetState);

/** Null when the widget isn't a server-drawn approval card for the action its id names. */
export function kinApprovalWidgetView(widget: KinWidget): KinApprovalWidgetView | null {
  const actionId = kinApprovalActionIdOf(widget.widgetId);
  const state = decodeWidgetState(widget.state);
  if (actionId === null || Option.isNone(state) || state.value.actionId !== actionId) return null;
  return {
    actionId,
    state: state.value.state ?? null,
    closed: widget.closedAt !== null,
    revision: widget.revision,
  };
}

/** Plain status for a card drawn without its facts: web, desktop, or a redacted view. */
export const KIN_APPROVAL_STATE_TEXT: Record<KinPendingActionState, string> = {
  awaiting_approval: "Waiting for approval.",
  approved: "Approved.",
  executing: "Approved.",
  succeeded: "Done.",
  failed: "Didn't run.",
  interrupted: "Didn't finish.",
  rejected: "Declined.",
  expired: "Expired.",
  voided: "Lapsed.",
  cancelled: "Withdrawn.",
};
