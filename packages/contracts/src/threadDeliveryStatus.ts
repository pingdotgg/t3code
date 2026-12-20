import * as Schema from "effect/Schema";

import { IsoDateTime, MessageId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const MAX_THREAD_DELIVERY_STATUS_RULES = 20;
export const MAX_THREAD_DELIVERY_STATUS_LABEL_LENGTH = 48;
export const MAX_THREAD_DELIVERY_STATUS_CONDITION_LENGTH = 500;

export const THREAD_DELIVERY_STATUS_BUILTIN_ICONS = [
  "git-commit",
  "cloud-upload",
  "eye",
  "git-merge",
  "git-merge-solid",
  "rocket",
  "rocket-solid",
  "check-circle",
  "clock",
  "alert-triangle",
  "flask",
  "wrench",
  "star",
  "tag",
] as const;

export const ThreadDeliveryStatusBuiltinIcon = Schema.Literals(
  THREAD_DELIVERY_STATUS_BUILTIN_ICONS,
);
export type ThreadDeliveryStatusBuiltinIcon = typeof ThreadDeliveryStatusBuiltinIcon.Type;

export const ThreadDeliveryStatusIcon = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("builtin"),
    name: ThreadDeliveryStatusBuiltinIcon,
  }),
  Schema.Struct({
    kind: Schema.Literal("emoji"),
    emoji: TrimmedNonEmptyString.check(Schema.isMaxLength(16)),
  }),
]);
export type ThreadDeliveryStatusIcon = typeof ThreadDeliveryStatusIcon.Type;

export const THREAD_DELIVERY_STATUS_TONES = [
  "amber",
  "blue",
  "purple",
  "green",
  "red",
  "gray",
] as const;

export const ThreadDeliveryStatusTone = Schema.Literals(THREAD_DELIVERY_STATUS_TONES);
export type ThreadDeliveryStatusTone = typeof ThreadDeliveryStatusTone.Type;

export const ThreadDeliveryStatusRuleId = TrimmedNonEmptyString.check(Schema.isMaxLength(64));
export type ThreadDeliveryStatusRuleId = typeof ThreadDeliveryStatusRuleId.Type;

export const ThreadDeliveryStatusLabel = TrimmedNonEmptyString.check(
  Schema.isMaxLength(MAX_THREAD_DELIVERY_STATUS_LABEL_LENGTH),
);
export const ThreadDeliveryStatusCondition = TrimmedNonEmptyString.check(
  Schema.isMaxLength(MAX_THREAD_DELIVERY_STATUS_CONDITION_LENGTH),
);

export const ThreadDeliveryStatusRule = Schema.Struct({
  id: ThreadDeliveryStatusRuleId,
  label: ThreadDeliveryStatusLabel,
  condition: ThreadDeliveryStatusCondition,
  icon: ThreadDeliveryStatusIcon,
  tone: ThreadDeliveryStatusTone,
  persistAcrossTurns: Schema.Boolean,
  enabled: Schema.Boolean,
});
export type ThreadDeliveryStatusRule = typeof ThreadDeliveryStatusRule.Type;

export const ThreadDeliveryStatusRules = Schema.Array(ThreadDeliveryStatusRule).check(
  Schema.isMaxLength(MAX_THREAD_DELIVERY_STATUS_RULES),
);
export type ThreadDeliveryStatusRules = typeof ThreadDeliveryStatusRules.Type;

export const DEFAULT_THREAD_DELIVERY_STATUS_RULES: ReadonlyArray<ThreadDeliveryStatusRule> = [
  {
    id: "awaiting-commit",
    label: "Awaiting commit",
    condition:
      "The latest assistant message asks or waits for the user to decide whether to commit changes (for example: '커밋할까요?', 'Should I commit these changes?', or explicitly leaving edits uncommitted pending confirmation).",
    icon: { kind: "builtin", name: "git-commit" },
    tone: "amber",
    persistAcrossTurns: false,
    enabled: true,
  },
  {
    id: "awaiting-push",
    label: "Awaiting push",
    condition:
      "The latest assistant message asks or waits for the user to decide whether to push commits or a branch to remote (for example: '푸시할까요?', 'Should I push this branch?', or 'Committed locally; let me know if you want me to push').",
    icon: { kind: "builtin", name: "cloud-upload" },
    tone: "amber",
    persistAcrossTurns: false,
    enabled: true,
  },
  {
    id: "in-review",
    label: "In review",
    condition:
      "A PR/MR or code change is currently open and undergoing review or awaiting reviewer/bot review feedback or CI before approval. False when all linked PRs are merged or closed, when review is finished and awaiting the user's merge decision, or when changes are only local.",
    icon: { kind: "builtin", name: "eye" },
    tone: "blue",
    persistAcrossTurns: false,
    enabled: true,
  },
  {
    id: "awaiting-merge",
    label: "Awaiting merge",
    condition:
      "The latest assistant message asks or waits for the user to decide whether to merge a PR or branch (for example: '머지할까요?', 'PR 머지 진행해도 될까요?', 'Ready to merge, would you like me to merge?'). False when all linked PRs are already merged or closed, or still waiting on CI/reviewers.",
    icon: { kind: "builtin", name: "git-merge" },
    tone: "amber",
    persistAcrossTurns: false,
    enabled: true,
  },
  {
    id: "merged",
    label: "Merged",
    condition:
      "All linked PRs are merged, or the assistant confirms that the PR, branch, or changes have been merged/landed into the target branch (explicitly or via a brief confirmation of a merge request). False when any linked PR is still open, when only edited, committed, pushed, PR opened/updated, awaiting review/CI, closed without merging, reverted, or when new unmerged code changes or follow-up work were made after an earlier merge.",
    icon: { kind: "builtin", name: "git-merge-solid" },
    tone: "purple",
    persistAcrossTurns: true,
    enabled: true,
  },
  {
    id: "deployed",
    label: "Deployed",
    condition:
      "The assistant confirms that the changes or release have been deployed, shipped, published, or released to a target environment (explicitly or via a brief confirmation of a deploy request). False when deployment failed, is pending/in progress, was only built/tested locally, rolled back, or when new undeployed code changes or follow-up work were made after an earlier deployment.",
    icon: { kind: "builtin", name: "rocket-solid" },
    tone: "green",
    persistAcrossTurns: true,
    enabled: true,
  },
];

export const ThreadDeliveryStatusMatch = Schema.Struct({
  id: ThreadDeliveryStatusRuleId,
  label: ThreadDeliveryStatusLabel,
  icon: ThreadDeliveryStatusIcon,
  tone: ThreadDeliveryStatusTone,
});
export type ThreadDeliveryStatusMatch = typeof ThreadDeliveryStatusMatch.Type;

export const ThreadDeliveryStatus = Schema.Struct({
  matches: Schema.Array(ThreadDeliveryStatusMatch),
  messageId: MessageId,
  evaluatedAt: IsoDateTime,
});
export type ThreadDeliveryStatus = typeof ThreadDeliveryStatus.Type;

export function hasAnyThreadDeliveryStatus<
  T extends { readonly matches: ReadonlyArray<ThreadDeliveryStatusMatch> },
>(status: T | null | undefined): status is T {
  return status != null && status.matches.length > 0;
}

function threadDeliveryStatusIconsEqual(
  left: ThreadDeliveryStatusIcon,
  right: ThreadDeliveryStatusIcon,
): boolean {
  if (left.kind !== right.kind) return false;
  return left.kind === "builtin"
    ? left.name === (right as Extract<ThreadDeliveryStatusIcon, { kind: "builtin" }>).name
    : left.emoji === (right as Extract<ThreadDeliveryStatusIcon, { kind: "emoji" }>).emoji;
}

export function threadDeliveryStatusMatchesEqual(
  left: ReadonlyArray<ThreadDeliveryStatusMatch>,
  right: ReadonlyArray<ThreadDeliveryStatusMatch>,
): boolean {
  if (left.length !== right.length) return false;
  return left.every((entry, index) => {
    const other = right[index];
    return (
      other !== undefined &&
      entry.id === other.id &&
      entry.label === other.label &&
      entry.tone === other.tone &&
      threadDeliveryStatusIconsEqual(entry.icon, other.icon)
    );
  });
}

export function threadDeliveryStatusRulesEqual(
  left: ReadonlyArray<ThreadDeliveryStatusRule>,
  right: ReadonlyArray<ThreadDeliveryStatusRule>,
): boolean {
  if (left.length !== right.length) return false;
  return left.every((entry, index) => {
    const other = right[index];
    return (
      other !== undefined &&
      entry.id === other.id &&
      entry.label === other.label &&
      entry.condition === other.condition &&
      entry.tone === other.tone &&
      entry.persistAcrossTurns === other.persistAcrossTurns &&
      entry.enabled === other.enabled &&
      threadDeliveryStatusIconsEqual(entry.icon, other.icon)
    );
  });
}

export function matchesFromThreadDeliveryStatusRuleIds(
  matchedRuleIds: ReadonlyArray<string>,
  rules: ReadonlyArray<ThreadDeliveryStatusRule>,
): ReadonlyArray<ThreadDeliveryStatusMatch> {
  const matched = new Set(matchedRuleIds);
  const matches: Array<ThreadDeliveryStatusMatch> = [];
  for (const rule of rules) {
    if (!rule.enabled || !matched.has(rule.id)) continue;
    matches.push({
      id: rule.id,
      label: rule.label,
      icon: rule.icon,
      tone: rule.tone,
    });
  }
  return matches;
}
