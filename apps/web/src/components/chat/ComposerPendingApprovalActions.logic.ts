import { type ProviderApprovalDecision, type ProviderApprovalOption } from "@t3tools/contracts";
import { msg, type M, type Msg } from "gt-react";
import type { Unresolved } from "~/i18n/messages";

/**
 * The label each approval decision shows when T3 Code authors the options. Provider adapters
 * (ACP, Claude, Codex MCP elicitation) send option labels as English text, which no locale
 * catalog can translate (#54853). A decision, in contrast, is T3 Code's own vocabulary, so
 * every option resolves its label through this table and stays translatable.
 */
export const APPROVAL_DECISION_LABELS: Record<ProviderApprovalDecision, string | Msg> = {
  cancel: msg({ context: "verb, response to an approval request" })`Cancel`,
  decline: msg({ context: "verb, response to an approval request" })`Decline`,
  acceptAlways: msg("Always allow this session"),
  acceptForSession: msg("Always allow this session"),
  accept: msg({ context: "verb, response to an approval request" })`Approve`,
};

/** Resolves every option's label for the decision it stands for, keeping provider extras like warnings. */
export function localizeApprovalOptions(
  options: ReadonlyArray<Unresolved<ProviderApprovalOption>>,
  resolve: M,
): ProviderApprovalOption[] {
  return options.map((option) => ({
    ...option,
    label: resolve(APPROVAL_DECISION_LABELS[option.decision]),
  }));
}
