import * as Schema from "effect/Schema";

import { ThreadId, TurnItemId } from "./baseSchemas.ts";

export const DesktopLevel = Schema.Literals(["read", "write", "execute", "full"]);
export type DesktopLevel = typeof DesktopLevel.Type;

export const DesktopApprovalAnswer = Schema.Literals(["approve", "decline"]);
export type DesktopApprovalAnswer = typeof DesktopApprovalAnswer.Type;

export const DesktopApprovalAnswerInput = Schema.Struct({
  threadId: ThreadId,
  turnItemId: TurnItemId,
  answer: DesktopApprovalAnswer,
});
export type DesktopApprovalAnswerInput = typeof DesktopApprovalAnswerInput.Type;

const DESKTOP_APPROVAL_FAILURE_MESSAGES = {
  load_failed: "Could not load the desktop approval request.",
  not_found: "This desktop approval request no longer exists.",
  already_answered: "This desktop approval request was already answered.",
  agent_stopped: "The agent that asked has stopped, so this action can't proceed.",
  record_failed: "Could not update the desktop approval request.",
} as const;

export const DesktopApprovalFailureReason = Schema.Literals(
  Object.keys(DESKTOP_APPROVAL_FAILURE_MESSAGES) as Array<
    keyof typeof DESKTOP_APPROVAL_FAILURE_MESSAGES
  >,
);
export type DesktopApprovalFailureReason = typeof DesktopApprovalFailureReason.Type;

export class DesktopApprovalRequestError extends Schema.TaggedError<DesktopApprovalRequestError>()(
  "DesktopApprovalRequestError",
  {
    reason: DesktopApprovalFailureReason,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return DESKTOP_APPROVAL_FAILURE_MESSAGES[this.reason];
  }
}
