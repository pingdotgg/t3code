import type {
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ThreadShell,
  ThreadPullRequestWireLink,
} from "@t3tools/contracts";

import * as DateTime from "effect/DateTime";

import {
  backgroundWorkHoldsCompletion,
  backgroundWorkNeedsUserAction,
} from "./orchestrationV2PendingBackgroundWork.ts";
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
  | "activityRunStartedAt"
  | "pendingRuntimeRequest"
  | "pendingBackgroundTasks"
  | "pullRequests"
  | "goal"
  | "brief"
  | "latestRunStartedAt"
  | "latestRunCompletedAt"
  | "latestRunBackgroundWake"
  | "runningSubagentCount"
  | "blockedOnThreadWait"
> & {
  /** When the server last changed the thread; without it a working thread is never called silent. */
  readonly updatedAt?: OrchestrationV2ThreadShell["updatedAt"] | undefined;
};

/** What a blocking runtime request asks of the user. */
export type ThreadNeedsYouKind = "approval" | "question" | "sign_in";

/**
 * A working thread with no activity for this long, and no subagent or thread it waits on, has
 * likely hung: healthy long runs touch the thread every few minutes.
 */
export const THREAD_STALL_THRESHOLD_MS = 20 * 60_000;
/** A brief this old on a thread that is still at work no longer says where it is. */
export const BRIEF_AGED_WHILE_WORKING_MS = 30 * 60_000;

export interface ThreadStatusExtras {
  /** The latest line the agent wrote, when the caller has message bodies. */
  readonly lastLine?: string | null;
  /** The latest test, check or verify command and its exit code, when the caller has turn items. */
  readonly lastCheck?: { readonly command: string; readonly exitCode: number | null } | null;
}

export interface ThreadStatusChild extends ThreadStatusExtras {
  readonly shell: ThreadStatusShell;
  readonly link?: string;
  /** Clock for this child's environment when it runs on a different box from its parent. */
  readonly nowMs?: number;
  /** True when this child itself has active descendants, so its own silence is not a hang. */
  readonly hasRunningChildren?: boolean;
}

export interface ThreadStatusPullRequest {
  /** Canonical identity (`host/owner/repo#number`) independent of URL suffixes like `/files`. */
  readonly key: string;
  readonly label: string;
  readonly url: string;
  readonly state: "open" | "closed" | "merged" | null;
  readonly draft: boolean;
  readonly checks: "passing" | "failing" | "pending" | null;
  readonly review: "approved" | "changes-requested" | "review-required" | null;
  readonly conflicting: boolean;
  /** Epoch ms when the snapshot was last synced, normalized to a common clock; null when unsynced. */
  readonly syncedAtMs: number | null;
  /** Forge-supplied snapshot `updatedAt` epoch ms; null when absent or unsynced. */
  readonly forgeUpdatedAtMs: number | null;
  /** Sort timestamp (`snapshot.updatedAt ?? linkedAt`) for display ordering. */
  readonly updatedAtMs: number;
}

export interface ThreadStatusChildSummary {
  readonly title: string;
  readonly link: string | null;
  readonly state: ThreadStatusState;
  readonly note: string | null;
  /** Milliseconds since it last did anything, while it works; null otherwise. */
  readonly silentMs: number | null;
  readonly stalled: boolean;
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
  /** The latest brief is past `BRIEF_AGED_WHILE_WORKING_MS` while the thread still works or waits. */
  readonly briefAged: boolean;
  readonly state: ThreadStatusState;
  readonly needsYou: string | null;
  /** Milliseconds since the thread last did anything, while it works; null otherwise. */
  readonly silentMs: number | null;
  /** The thread or one of its subagents works but has gone silent past `THREAD_STALL_THRESHOLD_MS`. */
  readonly stalled: boolean;
  readonly stalledReason: "thread_silent" | "child_silent" | null;
  readonly pullRequests: ReadonlyArray<ThreadStatusPullRequest>;
  readonly children: {
    readonly running: number;
    readonly done: number;
    readonly failed: number;
    /** Running subagents that have gone silent; also counted in `running`. */
    readonly stalled: number;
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
// "waiting" is not here: a run in it waits on subagents, background work or a watch.
const RUNNING_RUN_STATUSES: ReadonlySet<string> = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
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

const NEEDS_YOU_LABELS: Record<ThreadNeedsYouKind, string> = {
  approval: "an approval",
  question: "a question",
  sign_in: "a sign-in",
};

export function threadNeedsYou(shell: ThreadStatusShell): ThreadNeedsYouKind | null {
  const request = shell.pendingRuntimeRequest;
  if (request != null && request.blocking !== false) {
    switch (request.kind) {
      case "user_input":
        return "question";
      case "auth_refresh":
        return "sign_in";
      default:
        return "approval";
    }
  }
  if (backgroundWorkNeedsUserAction(shell.pendingBackgroundTasks ?? [])) {
    return "question";
  }
  return null;
}

export function threadStatusState(shell: ThreadStatusShell): ThreadStatusState {
  if (threadNeedsYou(shell) !== null) return "needs_you";
  if (
    (shell.activityRunStatus != null && RUNNING_RUN_STATUSES.has(shell.activityRunStatus)) ||
    RUNNING_RUN_STATUSES.has(shell.status)
  ) {
    return "working";
  }
  if (
    shell.activityRunStatus === "waiting" ||
    shell.status === "waiting" ||
    backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? [])
  ) {
    return "waiting";
  }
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

function pullRequestSummary(
  link: ThreadPullRequestWireLink,
  clockOffsetMs = 0,
): ThreadStatusPullRequest {
  const snapshot = link.snapshot;
  const rawSyncedAtMs = epochMs(snapshot?.syncedAt);
  return {
    key: `${link.host.toLowerCase()}/${link.repository.toLowerCase()}#${link.number}`,
    label: `#${link.number}`,
    url: link.url,
    state: snapshot?.state ?? null,
    draft: snapshot?.isDraft ?? false,
    checks: snapshot?.checksState ?? null,
    review: snapshot?.reviewDecision ?? null,
    conflicting: snapshot?.mergeability === "conflicting",
    syncedAtMs: rawSyncedAtMs === null ? null : rawSyncedAtMs - clockOffsetMs,
    forgeUpdatedAtMs: epochMs(snapshot?.updatedAt),
    updatedAtMs: threadPullRequestUpdatedAtMs(link),
  };
}

function pullRequestStateRank(state: ThreadStatusPullRequest["state"]): number {
  if (state === "merged" || state === "closed") return 2;
  if (state === "open") return 1;
  return 0;
}

const CHECKS_TIE_RANK: Record<NonNullable<ThreadStatusPullRequest["checks"]>, number> = {
  passing: 1,
  pending: 2,
  failing: 3,
};

function pullRequestFreshnessKey(pr: ThreadStatusPullRequest): readonly number[] {
  return [
    pr.syncedAtMs !== null ? 1 : 0,
    pr.forgeUpdatedAtMs ?? Number.NEGATIVE_INFINITY,
    pr.syncedAtMs ?? Number.NEGATIVE_INFINITY,
    pullRequestStateRank(pr.state),
    Number(pr.checks === "failing" || pr.conflicting),
    pr.checks === null ? 0 : CHECKS_TIE_RANK[pr.checks],
    Number(pr.conflicting),
  ];
}

/**
 * Strict weak ordering over observations of the same PR so choosing the freshest copy is
 * transitive and independent of card order: synced before unsynced, forge `updatedAt` in the
 * forge clock (present before null), then normalized box `syncedAt` in the common clock, then
 * terminal/failing tie-breakers.
 */
export function isFresherPullRequest(
  candidate: ThreadStatusPullRequest,
  existing: ThreadStatusPullRequest,
): boolean {
  const left = pullRequestFreshnessKey(candidate);
  const right = pullRequestFreshnessKey(existing);
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) return left[index]! > right[index]!;
  }
  return false;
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

/** Milliseconds since the thread's latest change, while it works; null when that is unknown. */
function threadSilentMs(shell: ThreadStatusShell, state: ThreadStatusState, nowMs: number) {
  if (state !== "working") return null;
  const updatedAt = epochMs(shell.updatedAt);
  if (updatedAt === null) return null;
  const lastActivityAt = Math.max(
    updatedAt,
    ...[
      shell.latestRunStartedAt,
      shell.latestRunCompletedAt,
      shell.activityRunStartedAt,
      shell.brief?.updatedAt,
    ].flatMap((value) => epochMs(value) ?? []),
  );
  return Math.max(0, nowMs - lastActivityAt);
}

/** Silent past the threshold while nothing it waits on could explain the silence. */
function threadSilentTooLong(shell: ThreadStatusShell, silentMs: number | null): boolean {
  return (
    silentMs !== null &&
    silentMs >= THREAD_STALL_THRESHOLD_MS &&
    (shell.runningSubagentCount ?? 0) === 0 &&
    shell.blockedOnThreadWait !== true
  );
}

/**
 * Visible pull requests for a thread, deduplicated by PR identity, open and newest first.
 * `clockOffsetMs` (`serverNowMs - commonNowMs`) converts box-local `syncedAt` into the common
 * clock so multi-box freshness comparisons are unaffected by box clock skew.
 */
export function threadStatusPullRequests(
  shell: Pick<ThreadStatusShell, "pullRequests">,
  clockOffsetMs = 0,
): ReadonlyArray<ThreadStatusPullRequest> {
  const byKey = new Map<string, ThreadStatusPullRequest>();
  for (const link of visibleThreadPullRequests(shell.pullRequests ?? [])) {
    const summary = pullRequestSummary(link, clockOffsetMs);
    const previous = byKey.get(summary.key);
    if (previous === undefined || isFresherPullRequest(summary, previous)) {
      byKey.set(summary.key, summary);
    }
  }
  return [...byKey.values()].sort(
    (left, right) =>
      Number(left.state !== "open") - Number(right.state !== "open") ||
      right.updatedAtMs - left.updatedAtMs,
  );
}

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
  const pullRequests = threadStatusPullRequests(shell).slice(0, SHOWN_PULL_REQUESTS);
  const children = (input.children ?? []).map((child): ThreadStatusChildSummary => {
    const state = threadStatusState(child.shell);
    const silentMs = threadSilentMs(child.shell, state, child.nowMs ?? input.nowMs);
    return {
      title: threadStatusLine(child.shell.title, 80),
      link: child.link ?? null,
      state,
      note:
        (child.shell.brief?.next ? threadStatusLine(child.shell.brief.next) : null) ??
        child.lastLine ??
        null,
      silentMs,
      stalled:
        child.hasRunningChildren === true ? false : threadSilentTooLong(child.shell, silentMs),
    };
  });
  const counts = { running: 0, done: 0, failed: 0, stalled: 0 };
  for (const child of children) {
    if (child.state === "failed") counts.failed += 1;
    else if (child.state === "idle" || child.state === "stopped") counts.done += 1;
    else counts.running += 1;
    if (child.stalled) counts.stalled += 1;
  }
  const ownState = threadStatusState(shell);
  const needsYouKind = threadNeedsYou(shell);
  const state = ownState === "idle" && counts.running > 0 ? "waiting" : ownState;
  const silentMs = threadSilentMs(shell, ownState, input.nowMs);
  // A lead waiting on its running subagents is quiet by design; a silent subagent is the hang.
  const ownStalled = threadSilentTooLong(shell, silentMs) && counts.running === 0;
  const briefUpdatedAt = brief === null ? null : epochMs(brief.updatedAt);
  const briefAgeMs = briefUpdatedAt === null ? null : Math.max(0, input.nowMs - briefUpdatedAt);
  const childRank = (child: ThreadStatusChildSummary) =>
    child.stalled ? CHILD_ORDER.failed : CHILD_ORDER[child.state];
  return {
    title: shell.title,
    goal: brief?.goal ? threadStatusLine(brief.goal) : providerGoal,
    next: brief?.next ? threadStatusLine(brief.next) : null,
    briefAgeMs,
    status: brief?.status?.trim() ? brief.status.trim() : null,
    briefStale: threadBriefStale(shell),
    briefAged:
      (state === "working" || state === "waiting") &&
      briefAgeMs !== null &&
      briefAgeMs >= BRIEF_AGED_WHILE_WORKING_MS,
    state,
    needsYou: needsYouKind === null ? null : NEEDS_YOU_LABELS[needsYouKind],
    silentMs,
    stalled: ownStalled || counts.stalled > 0,
    stalledReason: ownStalled ? "thread_silent" : counts.stalled > 0 ? "child_silent" : null,
    pullRequests,
    children: {
      ...counts,
      shown: [...children]
        .sort((left, right) => childRank(left) - childRank(right))
        .slice(0, SHOWN_CHILDREN),
    },
    background: (shell.pendingBackgroundTasks ?? [])
      .slice(0, SHOWN_BACKGROUND)
      .map(backgroundLabel),
    lastCheck: input.extras?.lastCheck ?? null,
    lastLine: input.extras?.lastLine ?? null,
  };
}

/** A rounded length of time ("25m", "2h", "3d"); null under a minute. */
function formatDuration(ms: number): string | null {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return null;
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

export function formatAge(ms: number): string {
  const duration = formatDuration(ms);
  return duration === null ? "just now" : `${duration} ago`;
}

function hangingNote(silentMs: number | null): string {
  const duration = silentMs === null ? null : formatDuration(silentMs);
  return duration === null ? "possibly hanging" : `possibly hanging, silent for ${duration}`;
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
    digest.stalledReason === "thread_silent" ? hangingNote(digest.silentMs) : null,
    digest.next === null ? digest.goal : `Next: ${digest.next}`,
    ...digest.pullRequests
      .filter((pullRequest) => pullRequest.state !== "closed")
      .slice(0, 2)
      .map(pullRequestStatusText),
    total === 0
      ? null
      : `${children.running} of ${total} subagents running${children.failed > 0 ? `, ${children.failed} failed` : ""}${children.stalled > 0 ? `, ${children.stalled} hanging` : ""}`,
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
    `${options.link ?? digest.title}: ${STATE_LABELS[digest.state]}${digest.needsYou ? ` (${digest.needsYou})` : ""}${digest.stalledReason === "thread_silent" ? ` (${hangingNote(digest.silentMs)})` : ""}`,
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
      `Subagents: ${children.running} running, ${children.done} done${children.failed > 0 ? `, ${children.failed} failed` : ""}${children.stalled > 0 ? `, ${children.stalled} hanging` : ""}`,
      ...children.shown.map(
        (child) =>
          `- ${child.link ?? child.title}: ${STATE_LABELS[child.state]}${child.stalled ? ` (${hangingNote(child.silentMs)})` : ""}${child.note ? `. ${child.note}` : ""}`,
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
