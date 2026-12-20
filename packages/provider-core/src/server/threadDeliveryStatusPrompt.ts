import * as Schema from "effect/Schema";

import type { ThreadDeliveryStatusLinkedPullRequest } from "./textGeneration.ts";

const EARLIER_CONTENT_TRUNCATION_MARKER = "[Earlier content truncated]\n\n";
const MAX_LINKED_PULL_REQUESTS_IN_PROMPT = 20;
const MAX_PULL_REQUEST_TITLE_CHARS = 160;

export interface ThreadDeliveryStatusPromptRule {
  readonly id: string;
  readonly label: string;
  readonly condition: string;
  readonly persistAcrossTurns: boolean;
}

export interface ThreadDeliveryStatusPromptInput {
  assistantMessage: string;
  assistantMessageAt?: string | undefined;
  userMessage?: string | undefined;
  linkedPullRequests?: ReadonlyArray<ThreadDeliveryStatusLinkedPullRequest> | undefined;
  rules: ReadonlyArray<ThreadDeliveryStatusPromptRule>;
  previousMatchedRuleIds?: ReadonlyArray<string> | undefined;
}

function preserveRecentText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${EARLIER_CONTENT_TRUNCATION_MARKER}${trimmed.slice(-maxChars)}`;
}

function sanitizeInlineTitle(title: string): string {
  const singleLine = title.replace(/\s+/gu, " ").trim();
  if (singleLine.length <= MAX_PULL_REQUEST_TITLE_CHARS) return singleLine;
  return `${singleLine.slice(0, MAX_PULL_REQUEST_TITLE_CHARS - 1)}…`;
}

function parseMillis(iso: string | null | undefined): number {
  if (iso == null) return Number.NaN;
  return Date.parse(iso);
}

function pullRequestSortPriority(pr: ThreadDeliveryStatusLinkedPullRequest): number {
  switch (pr.state) {
    case "open":
      return 0;
    case "unknown":
      return 1;
    case "merged":
      return 2;
    case "closed":
      return 3;
  }
}

function pullRequestTimestampMs(pr: ThreadDeliveryStatusLinkedPullRequest): number {
  const raw =
    pr.state === "merged"
      ? (pr.mergedAt ?? pr.updatedAt)
      : pr.state === "closed"
        ? (pr.closedAt ?? pr.updatedAt)
        : pr.updatedAt;
  const ms = parseMillis(raw);
  return Number.isNaN(ms) ? 0 : ms;
}

function formatLinkedPullRequestsSection(
  linkedPullRequests: ReadonlyArray<ThreadDeliveryStatusLinkedPullRequest> | undefined,
  assistantMessageAt: string | undefined,
): ReadonlyArray<string> {
  if (linkedPullRequests === undefined || linkedPullRequests.length === 0) return [];

  let openCount = 0;
  let draftCount = 0;
  let mergedCount = 0;
  let closedCount = 0;
  let unknownCount = 0;
  for (const pr of linkedPullRequests) {
    if (pr.state === "open") {
      openCount += 1;
      if (pr.isDraft === true) draftCount += 1;
    } else if (pr.state === "merged") {
      mergedCount += 1;
    } else if (pr.state === "closed") {
      closedCount += 1;
    } else {
      unknownCount += 1;
    }
  }

  const total = linkedPullRequests.length;
  const summary =
    mergedCount === total
      ? `Summary: All ${total} linked pull request(s) are merged (no open pull requests remain).`
      : closedCount === total
        ? `Summary: All ${total} linked pull request(s) are closed without merging (no open pull requests remain).`
        : `Summary: ${openCount} open${draftCount > 0 ? ` (${draftCount} draft)` : ""}, ${mergedCount} merged, ${closedCount} closed${unknownCount > 0 ? `, ${unknownCount} unsynced` : ""}.`;

  const messageAtMs = parseMillis(assistantMessageAt);
  const relativeTag = (
    iso: string | null | undefined,
    labelAfter: string,
    labelBefore?: string,
  ) => {
    const atMs = parseMillis(iso);
    if (Number.isNaN(messageAtMs) || Number.isNaN(atMs)) return "";
    if (atMs > messageAtMs) return ` (${labelAfter})`;
    return labelBefore === undefined ? "" : ` (${labelBefore})`;
  };

  const ordered = [...linkedPullRequests].sort(
    (left, right) =>
      pullRequestSortPriority(left) - pullRequestSortPriority(right) ||
      pullRequestTimestampMs(right) - pullRequestTimestampMs(left) ||
      left.repository.localeCompare(right.repository) ||
      left.number - right.number,
  );
  const shown = ordered.slice(0, MAX_LINKED_PULL_REQUESTS_IN_PROMPT);
  const lines = shown.map((pr) => {
    const stateLabel =
      pr.state === "open" && pr.isDraft === true
        ? "open (draft)"
        : pr.state === "unknown"
          ? "unknown (not synced yet)"
          : pr.state;
    const parts = [`${pr.repository}#${pr.number}`, `state: ${stateLabel}`];
    if (pr.title !== undefined && pr.title.trim().length > 0) {
      parts.push(`title: ${JSON.stringify(sanitizeInlineTitle(pr.title))}`);
    }
    if (pr.state === "open") {
      if (pr.reviewDecision != null) parts.push(`review: ${pr.reviewDecision}`);
      if (pr.checksState != null) parts.push(`checks: ${pr.checksState}`);
    }
    if (pr.state === "merged" && pr.mergedAt != null) {
      parts.push(`mergedAt: ${pr.mergedAt}${relativeTag(pr.mergedAt, "after latest message")}`);
    } else if (pr.state === "closed" && pr.closedAt != null) {
      parts.push(`closedAt: ${pr.closedAt}${relativeTag(pr.closedAt, "after latest message")}`);
    } else if (pr.updatedAt != null) {
      parts.push(`updatedAt: ${pr.updatedAt}${relativeTag(pr.updatedAt, "after latest message")}`);
    }
    if (pr.state === "open" && pr.syncedAt !== undefined) {
      const syncedNote = relativeTag(
        pr.syncedAt,
        "synced after latest message",
        "synced before latest message",
      );
      if (syncedNote.length > 0) parts.push(`snapshot${syncedNote}`);
    }
    return `- ${parts.join(" | ")}`;
  });

  if (ordered.length > shown.length) {
    lines.push(`- ... and ${ordered.length - shown.length} more linked pull request(s)`);
  }

  return ["", "Linked pull requests (current live state):", summary, ...lines];
}

export function normalizeMatchedDeliveryStatusRuleIds(
  matchedRuleIds: ReadonlyArray<string>,
  rules: ReadonlyArray<Pick<ThreadDeliveryStatusPromptRule, "id">>,
): ReadonlyArray<string> {
  const matched = new Set(matchedRuleIds);
  return rules.filter((rule) => matched.has(rule.id)).map((rule) => rule.id);
}

export function buildThreadDeliveryStatusPrompt(input: ThreadDeliveryStatusPromptInput) {
  const userMessage = input.userMessage?.trim();
  const hasLinkedPullRequests = (input.linkedPullRequests?.length ?? 0) > 0;
  const previousPersistentIds = (input.previousMatchedRuleIds ?? []).filter((id) =>
    input.rules.some((rule) => rule.id === id && rule.persistAcrossTurns),
  );
  const rulesText = input.rules.flatMap((rule) => [
    `- id: ${JSON.stringify(rule.id)} | label: ${JSON.stringify(rule.label)} | persistAcrossTurns: ${String(rule.persistAcrossTurns)}`,
    `  condition: ${rule.condition.trim()}`,
  ]);
  const pullRequestInstructions = hasLinkedPullRequests
    ? [
        "- Linked pull requests show the current live state from the host (a PR may be merged, closed, or reopened outside the thread without a new message). Treat fresher live PR state as authoritative over stale pre-merge or pre-close statements in the latest assistant message.",
        "- When all linked pull requests are merged (only merged PRs remain, with no open, draft, closed, or unsynced PRs), treat the PR work as merged/finished: match rules for merged/done work and do NOT match pre-merge rules such as awaiting-merge or in-review, UNLESS the latest assistant message clearly started new unmerged code changes or follow-up work after those PRs were already merged.",
        "- When any linked pull request is still open, open (draft), or unknown (not synced yet), do NOT treat all linked PR work as merged/finished yet (even if an earlier PR was merged or a persistent rule previously matched). Exception: if an open snapshot was synced before the latest assistant message and that message explicitly confirms the PR was just merged or closed, trust the message.",
        "- When linked pull requests are closed without merging (and no open or merged PR remains), the PR is no longer open/in-review/awaiting-merge and is NOT merged.",
        "- When a thread has both merged and closed PRs (no open or unsynced PRs), decide from the PRs and latest message whether the work landed via the merged PR(s) (for example, an older PR was closed and replaced by a merged PR) versus abandoned.",
        "- When a previously closed PR is now open (reopened), treat it as an open PR again rather than closed or finished.",
      ]
    : [];
  const sections = [
    hasLinkedPullRequests
      ? "Classify the current status of a coding thread from its latest message and the current live state of its linked pull requests against the user-configured rules below."
      : "Classify the current status of a coding thread from its latest message against the user-configured rules below.",
    'Return only a JSON object with a single key "matchedRuleIds": an array of exact rule id strings that match (or [] if none match).',
    "General instructions:",
    "- Judge from the latest assistant message (in any language). When the assistant gives a brief confirmation reply (such as 'Done', 'All set', '완료했습니다', or '배포했습니다') to the preceding user message's request that directly triggers a rule, treat that confirmation as confirming that requested state.",
    "- Multiple rules may match at the same time when each condition is met.",
    "- If a rule has persistAcrossTurns: true and its id is in Previously matched persistent rule IDs, keep it when the latest exchange is deploying, releasing, or installing that already-merged change, checking logs/status/URLs of that release, or answering a quick question about that same delivery.",
    "- DROP previously matched persistent rules whenever the latest exchange: (1) reverts, undoes, or rolls back the change; (2) modifies code/UI/config or reports new implementation, bug fixes, refactors, commits, branches, or PRs (unless the latest assistant message confirms those NEW changes were also merged/deployed); (3) enters a new pre-delivery or review phase (such as awaiting commit/push/merge or in review); or (4) moves on to a new unrelated task or investigation.",
    "- Mentioning a past merge or deployment only as historical context while working on or reporting newer unmerged/undeployed changes does NOT count as currently merged or deployed.",
    ...pullRequestInstructions,
    "- If a rule has persistAcrossTurns: false, judge it strictly from the latest exchange (and live linked PR state when provided) and never carry it over from previous turns.",
    "- Only return ids from the Rules list below. Never invent new ids.",
    "- Do not run tools, inspect files, or check git history; decide strictly from the supplied text.",
    "",
    "Rules:",
    ...rulesText,
    ...formatLinkedPullRequestsSection(input.linkedPullRequests, input.assistantMessageAt),
    ...(previousPersistentIds.length === 0
      ? []
      : ["", `Previously matched persistent rule IDs: ${JSON.stringify(previousPersistentIds)}`]),
    ...(userMessage ? ["", "Preceding user message:", preserveRecentText(userMessage, 1_000)] : []),
    "",
    input.assistantMessageAt === undefined
      ? "Latest assistant message:"
      : `Latest assistant message (at ${input.assistantMessageAt}):`,
    preserveRecentText(input.assistantMessage, 4_000),
  ];

  const outputSchema = Schema.Struct({
    matchedRuleIds: Schema.Array(Schema.String),
  });

  return { prompt: sections.join("\n"), outputSchema };
}
