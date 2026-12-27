import {
  type ApprovalTextPart,
  PROJECT_APPROVAL_LABEL,
  PUSH_HOOKS_APPROVAL_QUESTION,
  type ThreadPendingApproval,
} from "@t3tools/client-runtime/state/thread-requests";
import type { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { ProviderApprovalOption } from "@t3tools/contracts/providerPolicy";
import { type M, msg } from "gt-i18n";

const categories = {
  command: { icon: "terminal", title: msg("Run command") },
  "file-change": { icon: "square.and.pencil", title: msg("Edit files") },
  "file-read": { icon: "eye", title: msg("Read file") },
  "mcp-elicitation": { icon: "exclamationmark.shield", title: msg("MCP request") },
  permission: { icon: "exclamationmark.shield", title: msg("Permission request") },
} as const;

export function approvalHeader(
  approval: Pick<ThreadPendingApproval, "requestKind" | "appName" | "pushHooks">,
  m: M,
) {
  const category = categories[approval.requestKind];
  return {
    caption: m(msg("Needs approval")),
    icon: approval.pushHooks ? "terminal" : category.icon,
    title: approval.pushHooks
      ? m(PUSH_HOOKS_APPROVAL_QUESTION)
      : approval.appName?.trim() || m(category.title),
  } as const;
}

export function approvalActions(
  approval: Pick<ThreadPendingApproval, "options" | "responseCapability">,
  access: { canOperate: boolean; canRememberApproval: boolean; responding: boolean },
  m: M,
) {
  const options: ReadonlyArray<ProviderApprovalOption> = approval.options ?? [
    { decision: "accept", label: m(msg("Allow once")) },
    { decision: "acceptForSession", label: m(msg("Allow session")) },
    {
      decision: "decline",
      label: m(msg({ context: "verb, rejects the approval request" })`Decline`),
    },
  ];
  const visible = options.filter(
    (option) => option.scope !== "project" || access.canRememberApproval,
  );
  const accept = visible.find((option) => option.decision === "accept" && !option.scope);
  const reject =
    visible.find((option) => option.decision === "decline") ??
    visible.find((option) => option.decision === "cancel");
  const actions = [
    ...(accept ? [accept] : []),
    ...(reject ? [reject] : []),
    ...visible.filter((option) => option !== accept && option !== reject),
  ].map(
    (option) =>
      ({
        decision: option.decision,
        label: option.scope === "project" ? m(PROJECT_APPROVAL_LABEL) : option.label,
        tone:
          option === accept ? "primary" : option.decision === "decline" ? "danger" : "secondary",
      }) as const,
  );
  const rows = [];
  for (let i = 0; i < actions.length; i += 2) rows.push(actions.slice(i, i + 2));
  const canRespond = approval.responseCapability === "live";
  return {
    rows,
    warning: options.find((option) => option.warning)?.warning,
    canRespond,
    disabled: !canRespond || !access.canOperate || access.responding,
  };
}

// A second tap can arrive before the disabled state reaches the native buttons.
export async function submitApproval(
  submitting: { current: RuntimeRequestId | null },
  requestId: RuntimeRequestId,
  disabled: boolean,
  send: () => Promise<unknown>,
) {
  if (disabled || submitting.current === requestId) return;
  submitting.current = requestId;
  try {
    await send();
  } finally {
    if (submitting.current === requestId) submitting.current = null;
  }
}

// Clipboard contents must never restore invisible characters or an omitted middle.
export function approvalSectionText(parts: ReadonlyArray<ApprovalTextPart>) {
  return parts.map((part) => part.text).join("");
}
