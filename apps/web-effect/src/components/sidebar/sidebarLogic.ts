import { normalizeSearchText } from "@t3tools/shared/searchRanking";
import {
  adjacentGroupMembers,
  placePinnedGroups,
  threadGroups,
} from "@t3tools/client-runtime/state/thread-groups";
import {
  canSnooze,
  effectiveSnoozed,
  hasUnseenPermissionDenial,
  type ThreadSnoozeShell,
  threadWokeAt,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  activeThreadSortKey,
  getThreadSortTimestamp,
  resolveSettledThreadTimestamp,
  resolveThreadActivityTimestamp,
  sortActiveThreadsByOrderKey,
  sortPinnedThreadsByOrderKey,
  sortSettledThreads,
} from "@t3tools/client-runtime/state/thread-sort";
import { sortSnoozedThreads } from "@t3tools/client-runtime/state/thread-list";
import {
  inboxActiveOrder,
  sortInboxThreadsByReturn,
  sortWorkingThreadsBySend,
} from "@t3tools/client-runtime/state/thread-inbox";
import {
  findNamedThreadPullRequest,
  foldSearchQuery,
  rankSearchItems,
  referencesNameLink,
  scoreThreadSearch,
  type ThreadSearchSubject,
} from "@t3tools/shared/paletteSearch";
import {
  threadSearchPullRequests,
  visibleThreadPullRequests,
} from "@t3tools/shared/threadPullRequests";
import { resolveThreadCurrentPullRequestLink } from "@t3tools/client-runtime/thread-pull-requests";
import { projectKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { ProjectId, RunId } from "@t3tools/contracts/baseSchemas";
import { type SidebarProjectSortOrder } from "@t3tools/contracts/settings";
import { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import { ThreadIssueLink } from "@t3tools/contracts/issue";
import { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as Schema from "effect/Schema";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
import { comboboxContains } from "../../lib/comboboxFilter.ts";

import {
  hasUnseenCompletion,
  ProjectItem,
  projectRefOf,
  sameProjectRef,
  sameThreadRef,
  ThreadItem,
  threadRefOf,
} from "../../model.ts";
import { PROJECT_ICON_BADGE_CLASSES } from "../../ui/index.ts";

export const SidebarProjectIcon = Schema.Struct({
  kind: Schema.Literals(["lucide", "emoji", "monogram"]),
  value: Schema.String,
  color: Schema.optional(Schema.String),
});
export type SidebarProjectIcon = typeof SidebarProjectIcon.Type;

/**
 * The shell row the sidebar reads. Every field past `ThreadItem` is optional,
 * so today's shell projection fits and richer projections light up more state.
 * `ref` and `groupProject` are built once per shell row (see `sidebarThreadOf`).
 */
export const SidebarThread = Schema.Struct({
  ...ThreadItem.fields,
  ref: ScopedThreadRef,
  /** The project the row shows under: its own, or the group's when grouping folded it in. */
  groupProject: ScopedProjectRef,
  createdAt: Schema.optional(Schema.String),
  pinOrderKey: Schema.optional(Schema.NullOr(Schema.String)),
  activeOrderKey: Schema.optional(Schema.NullOr(Schema.String)),
  activeOrderAt: Schema.optional(Schema.NullOr(Schema.String)),
  unsettledAt: Schema.optional(Schema.NullOr(Schema.String)),
  snoozedAt: Schema.optional(Schema.NullOr(Schema.String)),
  autoSettleDisabled: Schema.optional(Schema.Boolean),
  worktreePath: Schema.optional(Schema.NullOr(Schema.String)),
  latestUserMessageAt: Schema.optional(Schema.NullOr(Schema.String)),
  pendingRequestKind: Schema.optional(Schema.NullOr(Schema.String)),
  pendingUserInputAt: Schema.optional(Schema.NullOr(Schema.String)),
  pendingSubagentRequest: Schema.optional(
    Schema.NullOr(Schema.Literals(["approval", "user_input"])),
  ),
  pendingGuestMessageCount: Schema.optional(Schema.Number),
  /** The latest run ended on tool calls the provider blocked. */
  latestRunPermissionDenied: Schema.optional(Schema.Boolean),
  lastErrorClass: Schema.optional(Schema.NullOr(Schema.String)),
  titleRegenerating: Schema.optional(Schema.Boolean),
  goalActive: Schema.optional(Schema.Boolean),
  pullRequest: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        number: Schema.Number,
        url: Schema.String,
        state: Schema.optional(Schema.String),
        /** Where the reference is read from, for its live summary; older rows lack them. */
        projectId: Schema.optional(ProjectId),
        repository: Schema.optional(Schema.String),
        /** The thread's own link, or the one found for its branch. */
        source: Schema.optional(Schema.Literals(["linked", "branch"])),
      }),
    ),
  ),
  pullRequests: Schema.optional(Schema.Array(ThreadPullRequestLink)),
  issues: Schema.optional(Schema.Array(ThreadIssueLink)),
  diffInsertions: Schema.optional(Schema.Number),
  diffDeletions: Schema.optional(Schema.Number),
  environmentLabel: Schema.optional(Schema.NullOr(Schema.String)),
  /**
   * The thread's own project when grouping folded it under another row's project; its icon
   * is drawn from this one, as apps/web's rows do.
   */
  memberProject: Schema.optional(
    Schema.Struct({
      ref: ScopedProjectRef,
      title: Schema.String,
      workspaceRoot: Schema.String,
      faviconPath: Schema.optional(Schema.NullOr(Schema.String)),
      icon: Schema.optional(Schema.NullOr(SidebarProjectIcon)),
      /** A subfolder of the group's repository: the row names it rather than the group. */
      subfolder: Schema.optional(Schema.Boolean),
    }),
  ),
});
export type SidebarThread = typeof SidebarThread.Type;

/**
 * apps/web's listedThreadGroups: the groups a thread can join, by name. A group whose members
 * have all settled is left out; reopen one of its threads to list it again.
 */
export const joinableThreadGroups = (threads: ReadonlyArray<SidebarThread>) =>
  [...threadGroups(threads).values()]
    .filter((members) => members.some((thread) => thread.settled !== true))
    .flatMap((members) => (members[0]?.group === undefined ? [] : [members[0].group]))
    .toSorted((a, b) => a.name.localeCompare(b.name));

type GroupedRow = ThreadItem & {
  readonly groupProject?: ScopedProjectRef;
  readonly memberProject?: ProjectItem;
  readonly memberIsSubfolder?: boolean;
};

// Unchanged shell rows keep their identity, so the sidebar's rows do too.
const sidebarThreads = new WeakMap<GroupedRow, SidebarThread>();
const sidebarProjects = new WeakMap<ProjectItem, SidebarProject>();

/** A shell thread as the sidebar and palette key it; `groupProject` is the row it shows under. */
export const sidebarThreadOf = (thread: GroupedRow): SidebarThread => {
  let row = sidebarThreads.get(thread);
  if (row === undefined) sidebarThreads.set(thread, (row = toSidebarThread(thread)));
  return row;
};

/** A shell project as the sidebar and palette read it, with its `ref`. */
export const sidebarProjectOf = (project: ProjectItem): SidebarProject => {
  let row = sidebarProjects.get(project);
  if (row === undefined) {
    sidebarProjects.set(project, (row = { ...project, ref: projectRefOf(project) }));
  }
  return row;
};

const toSidebarThread = (thread: GroupedRow): SidebarThread => {
  const { groupProject, memberProject, memberIsSubfolder, ...row } = thread;
  return {
    ...row,
    ref: threadRefOf(thread),
    groupProject: groupProject ?? {
      environmentId: thread.environmentId,
      projectId: thread.projectId,
    },
    ...(memberProject === undefined
      ? {}
      : {
          memberProject: {
            ref: projectRefOf(memberProject),
            title: memberProject.title,
            workspaceRoot: memberProject.workspaceRoot,
            ...(memberProject.faviconPath ? { faviconPath: memberProject.faviconPath } : {}),
            ...(memberProject.icon !== undefined ? { icon: memberProject.icon } : {}),
            ...(memberIsSubfolder === true ? { subfolder: true } : {}),
          },
        }),
  };
};

export const SidebarProject = Schema.Struct({
  ...ProjectItem.fields,
  ref: ScopedProjectRef,
  pinned: Schema.optional(Schema.Boolean),
  archived: Schema.optional(Schema.Boolean),
  icon: Schema.optional(Schema.NullOr(SidebarProjectIcon)),
  faviconUrl: Schema.optional(Schema.NullOr(Schema.String)),
  environmentLabel: Schema.optional(Schema.NullOr(Schema.String)),
});
export type SidebarProject = typeof SidebarProject.Type;

export type SidebarSection = "pinned" | "active" | "working" | "snoozed" | "settled";

export type SidebarThreadStatus =
  | "approval"
  | "input"
  | "action"
  | "request"
  | "preparing"
  | "working"
  | "waiting"
  | "failed"
  | "limited"
  | "ready";

const RUN_ACTIVE = new Set(["queued", "starting", "running"]);

/** A thread's state alone, without the ids that name it. */
type ThreadState = Omit<
  SidebarThread,
  "id" | "ref" | "environmentId" | "projectId" | "groupProject" | "provider"
>;

function snoozeShellOf(thread: ThreadState): ThreadSnoozeShell {
  const isUserInput = thread.pendingRequestKind === "user_input";
  return {
    snoozedUntil: thread.snoozedUntil ?? null,
    snoozedAt: thread.snoozedAt ?? null,
    hasPendingApprovals: thread.hasPendingApproval && !isUserInput,
    hasPendingUserInput: thread.hasPendingApproval && isUserInput,
    pendingUserInputAt: thread.pendingUserInputAt ?? null,
    pendingSubagentRequest: thread.pendingSubagentRequest ?? null,
    pendingGuestMessageCount: thread.pendingGuestMessageCount ?? 0,
    latestUserMessageAt: thread.latestUserMessageAt ?? null,
    runtime: { status: thread.status, updatedAt: thread.updatedAt },
    latestRun:
      thread.latestRunCompletedAt != null || thread.status !== "idle"
        ? { status: thread.status, completedAt: thread.latestRunCompletedAt ?? null }
        : null,
  };
}

export function isSnoozedNow(thread: ThreadState, now: string): boolean {
  if (thread.settled === true) return false;
  return effectiveSnoozed(snoozeShellOf(thread), { now });
}

/** client-runtime's threadGroupSnoozeTargets test: snoozed now, settled or not. */
export function hasActiveSnooze(thread: ThreadState, now: string): boolean {
  return effectiveSnoozed(snoozeShellOf(thread), { now });
}

export function canSnoozeNow(thread: ThreadState, now: string): boolean {
  return canSnooze(snoozeShellOf(thread), { now });
}

/** When a snoozed thread woke and the user has not opened it since. */
export function wokeAtUnseen(thread: SidebarThread, now: string): string | null {
  const wokeAt = threadWokeAt(snoozeShellOf(thread), { now });
  if (wokeAt === null || thread.settled === true) return null;
  const visited = thread.lastVisitedAt ? Date.parse(thread.lastVisitedAt) : Number.NaN;
  return Number.isNaN(visited) || visited < Date.parse(wokeAt) ? wokeAt : null;
}

/**
 * What the thread, or a subagent or side chat under it, waits on the user for, in apps/web's
 * order: approvals first, its own then a child's.
 */
export function pendingRequestOf(
  thread: Pick<
    ThreadState,
    "hasPendingApproval" | "pendingRequestKind" | "pendingSubagentRequest" | "waitsOnUserAction"
  >,
): "approval" | "input" | "action" | null {
  const own = thread.hasPendingApproval
    ? thread.pendingRequestKind === "user_input"
      ? "input"
      : "approval"
    : null;
  if (own === "approval" || thread.pendingSubagentRequest === "approval") return "approval";
  const input = own ?? (thread.pendingSubagentRequest === "user_input" ? "input" : null);
  // client-runtime's waitsOnlyOnUserAction: no question to answer, only work the user can finish.
  return input === "input" &&
    thread.waitsOnUserAction === true &&
    thread.pendingSubagentRequest !== "user_input"
    ? "action"
    : input;
}

export function resolveThreadStatus(thread: ThreadState): SidebarThreadStatus {
  const request = pendingRequestOf(thread);
  if (request !== null) return request;
  if ((thread.pendingGuestMessageCount ?? 0) > 0) return "request";
  if (thread.status === "preparing") return "preparing";
  if (RUN_ACTIVE.has(thread.status)) return "working";
  if (thread.status === "waiting") return "waiting";
  if (thread.status === "failed" || thread.lastError) {
    const completed = thread.latestRunCompletedAt ? Date.parse(thread.latestRunCompletedAt) : NaN;
    const visited = thread.lastVisitedAt ? Date.parse(thread.lastVisitedAt) : NaN;
    // A failure the user already opened settles to ready, like Done.
    if (!Number.isNaN(completed) && !Number.isNaN(visited) && visited >= completed) return "ready";
    return thread.lastErrorClass === "usage_limit" ? "limited" : "failed";
  }
  // client-runtime's resolveThreadListRowStatus: a run that ended on blocked tool calls, not
  // opened since, asks for the user.
  return hasUnseenPermissionDenial({
    source: thread,
    latestRun: { completedAt: thread.latestRunCompletedAt ?? null },
    lastVisitedAt: thread.lastVisitedAt,
  })
    ? "action"
    : "ready";
}

export type TopStatusIcon =
  | "working"
  | "waiting"
  | "input"
  | "action"
  | "request"
  | "approval"
  | "failed"
  | "done"
  | "woke"
  | "connection";

/** Why an environment can't report on its running threads, as apps/web's row says it. */
export type EnvironmentConnection = "connecting" | "reconnecting" | "offline";

/** apps/web's `presentConnectionState` phase, narrowed to the states a row reports. */
export function environmentConnectionOf(entry: {
  readonly phase: string;
  readonly attempt?: number | undefined;
  readonly error: string | null;
}): EnvironmentConnection | null {
  switch (entry.phase) {
    case "connected":
      return null;
    case "connecting":
      return (entry.attempt ?? 0) <= 1 && entry.error === null ? "connecting" : "reconnecting";
    case "backoff":
      return "reconnecting";
    default:
      return "offline";
  }
}

export interface TopStatus {
  readonly label: string;
  readonly icon: TopStatusIcon;
  readonly className: string;
}

export function resolveTopStatus(input: {
  readonly thread: SidebarThread;
  readonly status: SidebarThreadStatus;
  readonly isUnread: boolean;
  readonly isWoke: boolean;
  /** The thread's environment is down; a running thread says so instead of its run. */
  readonly connection?: EnvironmentConnection | null;
  readonly resolve?: M;
}): TopStatus | null {
  const m = input.resolve ?? mSource;
  const running =
    input.status === "preparing" || input.status === "working" || input.status === "waiting";
  if (running && input.connection != null) {
    return {
      label:
        input.connection === "connecting"
          ? m(msg("Connecting"))
          : input.connection === "reconnecting"
            ? m(msg("Reconnecting"))
            : m(msg("Offline")),
      icon: "connection",
      className: "text-muted-foreground",
    };
  }
  switch (input.status) {
    case "preparing":
      return {
        label: m(msg("Setting up")),
        icon: "working",
        className: "text-info-foreground",
      };
    case "working":
      return {
        label:
          input.thread.goalActive === true
            ? m(msg({ context: "thread status: working on a goal" })`Goal`)
            : m(msg({ context: "thread status" })`Working`),
        icon: "working",
        className: "text-info-foreground",
      };
    case "waiting":
      return {
        label: m(msg({ context: "thread status" })`Waiting`),
        icon: "waiting",
        className: "text-muted-foreground",
      };
    case "approval":
      return {
        label: m(msg({ context: "thread status: needs approval" })`Approval`),
        icon: "approval",
        className: "text-warning-foreground",
      };
    case "input":
      return {
        label: m(msg({ context: "thread status: needs user input" })`Input`),
        icon: "input",
        className: "text-info-foreground",
      };
    case "action":
      return {
        label: m(
          msg({
            context:
              "thread status: the agent waits until the user does something outside the thread",
          })`Needs you`,
        ),
        icon: "action",
        className: "text-info-foreground",
      };
    case "request":
      return {
        label: m(msg({ context: "thread status: guest request" })`Request`),
        icon: "request",
        className: "text-info-foreground",
      };
    case "limited":
      return {
        label: m(msg({ context: "thread status: usage limited" })`Limited`),
        icon: "failed",
        className: "text-warning-foreground",
      };
    case "failed":
      return {
        label: m(msg({ context: "thread status" })`Failed`),
        icon: "failed",
        className: "text-error",
      };
    case "ready":
      break;
  }
  if (input.isWoke)
    return {
      label: m(msg({ context: "thread status: woke from snooze" })`Woke`),
      icon: "woke",
      className: "text-info-foreground",
    };
  if (input.isUnread)
    return {
      label: m(msg({ context: "thread status" })`Done`),
      icon: "done",
      className: "text-success-foreground",
    };
  return null;
}

export function shouldRecede(input: {
  readonly status: SidebarThreadStatus;
  readonly isUnread: boolean;
  readonly isWoke: boolean;
  readonly isActive: boolean;
  readonly isSelected: boolean;
}): boolean {
  if (input.isActive || input.isSelected) return false;
  if (input.status === "input" || input.status === "action" || input.status === "request")
    return false;
  if (input.status === "preparing" || input.status === "working" || input.status === "waiting") {
    return true;
  }
  if (input.status === "ready" || input.status === "approval") {
    return !input.isUnread && !input.isWoke;
  }
  return false;
}

export function isUnreadThread(thread: SidebarThread): boolean {
  return hasUnseenCompletion(thread);
}

/** client-runtime's isThreadWorking: a request waiting on someone moves the thread out of Working. */
export function isWorking(thread: SidebarThread): boolean {
  if (thread.hasPendingApproval || thread.pendingSubagentRequest != null) return false;
  if ((thread.pendingGuestMessageCount ?? 0) > 0) return false;
  return (
    thread.status === "preparing" || RUN_ACTIVE.has(thread.status) || thread.status === "waiting"
  );
}

/** Fills the sort helpers' required fields from what the projection carries. */
function withSortFields(thread: SidebarThread) {
  return {
    ...thread,
    createdAt: thread.createdAt ?? thread.updatedAt,
    settledAt: thread.settledAt ?? null,
    unsettledAt: thread.unsettledAt ?? null,
    activeOrderKey: thread.activeOrderKey ?? null,
    activeOrderAt: thread.activeOrderAt ?? null,
    latestUserMessageAt: thread.latestUserMessageAt ?? null,
    latestRun:
      thread.latestRunCompletedAt != null || thread.latestRunRequestedAt != null
        ? {
            // A stand-in run: the shell names no run, only when the latest one ran.
            runId: RunId.make(`${threadKey(thread.ref)}:latest`),
            status: "completed" as const,
            requestedAt: thread.latestRunRequestedAt ?? null,
            startedAt: null,
            completedAt: thread.latestRunCompletedAt ?? null,
            assistantMessageId: null,
          }
        : null,
  };
}

/**
 * The key an Active row sorts by, as apps/web's: its drop order, overtaken by a newer return from
 * Working while that shelf is on.
 */
const INBOX_ACTIVE_ORDER = inboxActiveOrder();

export const activeSortKeyOf = (thread: SidebarThread, workingShelf: boolean): string =>
  workingShelf
    ? INBOX_ACTIVE_ORDER.key(withSortFields(thread))
    : activeThreadSortKey(withSortFields(thread));

export function threadActivityTimestamp(thread: SidebarThread): string | null {
  return resolveThreadActivityTimestamp(withSortFields(thread));
}

export function settledTimestamp(thread: SidebarThread): string | null {
  return resolveSettledThreadTimestamp(withSortFields(thread));
}

export interface SidebarPartition {
  readonly pinned: ReadonlyArray<SidebarThread>;
  readonly active: ReadonlyArray<SidebarThread>;
  readonly working: ReadonlyArray<SidebarThread>;
  readonly snoozed: ReadonlyArray<SidebarThread>;
  readonly settled: ReadonlyArray<SidebarThread>;
}

/** Whether `thread` shows under one of `scope`'s projects; an empty scope holds every project. */
export const inProjectScope = (
  scope: ReadonlyArray<ScopedProjectRef>,
  project: ScopedProjectRef,
): boolean => scope.length === 0 || scope.some((ref) => sameProjectRef(ref, project));

export const includesThread = (
  refs: ReadonlyArray<ScopedThreadRef>,
  thread: ScopedThreadRef,
): boolean => refs.some((ref) => sameThreadRef(ref, thread));

export const includesProject = (
  refs: ReadonlyArray<ScopedProjectRef>,
  project: ScopedProjectRef,
): boolean => refs.some((ref) => sameProjectRef(ref, project));

let lastSettled: ReadonlyArray<SidebarThread> = [];
let lastSortedSettled: ReadonlyArray<SidebarThread> = [];

/** The Settled shelf's order, reused while its rows are unchanged and other threads stream. */
function sortSettledRows(settled: ReadonlyArray<SidebarThread>): ReadonlyArray<SidebarThread> {
  if (
    settled.length === lastSettled.length &&
    settled.every((thread, index) => thread === lastSettled[index])
  ) {
    return lastSortedSettled;
  }
  const byRef = new Map(settled.map((thread) => [thread.ref, thread]));
  lastSettled = settled;
  lastSortedSettled = sortSettledThreads(settled.map(withSortFields)).map((thread) =>
    byRef.get(thread.ref)!,
  );
  return lastSortedSettled;
}

export function partitionThreads(input: {
  readonly threads: ReadonlyArray<SidebarThread>;
  readonly projectScope: ReadonlyArray<ScopedProjectRef>;
  readonly workingShelf: boolean;
  /** apps/web's sortActiveBySend: project folders order threads by their latest send. */
  readonly projectFolders?: boolean;
  readonly now: string;
  /** apps/web's heldRow: a row being renamed stays in the section its rename began in. */
  readonly held?: { readonly key: string; readonly section: SidebarSection } | null;
}): SidebarPartition {
  const pinned: SidebarThread[] = [];
  const active: SidebarThread[] = [];
  const working: SidebarThread[] = [];
  const snoozed: SidebarThread[] = [];
  const settled: SidebarThread[] = [];
  for (const thread of input.threads) {
    if (!inProjectScope(input.projectScope, thread.groupProject)) continue;
    if (input.held != null && input.held.key === threadKey(thread.ref)) {
      ({ pinned, active, working, snoozed, settled })[input.held.section].push(thread);
    } else if (isSnoozedNow(thread, input.now)) snoozed.push(thread);
    else if (thread.settled === true) settled.push(thread);
    else if (thread.pinned === true) pinned.push(thread);
    // A group stays in place while its members work, so its threads never wait in Working.
    else if (input.workingShelf && thread.group === undefined && isWorking(thread)) {
      working.push(thread);
    } else active.push(thread);
  }
  // apps/web's thread groups: a pinned member keeps its whole group in Pinned, and each group's
  // members list together where its highest member sorts. Active and Snoozed list groups first.
  placePinnedGroups(pinned, active);
  // The sort helpers copy each row; its `ref` is the row's own, so it maps the copy back.
  const unwrap = <T extends { readonly ref: ScopedThreadRef }>(sorted: ReadonlyArray<T>) => {
    const byRef = new Map(input.threads.map((thread) => [thread.ref, thread]));
    return sorted.map((thread) => byRef.get(thread.ref)!);
  };
  return {
    pinned: adjacentGroupMembers(unwrap(sortPinnedThreadsByOrderKey(pinned.map(withSortFields)))),
    // apps/web: by latest send in folders, newest return while the Working shelf is on,
    // else the manual order.
    active: adjacentGroupMembers(
      unwrap(
        input.projectFolders === true
          ? sortWorkingThreadsBySend(active.map(withSortFields))
          : input.workingShelf
            ? sortInboxThreadsByReturn(active.map(withSortFields))
            : sortActiveThreadsByOrderKey(active.map(withSortFields)),
      ),
      true,
    ),
    working: working.toSorted((a, b) =>
      (b.latestUserMessageAt ?? b.updatedAt).localeCompare(a.latestUserMessageAt ?? a.updatedAt),
    ),
    snoozed: adjacentGroupMembers(sortSnoozedThreads(snoozed), true),
    settled: sortSettledRows(settled),
  };
}

/**
 * The pull request ⇧⌘C and "Copy PR link" copy: apps/web's current one among the thread's links,
 * else the shell's linked or branch pull request.
 */
export function currentPullRequestUrl(thread: SidebarThread): string | null {
  return (
    resolveThreadCurrentPullRequestLink(thread.pullRequests ?? [])?.url ??
    thread.pullRequest?.url ??
    null
  );
}

/** client-runtime's threadGroupPullRequestCount: a fork keeps its source's pull requests, so each counts once. */
export function groupPullRequestCount(members: ReadonlyArray<SidebarThread>): number {
  const urls = new Set<string>();
  for (const thread of members) {
    const visible = visibleThreadPullRequests(thread.pullRequests ?? []);
    for (const link of visible) urls.add(link.url);
    if (visible.length === 0 && thread.pullRequest) urls.add(thread.pullRequest.url);
  }
  return urls.size;
}

/**
 * client-runtime's `filterSearchableThreads` past what the shells already leave out: remote
 * delegates and the copies a move to another machine left behind do not flood search.
 */
export const isSearchableThread = (thread: SidebarThread) =>
  thread.delegated !== true && thread.handoff?.state !== "departed";

/**
 * What a thread is ranked by in the sidebar filter and palette, as client-runtime's
 * `threadSearchSubject`: title, branch, project, every linked pull request and recent activity.
 * The environment is matched only when there are two or more.
 */
export function threadSearchSubjectOf(
  thread: SidebarThread,
  projectTitle: string | null,
  environmentLabel: string | null = null,
): ThreadSearchSubject {
  const activity = threadActivityTimestamp(thread);
  const linked = threadSearchPullRequests({ pullRequests: thread.pullRequests });
  const own = thread.pullRequest;
  // A branch pull request is searchable even when it is not one of the thread's links.
  const branch =
    own &&
    own.source === "branch" &&
    !linked.some((link) => referencesNameLink(link.references, own.url))
      ? [{ number: own.number, references: [own.url] }]
      : [];
  return {
    id: threadKey(thread.ref),
    title: thread.title,
    branch: thread.branch,
    projectTitle,
    environmentLabel,
    pullRequests:
      linked.length > 0 || !own
        ? [...branch, ...linked]
        : [{ number: own.number, references: [own.url] }],
    activityAt: activity === null ? null : Date.parse(activity),
  };
}

/** apps/web's pullRequestMatchesSearchQuery: every word of `query` is in a linked pull request. */
export function pullRequestMatchesSearchQuery(thread: SidebarThread, query: string): boolean {
  const normalizedQuery = normalizeSearchText(query);
  if (normalizedQuery.length === 0) return false;
  const haystack = normalizeSearchText(
    (threadSearchSubjectOf(thread, null).pullRequests ?? [])
      .flatMap((pullRequest) => [
        `#${pullRequest.number}`,
        ...(pullRequest.references ?? []),
        ...(pullRequest.title ? [pullRequest.title] : []),
      ])
      .join(" "),
  );
  return normalizedQuery.split(" ").every((token) => haystack.includes(token));
}

/** The pull request the whole search names, as apps/web's thread search finds it. */
export const searchNamedPullRequest = (thread: SidebarThread, query: string) =>
  findNamedThreadPullRequest(
    foldSearchQuery(query),
    threadSearchSubjectOf(thread, null).pullRequests,
  );

/**
 * Ranks threads for the sidebar filter with the palette's thread matcher, as client-runtime's
 * `searchThreadList`: by title, branch, pull request, project (`projectTitleOf`) and machine
 * (`environmentLabelOf`), at most `limit` of them. `contextOnly` marks a thread matched only by its
 * project or machine name.
 */
export function searchThreads(input: {
  readonly threads: ReadonlyArray<SidebarThread>;
  readonly query: string;
  readonly projectScope: ReadonlyArray<ScopedProjectRef>;
  /** Epoch milliseconds that recency is ranked against. */
  readonly now: number;
  readonly projectTitleOf: (thread: SidebarThread) => string | null;
  readonly environmentLabelOf: (thread: SidebarThread) => string | null;
  readonly limit?: number;
}): ReadonlyArray<{ readonly thread: SidebarThread; readonly contextOnly: boolean }> {
  const query = foldSearchQuery(input.query.trim());
  if (query.length === 0) return [];
  const candidates = input.threads.filter(
    (thread) =>
      isSearchableThread(thread) && inProjectScope(input.projectScope, thread.groupProject),
  );
  const now = input.now;
  const ranked = rankSearchItems(candidates, (thread, options) =>
    scoreThreadSearch(
      query,
      threadSearchSubjectOf(thread, input.projectTitleOf(thread), input.environmentLabelOf(thread)),
      now,
      // A list filter, as on web: a pick would move rows unexplained.
      { ...options, picks: false },
    ),
  ).map(({ item, match }) => ({ thread: item, contextOnly: match.contextOnly === true }));
  return input.limit === undefined ? ranked : ranked.slice(0, input.limit);
}

export function resolveAdjacentThread(
  refs: ReadonlyArray<ScopedThreadRef>,
  current: ScopedThreadRef | null,
  direction: "previous" | "next",
): ScopedThreadRef | null {
  if (refs.length === 0) return null;
  if (current === null) {
    return direction === "previous" ? (refs.at(-1) ?? null) : (refs[0] ?? null);
  }
  const index = refs.findIndex((ref) => sameThreadRef(ref, current));
  if (index === -1) return null;
  return direction === "previous" ? (refs[index - 1] ?? null) : (refs[index + 1] ?? null);
}

/** The thread to open after settling `thread`: the next row, else the one above. */
export function resolveSettleAdvanceTarget(
  refs: ReadonlyArray<ScopedThreadRef>,
  thread: ScopedThreadRef,
): ScopedThreadRef | null {
  const index = refs.findIndex((ref) => sameThreadRef(ref, thread));
  if (index === -1) return null;
  return refs[index + 1] ?? refs[index - 1] ?? null;
}

export function moveId(
  ids: ReadonlyArray<string>,
  movedId: string,
  targetId: string,
  position: "before" | "after",
): ReadonlyArray<string> {
  const without = ids.filter((id) => id !== movedId);
  const targetIndex = without.indexOf(targetId);
  if (targetIndex === -1) return ids;
  const insertAt = position === "before" ? targetIndex : targetIndex + 1;
  return [...without.slice(0, insertAt), movedId, ...without.slice(insertAt)];
}

export function projectMonogram(title: string): string {
  const clean = title.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  if (clean.length === 0) return "T3";
  const parts = clean.split(/\s+/);
  if (parts.length >= 2) return `${parts[0]![0] ?? ""}${parts[1]![0] ?? ""}`.toUpperCase();
  return clean.slice(0, 2).toUpperCase();
}

const ICON_COLOR_CLASS: Readonly<Record<string, string>> = PROJECT_ICON_BADGE_CLASSES;

const HASHED_COLORS = ["amber", "blue", "emerald", "purple", "rose", "cyan", "orange", "indigo"];

export function projectIconColorClass(project: Pick<SidebarProject, "title" | "icon">): string {
  const named = project.icon?.color ? ICON_COLOR_CLASS[project.icon.color] : undefined;
  if (named) return named;
  let hash = 0;
  for (let i = 0; i < project.title.length; i += 1) {
    hash = (hash * 31 + project.title.charCodeAt(i)) | 0;
  }
  return ICON_COLOR_CLASS[HASHED_COLORS[Math.abs(hash) % HASHED_COLORS.length]!]!;
}

export function projectIconText(project: Pick<SidebarProject, "title" | "icon">): string {
  if (project.icon?.kind === "emoji" || project.icon?.kind === "monogram") {
    return project.icon.value;
  }
  return projectMonogram(project.title);
}

/** apps/web's compactSidebarTimeLabel: "now", then "5m", "3h", "12d". */
export function shortAge(iso: string | null, nowMs: number, resolve: M = mSource): string {
  return iso === null ? "" : formatCompactRelativeTime(iso, resolve, nowMs);
}

export interface ProjectFolder {
  readonly project: SidebarProject;
  readonly threads: ReadonlyArray<SidebarThread>;
}

/** apps/web's FOLDER_PREVIEW_COUNT: an open folder lists this many before "Show more". */
export const FOLDER_PREVIEW_COUNT = 6;

/** A folder as the list draws it. */
export interface FolderPage extends ProjectFolder {
  readonly collapsed: boolean;
  /** The rows it lists: a preview, or all of them, and always the open thread. */
  readonly shown: ReadonlyArray<SidebarThread>;
  /** The rows it leaves out, which its count and status dot stand for. */
  readonly hidden: ReadonlyArray<SidebarThread>;
  /** Every row shows only because the user asked for them, so "Show less" can fold them. */
  readonly canShowLess: boolean;
}

/** apps/web's folder paging: a closed folder previews nothing, an open one six rows. */
export function folderPage(
  folder: ProjectFolder,
  input: {
    readonly collapsed: boolean;
    readonly showAll: boolean;
    readonly selected: ScopedThreadRef | null;
  },
): FolderPage {
  const previewCount = input.collapsed ? 0 : FOLDER_PREVIEW_COUNT;
  const showAll = !input.collapsed && input.showAll;
  const isSelected = (thread: SidebarThread) => sameThreadRef(thread.ref, input.selected);
  const tail = folder.threads.slice(previewCount);
  const hidden = tail.filter((thread) => !isSelected(thread));
  const listsAll = showAll || hidden.length === 0;
  return {
    ...folder,
    collapsed: input.collapsed,
    shown: listsAll
      ? folder.threads
      : [...folder.threads.slice(0, previewCount), ...tail.filter(isSelected)],
    hidden: listsAll ? [] : hidden,
    canShowLess: showAll && hidden.length > 0,
  };
}

/**
 * apps/web's `resolveSidebarFolderDot`: the most urgent state among a folder's hidden rows.
 * Working and waiting threads show before unread results.
 */
export function resolveFolderDot(
  threads: ReadonlyArray<SidebarThread>,
): "attention" | "failed" | "unread" | "working" | null {
  const statuses = new Set(threads.map(resolveThreadStatus));
  if (
    statuses.has("input") ||
    statuses.has("action") ||
    statuses.has("approval") ||
    statuses.has("request") ||
    statuses.has("limited")
  ) {
    return "attention";
  }
  if (statuses.has("failed")) return "failed";
  if (statuses.has("working") || statuses.has("preparing") || statuses.has("waiting")) {
    return "working";
  }
  // Rows show Done only for ready threads, so the dot follows the same rule.
  if (threads.some((thread) => resolveThreadStatus(thread) === "ready" && isUnreadThread(thread))) {
    return "unread";
  }
  return null;
}

// Lower is more urgent. A status left out leaves the heading its count.
const HEADING_STATUS_RANK: Partial<Record<SidebarThreadStatus, number>> = {
  input: 0,
  approval: 1,
  action: 2,
  request: 2,
  limited: 2,
  failed: 3,
  preparing: 5,
  working: 5,
  waiting: 6,
};
const UNREAD_DONE_RANK = 4;

/**
 * apps/web's SidebarThreadGroup `resolveHeadingStatus`: the member whose row status is most
 * urgent, which a collapsed group heading shows in place of its count; null when none has one.
 */
export function resolveGroupHeadingStatus(members: ReadonlyArray<SidebarThread>): {
  readonly thread: SidebarThread;
  readonly status: SidebarThreadStatus;
  readonly unread: boolean;
} | null {
  let best: {
    readonly thread: SidebarThread;
    readonly status: SidebarThreadStatus;
    readonly unread: boolean;
    readonly rank: number;
  } | null = null;
  for (const thread of members) {
    const status = resolveThreadStatus(thread);
    const unread = status === "ready" && isUnreadThread(thread);
    const rank =
      status === "ready" ? (unread ? UNREAD_DONE_RANK : undefined) : HEADING_STATUS_RANK[status];
    if (rank !== undefined && (best === null || rank < best.rank)) {
      best = { thread, status, unread, rank };
    }
  }
  return best;
}

/** Active threads grouped under their projects, pinned projects first, empty ones kept. */
/**
 * Project folders in apps/web's boring sidebar: one per project with active threads, in project
 * order; empty ones stay only for pinned projects or a scope the user picked.
 */
export function groupThreadsByProject(
  projects: ReadonlyArray<SidebarProject>,
  threads: ReadonlyArray<SidebarThread>,
  projectScope: ReadonlyArray<ScopedProjectRef>,
): ReadonlyArray<ProjectFolder> {
  const byProject = new Map<string, SidebarThread[]>();
  for (const thread of threads) {
    const key = projectKey(thread.groupProject);
    const list = byProject.get(key) ?? [];
    list.push(thread);
    byProject.set(key, list);
  }
  const scoped = projectScope.length > 0;
  return (
    projects
      .filter((project) => inProjectScope(projectScope, project.ref))
      .map((project) => ({ project, threads: byProject.get(projectKey(project.ref)) ?? [] }))
      .filter(
        ({ project, threads: own }) =>
          own.length > 0 || scoped || (project.pinned === true && project.archived !== true),
      )
      // An archived project keeps a folder for its active threads, below the rest.
      .toSorted((a, b) => Number(a.project.archived === true) - Number(b.project.archived === true))
  );
}

/**
 * apps/web's `sidebarProjectSortOrder`: by the newest message the user sent in a project's threads
 * (`updated_at`), or its newest thread (`created_at`); `manual` keeps the order projects arrive in.
 */
export function sortProjectsByActivity(
  projects: ReadonlyArray<SidebarProject>,
  threads: ReadonlyArray<SidebarThread>,
  sortOrder: SidebarProjectSortOrder,
): SidebarProject[] {
  if (projects.length < 2 || sortOrder === "manual") return [...projects];
  const latest = new Map<string, number>();
  for (const thread of threads) {
    const ms = getThreadSortTimestamp(withSortFields(thread), sortOrder);
    const key = projectKey(thread.groupProject);
    latest.set(key, Math.max(latest.get(key) ?? Number.NEGATIVE_INFINITY, ms));
  }
  return projects
    .map((project) => ({
      project,
      at: latest.get(projectKey(project.ref)) ?? Number.NEGATIVE_INFINITY,
    }))
    .toSorted(
      (a, b) =>
        (b.at === a.at ? 0 : b.at > a.at ? 1 : -1) ||
        a.project.title.localeCompare(b.project.title),
    )
    .map(({ project }) => project);
}

export function filterProjectsByQuery(
  projects: ReadonlyArray<SidebarProject>,
  query: string,
): SidebarProject[] {
  const q = query.trim();
  const visible = projects.filter((project) => project.archived !== true);
  if (q.length === 0) return visible;
  return visible.filter(
    (project) =>
      comboboxContains(project.title, q) ||
      comboboxContains(project.repoName ?? "", q) ||
      comboboxContains(project.workspaceRoot, q),
  );
}

export function inferProjectTitleFromPath(path: string): string {
  const trimmed = path.trim().replace(/[\\/]+$/, "");
  const segments = trimmed.split(/[\\/]/).filter((segment) => segment.length > 0);
  return segments.at(-1) ?? trimmed;
}
