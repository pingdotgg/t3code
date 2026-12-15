import {
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type IssueContextRecord,
  type IssueDetail,
  type IssueRelatedRef,
  type IssueState,
  type LinearIssueContextRecord,
} from "@t3tools/contracts";

import {
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "./composerContextReferences.ts";
import { formatIssueMarkdown, type IssueSnapshot } from "./issueContextMarkdown.ts";

/** Limits for what an agent reads about one issue. Mirrors the contract record's bounds. */
const DESCRIPTION_MAX_CHARS = 16_000;
const SUB_ISSUES_MAX = 50;
const BLOCKERS_MAX = 20;
const COMMENTS_MAX = 10;
const COMMENT_MAX_CHARS = 2_000;
const LABELS_MAX = 50;
const CONTAINERS_MAX = 10;
const LINKED_PRS_MAX = 20;
const SHORT_MAX_CHARS = 2_048;

const DESCRIPTION_TRUNCATION_MARKER = "\n\n[description truncated]";
const COMMENT_TRUNCATION_MARKER = " [comment truncated]";
const INPUT_TRUNCATION_NOTE =
  "\n\n[The rest of this issue was left out: it exceeds the input size limit.]";

/** Trackers that link a pull request to the issue by its branch name. */
const LINKS_BY_BRANCH: ReadonlySet<string> = new Set(["linear", "jira"]);

function trackerLinksByBranch(tracker: string): boolean {
  return LINKS_BY_BRANCH.has(tracker);
}

/**
 * What a tracker leaves out of an issue: sub-issues and blockers are reported only by trackers
 * that model them (Linear), and are absent, not empty, everywhere else.
 */
export function issueLaunchGaps(detail: Pick<IssueDetail, "subIssues" | "blockedBy">) {
  return { subIssues: detail.subIssues === undefined, blockers: detail.blockedBy === undefined };
}

/**
 * Linear's workflow type where the tracker reports one (the chip draws its glyph), otherwise
 * `completed`, `canceled` (any other way of closing) or `open`. The checkboxes key off it.
 */
export function issueStateType(state: IssueState): string {
  if (state.type !== undefined) return state.type;
  if (state.category === "open") return "open";
  return state.closeReason === "completed" ? "completed" : "canceled";
}

function clip(value: string, max: number, marker = ""): string {
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - marker.length))}${marker}`;
}

const clipShort = (value: string) => clip(value, SHORT_MAX_CHARS);

/** Open blockers first so the ones that matter lead; order is otherwise preserved. */
export function sortBlockers(blockers: ReadonlyArray<IssueRelatedRef>): IssueRelatedRef[] {
  const open = (ref: IssueRelatedRef) => ref.state.category === "open";
  return [...blockers.filter(open), ...blockers.filter((ref) => !open(ref))];
}

const relatedRef = (ref: IssueRelatedRef) => ({
  displayKey: clipShort(ref.displayKey),
  title: clipShort(ref.title),
  stateType: issueStateType(ref.state),
});

/** Frozen copy of the issue for the agent: later tracker edits do not change what it reads. */
function buildSnapshot(
  detail: IssueDetail,
  trackerName: string,
  branchName: string,
): IssueSnapshot {
  return {
    tracker: clip(detail.tracker, 64),
    trackerName: clipShort(trackerName),
    host: clipShort(detail.host),
    scope: clipShort(detail.scope),
    key: clip(detail.key, 255),
    displayKey: clip(detail.displayKey, 64),
    title: clipShort(detail.title),
    url: clipShort(detail.url),
    stateName: clipShort(detail.state.name),
    stateCategory: detail.state.category,
    stateType: issueStateType(detail.state),
    ...(detail.issueType === undefined ? {} : { issueType: clipShort(detail.issueType) }),
    priorityLabel: clipShort(detail.priorityLabel ?? ""),
    assigneeName: detail.assignees[0]
      ? clipShort(detail.assignees[0].name ?? detail.assignees[0].login)
      : null,
    labels: detail.labels.slice(0, LABELS_MAX).map((label) => clipShort(label.name)),
    containers: (detail.containers ?? []).slice(0, CONTAINERS_MAX).map((container) => ({
      kind: container.kind,
      name: clipShort(container.name),
    })),
    branchName: clipShort(branchName),
    description: clip(detail.body, DESCRIPTION_MAX_CHARS, DESCRIPTION_TRUNCATION_MARKER),
    ...(detail.blockedBy === undefined
      ? {}
      : { blockedBy: sortBlockers(detail.blockedBy).slice(0, BLOCKERS_MAX).map(relatedRef) }),
    ...(detail.subIssues === undefined
      ? {}
      : { subIssues: detail.subIssues.slice(0, SUB_ISSUES_MAX).map(relatedRef) }),
    // The detail holds the oldest comments first; keep the newest ones in that order.
    comments: detail.comments.slice(-COMMENTS_MAX).map((comment) => ({
      author: comment.author ? clipShort(comment.author.name ?? comment.author.login) : null,
      createdAt: clipShort(comment.createdAt),
      body: clip(comment.body, COMMENT_MAX_CHARS, COMMENT_TRUNCATION_MARKER),
    })),
    linkedPullRequests: detail.linkedPullRequests
      .slice(0, LINKED_PRS_MAX)
      .map((pr) => clipShort(`${pr.repository}#${pr.number} (${pr.state}) ${pr.url}`)),
  };
}

export interface IssueLaunchNaming {
  /** How people name the tracker: "Linear", "GitHub", "Jira". */
  readonly trackerName: string;
  /** The branch the launch works on, from `resolveIssueBranchName`; empty when none. */
  readonly branchName: string;
}

/** The attached context a launch carries. Servers without `issueLaunch` take the legacy form. */
export function buildIssueContextRecord(
  detail: IssueDetail,
  naming: IssueLaunchNaming,
): IssueContextRecord {
  const snapshot = buildSnapshot(detail, naming.trackerName, naming.branchName);
  return {
    version: 1,
    kind: "issue",
    contextId: toKindScopedComposerContextId(
      "issue",
      // A git host's key is only the number: the repository tells acme/web#12 from acme/api#12.
      `${snapshot.tracker}:${snapshot.host}:${snapshot.scope}:${snapshot.key}`,
    ),
    label: sanitizeComposerContextLabel(`${snapshot.displayKey} · ${snapshot.title}`, "issue"),
    ...snapshot,
  };
}

/** Linear's record for a server that predates `issue`: only Linear launches reach one. */
export function buildLegacyLinearIssueContextRecord(detail: IssueDetail): LinearIssueContextRecord {
  const snapshot = buildSnapshot(detail, "Linear", detail.branchName ?? "");
  const container = (kind: "project" | "milestone") =>
    snapshot.containers.find((entry) => entry.kind === kind)?.name ?? null;
  const legacyRef = (ref: { displayKey: string; title: string; stateType: string }) => ({
    identifier: ref.displayKey,
    title: ref.title,
    stateType: ref.stateType,
  });
  return {
    version: 1,
    kind: "linear-issue",
    contextId: toKindScopedComposerContextId("linear-issue", snapshot.key),
    label: sanitizeComposerContextLabel(
      `${snapshot.displayKey} · ${snapshot.title}`,
      "linear-issue",
    ),
    issueId: snapshot.key,
    identifier: snapshot.displayKey,
    title: snapshot.title,
    url: snapshot.url,
    teamName: snapshot.scope,
    projectName: container("project"),
    milestoneName: container("milestone"),
    stateName: snapshot.stateName,
    stateType: snapshot.stateType,
    priorityLabel: snapshot.priorityLabel,
    assigneeName: snapshot.assigneeName,
    labels: snapshot.labels,
    branchName: snapshot.branchName,
    description: snapshot.description,
    blockedBy: (snapshot.blockedBy ?? []).map(legacyRef),
    subIssues: (snapshot.subIssues ?? []).map(legacyRef),
    comments: snapshot.comments,
    linkedPullRequests: snapshot.linkedPullRequests,
  };
}

/** Text-only rendering of an issue for a pipeline's first step, within the provider input limit. */
export function buildIssueMarkdown(detail: IssueDetail, naming: IssueLaunchNaming): string {
  const text = formatIssueMarkdown(buildSnapshot(detail, naming.trackerName, naming.branchName));
  if (text.length <= PROVIDER_SEND_TURN_MAX_INPUT_CHARS) return text;
  return `${text.slice(0, PROVIDER_SEND_TURN_MAX_INPUT_CHARS - INPUT_TRUNCATION_NOTE.length)}${INPUT_TRUNCATION_NOTE}`;
}

/**
 * The composer text a launch starts from; the issue itself travels as attached context. The
 * branch sentence appears only for trackers that link a PR by its branch.
 */
export function buildIssuePrompt(
  issue: Pick<IssueDetail, "tracker" | "displayKey" | "title" | "subIssues">,
  trackerName: string,
): string {
  return [
    `Implement ${issue.displayKey}: ${issue.title}.`,
    issue.subIssues === undefined
      ? "Read the attached issue and its comments first."
      : "Read the attached issue, its sub-issues and comments first.",
    trackerLinksByBranch(issue.tracker)
      ? `When done, open a PR. Keep the branch name so ${trackerName} links it.`
      : "When done, open a PR.",
  ].join("\n\n");
}

/** "+ 3 sub-issues, 2 comments", or null when the snapshot carries neither. */
export function issueExtrasSummary(record: {
  readonly subIssues?: { readonly length: number } | undefined;
  readonly comments: { readonly length: number };
}): string | null {
  const count = (n: number, noun: string) => (n > 0 ? `${n} ${noun}${n === 1 ? "" : "s"}` : null);
  const parts = [
    count(record.subIssues?.length ?? 0, "sub-issue"),
    count(record.comments.length, "comment"),
  ];
  const present = parts.filter((part): part is string => part !== null);
  return present.length === 0 ? null : `+ ${present.join(", ")}`;
}

export function formatTokenEstimate(chars: number): string {
  const tokens = Math.ceil(Math.max(0, chars) / 4);
  if (tokens < 1_000) return `~${tokens} tokens`;
  return `~${(Math.round(tokens / 100) / 10).toFixed(1)}k tokens`;
}
