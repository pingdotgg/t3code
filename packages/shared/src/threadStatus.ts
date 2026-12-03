import type {
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ThreadShell,
  ThreadPullRequestWireLink,
} from "@t3tools/contracts";

import * as DateTime from "effect/DateTime";

import { backgroundWorkHoldsCompletion } from "./orchestrationV2PendingBackgroundWork.ts";
import { threadPullRequestUpdatedAtMs, visibleThreadPullRequests } from "./threadPullRequests.ts";

/**
 * What a thread is doing, built only from state T3 already holds, so a status question needs
 * no model turn. Server (MCP reads, turn notes) and clients (thread view, status board) share it.
 */
export type ThreadStatusState = "needs_you" | "working" | "waiting" | "failed" | "stopped" | "idle";

export type ThreadStatusShell = Pick<
  OrchestrationV2ThreadShell,
  | "title"
  | "status"
  | "activityRunStatus"
  | "pendingRuntimeRequest"
  | "pendingBackgroundTasks"
  | "pullRequests"
  | "goal"
  | "brief"
  | "latestRunStartedAt"
  | "latestRunCompletedAt"
  | "latestRunBackgroundWake"
>;

export interface ThreadStatusExtras {
  /** The latest line the agent wrote, when the caller has message bodies. */
  readonly lastLine?: string | null;
  /** The latest test, check or verify command and its exit code, when the caller has turn items. */
  readonly lastCheck?: { readonly command: string; readonly exitCode: number | null } | null;
}

export interface ThreadStatusChild extends ThreadStatusExtras {
  readonly shell: ThreadStatusShell;
  readonly link?: string;
}

export interface ThreadStatusPullRequest {
  readonly label: string;
  readonly url: string;
  readonly state: "open" | "closed" | "merged" | null;
  readonly draft: boolean;
  readonly checks: "passing" | "failing" | "pending" | null;
  readonly review: "approved" | "changes-requested" | "review-required" | null;
  readonly conflicting: boolean;
}

export interface ThreadStatusChildSummary {
  readonly title: string;
  readonly link: string | null;
  readonly state: ThreadStatusState;
  readonly note: string | null;
}

export interface ThreadStatusDigest {
  readonly title: string;
  readonly goal: string | null;
  readonly next: string | null;
  /** Milliseconds since the agent last set its brief; null when it never did. */
  readonly briefAgeMs: number | null;
  /** The agent's own plain-language answer to "where are we"; null when it set none. */
  readonly status: string | null;
  /** The agent finished a turn after it last set its brief, so the brief and status may be out of date. */
  readonly briefStale: boolean;
  readonly state: ThreadStatusState;
  readonly needsYou: string | null;
  readonly pullRequests: ReadonlyArray<ThreadStatusPullRequest>;
  readonly children: {
    readonly running: number;
    readonly done: number;
    readonly failed: number;
    readonly shown: ReadonlyArray<ThreadStatusChildSummary>;
  };
  readonly background: ReadonlyArray<string>;
  readonly lastCheck: { readonly command: string; readonly exitCode: number | null } | null;
  readonly lastLine: string | null;
}

const LINE_MAX_CHARS = 160;
const BRIEF_STALE_NOTE = "out of date: the agent finished a turn without updating it";
const SHOWN_PULL_REQUESTS = 5;
const SHOWN_CHILDREN = 6;
const SHOWN_BACKGROUND = 4;
const ACTIVE_RUN_STATUSES: ReadonlySet<string> = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);

/** One line, cut at a character boundary, so a status reads at a glance. */
function threadStatusLine(text: string, max = LINE_MAX_CHARS): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= max) return line;
  let end = max - 1;
  const code = line.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${line.slice(0, end)}…`;
}

/** The last non-empty line of an agent message, where agents put their outcome. */
export function lastMessageLine(text: string | null | undefined): string | null {
  if (!text) return null;
  const lines = text
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/^[#>*\-+\s]+/, "")
        .replace(/\*\*|__/g, "")
        .trim(),
    )
    .filter((line) => line.length > 0 && !/^`{3,}/.test(line));
  const last = lines.at(-1);
  return last === undefined ? null : threadStatusLine(last);
}

function epochMs(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const ms = DateTime.isDateTime(value) ? DateTime.toEpochMillis(value) : Date.parse(String(value));
  return Number.isNaN(ms) ? null : ms;
}

/**
 * The agent ended its latest turn without touching its brief: that turn began after the brief
 * was set and ran to completion. A brief set during the turn, as agents do, is not stale. A turn
 * the user stopped, that failed or that hit a usage limit never got to update it, and a turn that
 * only answers a background-work wake need not.
 */
export function threadBriefStale(shell: ThreadStatusShell): boolean {
  const brief = shell.brief;
  if (brief == null || shell.status !== "completed" || shell.latestRunBackgroundWake === true) {
    return false;
  }
  const briefAt = epochMs(brief.updatedAt);
  const startedAt = epochMs(shell.latestRunStartedAt);
  const completedAt = epochMs(shell.latestRunCompletedAt);
  return briefAt !== null && startedAt !== null && completedAt !== null && briefAt < startedAt;
}

function needsYou(shell: ThreadStatusShell): string | null {
  const request = shell.pendingRuntimeRequest;
  if (request == null || request.blocking === false) return null;
  switch (request.kind) {
    case "user_input":
      return "a question";
    case "auth_refresh":
      return "a sign-in";
    default:
      return "an approval";
  }
}

export function threadStatusState(shell: ThreadStatusShell): ThreadStatusState {
  if (needsYou(shell) !== null) return "needs_you";
  if (
    (shell.activityRunStatus != null && ACTIVE_RUN_STATUSES.has(shell.activityRunStatus)) ||
    ACTIVE_RUN_STATUSES.has(shell.status)
  ) {
    return "working";
  }
  if (backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? [])) return "waiting";
  switch (shell.status) {
    case "failed":
      return "failed";
    case "interrupted":
    case "cancelled":
      return "stopped";
    default:
      return "idle";
  }
}

function pullRequestSummary(link: ThreadPullRequestWireLink): ThreadStatusPullRequest {
  const snapshot = link.snapshot;
  return {
    label: `#${link.number}`,
    url: link.url,
    state: snapshot?.state ?? null,
    draft: snapshot?.isDraft ?? false,
    checks: snapshot?.checksState ?? null,
    review: snapshot?.reviewDecision ?? null,
    conflicting: snapshot?.mergeability === "conflicting",
  };
}

function backgroundLabel(task: OrchestrationV2PendingBackgroundTask): string {
  return threadStatusLine(task.description?.trim() || task.kind, 80);
}

const CHILD_ORDER: Record<ThreadStatusState, number> = {
  needs_you: 0,
  failed: 1,
  working: 2,
  waiting: 3,
  stopped: 4,
  idle: 5,
};

export function threadStatusDigest(input: {
  readonly shell: ThreadStatusShell;
  readonly children?: ReadonlyArray<ThreadStatusChild>;
  readonly extras?: ThreadStatusExtras;
  readonly nowMs: number;
}): ThreadStatusDigest {
  const { shell } = input;
  const brief = shell.brief ?? null;
  const providerGoal =
    shell.goal?.status === "active" ? threadStatusLine(shell.goal.objective) : null;
  const pullRequests = [...visibleThreadPullRequests(shell.pullRequests ?? [])]
    .sort(
      (left, right) =>
        Number(left.snapshot?.state !== "open") - Number(right.snapshot?.state !== "open") ||
        threadPullRequestUpdatedAtMs(right) - threadPullRequestUpdatedAtMs(left),
    )
    .slice(0, SHOWN_PULL_REQUESTS)
    .map(pullRequestSummary);
  const children = (input.children ?? []).map((child) => ({
    title: threadStatusLine(child.shell.title, 80),
    link: child.link ?? null,
    state: threadStatusState(child.shell),
    note:
      (child.shell.brief?.next ? threadStatusLine(child.shell.brief.next) : null) ??
      child.lastLine ??
      null,
  }));
  const counts = { running: 0, done: 0, failed: 0 };
  for (const child of children) {
    if (child.state === "failed") counts.failed += 1;
    else if (child.state === "idle" || child.state === "stopped") counts.done += 1;
    else counts.running += 1;
  }
  const ownState = threadStatusState(shell);
  return {
    title: shell.title,
    goal: brief?.goal ? threadStatusLine(brief.goal) : providerGoal,
    next: brief?.next ? threadStatusLine(brief.next) : null,
    briefAgeMs:
      brief === null
        ? null
        : Math.max(0, input.nowMs - (Date.parse(brief.updatedAt) || input.nowMs)),
    status: brief?.status?.trim() ? brief.status.trim() : null,
    briefStale: threadBriefStale(shell),
    state: ownState === "idle" && counts.running > 0 ? "waiting" : ownState,
    needsYou: needsYou(shell),
    pullRequests,
    children: {
      ...counts,
      shown: [...children]
        .sort((left, right) => CHILD_ORDER[left.state] - CHILD_ORDER[right.state])
        .slice(0, SHOWN_CHILDREN),
    },
    background: (shell.pendingBackgroundTasks ?? [])
      .slice(0, SHOWN_BACKGROUND)
      .map(backgroundLabel),
    lastCheck: input.extras?.lastCheck ?? null,
    lastLine: input.extras?.lastLine ?? null,
  };
}

export function formatAge(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

const STATE_LABELS: Record<ThreadStatusState, string> = {
  needs_you: "needs you",
  working: "working",
  waiting: "waiting on background work",
  failed: "failed",
  stopped: "stopped",
  idle: "idle",
};

export function pullRequestStatusText(pullRequest: ThreadStatusPullRequest): string {
  const parts = [pullRequest.draft ? "draft" : (pullRequest.state ?? "unknown")];
  if (pullRequest.state === "open" || pullRequest.state === null) {
    if (pullRequest.checks !== null) parts.push(`checks ${pullRequest.checks}`);
    if (pullRequest.review !== null) parts.push(pullRequest.review.replace("-", " "));
    if (pullRequest.conflicting) parts.push("conflicting");
  }
  return `${pullRequest.label} ${parts.join(", ")}`;
}

/** One line for a list row: what needs the user, the next step, then PRs, children and work. */
export function threadStatusSummary(digest: ThreadStatusDigest): string {
  const { children } = digest;
  const total = children.running + children.done + children.failed;
  return [
    digest.needsYou === null ? null : `needs ${digest.needsYou}`,
    digest.next === null ? digest.goal : `Next: ${digest.next}`,
    ...digest.pullRequests
      .filter((pullRequest) => pullRequest.state !== "closed")
      .slice(0, 2)
      .map(pullRequestStatusText),
    total === 0
      ? null
      : `${children.running} of ${total} subagents running${children.failed > 0 ? `, ${children.failed} failed` : ""}`,
    digest.background.length === 0 ? null : `${digest.background.length} background`,
  ]
    .filter((part): part is string => part !== null)
    .join(" · ");
}

/** What a list row shows: the agent's own status prose on one line, else the digest's summary. */
export function threadStatusRowText(digest: ThreadStatusDigest): string {
  if (digest.status === null) return threadStatusSummary(digest);
  return digest.status.replace(/\s+/g, " ").trim();
}

/**
 * Plain text, one fact per line, for an agent's context or a copied status. `omitStatus` leaves the
 * agent's prose and the brief's age out, for a view that shows both above these lines.
 */
export function formatThreadStatus(
  digest: ThreadStatusDigest,
  options: { readonly link?: string; readonly omitStatus?: boolean } = {},
): string {
  const lines = [
    `${options.link ?? digest.title}: ${STATE_LABELS[digest.state]}${digest.needsYou ? ` (${digest.needsYou})` : ""}`,
  ];
  if (digest.status !== null && options.omitStatus !== true) {
    lines.push(
      `Status${digest.briefAgeMs === null ? "" : ` (updated ${formatAge(digest.briefAgeMs)}${digest.briefStale ? `; ${BRIEF_STALE_NOTE}` : ""})`}:`,
      digest.status,
    );
  }
  // The first brief line carries the brief's age; without prose it also carries the stale note.
  const age = (carries: boolean): string =>
    !carries || digest.briefAgeMs === null || options.omitStatus === true
      ? ""
      : ` (set ${formatAge(digest.briefAgeMs)}${digest.briefStale && digest.status === null ? `; ${BRIEF_STALE_NOTE}` : ""})`;
  if (digest.goal !== null) {
    lines.push(`Goal: ${digest.goal}${digest.status === null ? age(digest.next === null) : ""}`);
  }
  if (digest.next !== null) lines.push(`Next: ${digest.next}${age(true)}`);
  if (digest.pullRequests.length > 0) {
    lines.push(`PRs: ${digest.pullRequests.map(pullRequestStatusText).join("; ")}`);
  }
  const { children } = digest;
  if (children.shown.length > 0) {
    lines.push(
      `Subagents: ${children.running} running, ${children.done} done${children.failed > 0 ? `, ${children.failed} failed` : ""}`,
      ...children.shown.map(
        (child) =>
          `- ${child.link ?? child.title}: ${STATE_LABELS[child.state]}${child.note ? `. ${child.note}` : ""}`,
      ),
    );
  }
  if (digest.background.length > 0) lines.push(`Background: ${digest.background.join("; ")}`);
  if (digest.lastCheck) {
    lines.push(
      `Last check: ${threadStatusLine(digest.lastCheck.command, 100)} → ${digest.lastCheck.exitCode === null ? "no exit code" : `exit ${digest.lastCheck.exitCode}`}`,
    );
  }
  if (digest.lastLine !== null) lines.push(`Last said: ${digest.lastLine}`);
  return lines.join("\n");
}

// Commands whose exit code answers "did it pass": tests, type and lint checks, verify scripts.
const CHECK_COMMAND =
  /(?:^|[\s/;&|(])(?:test|tests|vitest|jest|pytest|tsc|typecheck|tc|lint|oxlint|eslint|check(?::[\w-]+)?|verify(?:-[\w-]+)?|precheck|cargo\s+(?:test|check|clippy)|go\s+(?:test|vet)|swift\s+test|xcodebuild\s+test|playwright)(?=$|[\s:;&|)/]|\.(?:[cm]?[jt]s|sh|py)\b)/i;

/** Whether a shell command is a test, check or verify run whose exit code is worth reporting. */
export function isCheckCommand(command: string): boolean {
  return CHECK_COMMAND.test(command);
}
