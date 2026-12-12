import { ProjectId, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { foldSearchQuery, rankSearchItems, scoreThreadSearch } from "@t3tools/shared/paletteSearch";

import { scopeThreadRef, scopedThreadKey } from "../environment/scoped.ts";
import { threadKey as threadEntityKey } from "./entities.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import type { OlderSettledScope } from "./olderSettledThreads.ts";
import {
  isThreadWorking,
  isWorkingAutomation,
  sortInboxThreadsByReturn,
  sortWorkingThreadsBySend,
} from "./threadInbox.ts";
import {
  threadSearchMatchKey,
  threadSearchSubject,
  type ThreadSearchShell,
} from "./threadSearch.ts";
import { adjacentGroupMembers, placePinnedGroups } from "./threadGroups.ts";
import { effectiveSnoozed } from "./threadSettled.ts";
import { isShownUnderParent, movedThreadCopyKeys } from "./threadShell.ts";
import {
  sortActiveThreadsByOrderKey,
  sortPinnedThreadsByOrderKey,
  sortSettledThreads,
  type SettledThreadTimestampInput,
} from "./threadSort.ts";

export const THREAD_LIST_SETTLED_INITIAL_COUNT = 10;
export const THREAD_LIST_SETTLED_PAGE_COUNT = 25;

export type ThreadListSection =
  | "pinned"
  | "active"
  | "working"
  | "automations"
  | "snoozed"
  | "settled";

export interface EnvironmentLookup {
  readonly has: (environmentId: EnvironmentId) => boolean;
}

export type VisibleThreadListThread = Pick<
  EnvironmentThreadShell,
  "archivedAt" | "environmentId" | "id" | "lineage"
> & {
  readonly projectId: string;
  readonly handoff?: EnvironmentThreadShell["handoff"];
};

export interface FilterVisibleThreadListOptions {
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly scopedProjectKeys?: ReadonlySet<string> | null | undefined;
  readonly delegatedUnderParent?: ReadonlySet<string> | undefined;
  /** Each Home's current thread, which has its own row and stays out of the list. */
  readonly homeThreads?:
    | ReadonlyArray<{ readonly environmentId: string; readonly threadId: string }>
    | undefined;
}

const EMPTY_KEYS: ReadonlySet<string> = new Set();
const EMPTY_THREADS: ReadonlyArray<never> = [];

function firstValidTimestampMs(...candidates: ReadonlyArray<string | null | undefined>): number {
  for (const candidate of candidates) {
    if (candidate == null) continue;
    const parsed = Date.parse(candidate);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return 0;
}

function sortSnoozedThreads<T extends { readonly snoozedUntil?: string | null | undefined }>(
  threads: readonly T[],
): T[] {
  // Hermes lacks Array.prototype.toSorted.
  return [...threads].sort(
    (left, right) =>
      firstValidTimestampMs(left.snoozedUntil ?? null) -
      firstValidTimestampMs(right.snoozedUntil ?? null),
  );
}

/** Reuses the last sorted settled array when input elements are reference-identical. */
export function createMemoizedSettledThreadSorter<
  T extends SettledThreadTimestampInput & { readonly id: string },
>(): (settled: readonly T[]) => readonly T[] {
  let lastInput: readonly T[] = [];
  let lastOutput: readonly T[] = [];
  return (settled) => {
    if (settled.length === lastInput.length) {
      let same = true;
      for (let index = 0; index < settled.length; index += 1) {
        if (settled[index] !== lastInput[index]) {
          same = false;
          break;
        }
      }
      if (same) return lastOutput;
    }
    lastInput = settled;
    lastOutput = sortSettledThreads(settled);
    return lastOutput;
  };
}

/**
 * Visible threads for a thread list: unarchived, not shown under a listed parent
 * (subagents, side chats, or delegated tasks in `delegatedUnderParent`), within
 * the optional environment/project scope, and without departed handoff copies
 * whose continuation is also listed.
 */
export function filterVisibleThreadListThreads<T extends VisibleThreadListThread>(
  threads: readonly T[],
  options: FilterVisibleThreadListOptions = {},
): T[] {
  const delegatedUnderParent = options.delegatedUnderParent ?? EMPTY_KEYS;
  const environmentId = options.environmentId ?? null;
  const scopedProjectKeys = options.scopedProjectKeys ?? null;
  const homeThreads = options.homeThreads ?? EMPTY_THREADS;
  const listed = threads.filter(
    (thread) =>
      thread.archivedAt === null &&
      !isShownUnderParent(
        { environmentId: thread.environmentId, threadId: thread.id },
        thread.lineage,
        delegatedUnderParent,
      ) &&
      !homeThreads.some(
        (home) => thread.environmentId === home.environmentId && thread.id === home.threadId,
      ) &&
      (environmentId === null || thread.environmentId === environmentId) &&
      (scopedProjectKeys === null ||
        scopedProjectKeys.has(`${thread.environmentId}:${thread.projectId}`)),
  );
  // Only a continuation the list shows hides its source; otherwise both would vanish.
  const movedCopies = movedThreadCopyKeys(listed);
  if (movedCopies.size === 0) return listed;
  return listed.filter(
    (thread) =>
      !movedCopies.has(
        threadEntityKey({ environmentId: thread.environmentId, threadId: thread.id }),
      ),
  );
}

export function resolveThreadListSection(input: {
  readonly snoozed: boolean;
  readonly settled: boolean;
  readonly pinned: boolean;
  readonly working?: boolean | undefined;
  readonly automation?: boolean | undefined;
}): ThreadListSection {
  if (input.snoozed) return "snoozed";
  if (input.settled) return "settled";
  if (input.pinned) return "pinned";
  if (input.automation) return "automations";
  if (input.working) return "working";
  return "active";
}

export type PartitionableThread = Pick<
  EnvironmentThreadShell,
  | "archivedAt"
  | "createdAt"
  | "environmentId"
  | "handoff"
  | "group"
  | "hasActionableProposedPlan"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "id"
  | "interactionMode"
  | "latestRun"
  | "latestUserAuthoredMessageAt"
  | "latestUserMessageAt"
  | "lineage"
  | "pendingGuestMessageCount"
  | "pendingSubagentRequest"
  | "pendingUserInputAt"
  | "pinOrderKey"
  | "pinnedAt"
  | "projectId"
  | "remoteWorking"
  | "runtime"
  | "scheduledTaskId"
  | "settledAt"
  | "settledOverride"
  | "snoozedAt"
  | "snoozedUntil"
  | "unsettledAt"
  | "updatedAt"
  | "activeOrderKey"
> & {
  readonly source?: Pick<EnvironmentThreadShell["source"], "pendingRuntimeRequest">;
};

export interface PartitionThreadListInput<T extends PartitionableThread> {
  readonly threads: readonly T[];
  readonly now: string;
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly scopedProjectKeys?: ReadonlySet<string> | null | undefined;
  readonly delegatedUnderParent?: ReadonlySet<string> | undefined;
  readonly homeThreads?: FilterVisibleThreadListOptions["homeThreads"];
  readonly snoozeEnvironmentIds?: EnvironmentLookup | undefined;
  readonly settlementEnvironmentIds?: EnvironmentLookup | undefined;
  /** Settled threads with queued offline outbox messages stay out of Settled. */
  readonly queuedThreadKeys?: ReadonlySet<string> | undefined;
  readonly workingShelfEnabled?: boolean | undefined;
  /** Boring mode: sort active threads by user's latest message instead of order key. */
  readonly sortActiveBySend?: boolean | undefined;
  readonly isWorking?: ((thread: T) => boolean) | undefined;
  readonly inboxReturnAt?: ((thread: T) => number | undefined) | undefined;
  readonly sortSettled?: ((threads: readonly T[]) => readonly T[]) | undefined;
  readonly overrideThread?:
    | ((
        thread: T,
        threadKey: string,
      ) => { readonly section: ThreadListSection; readonly thread: T } | null)
    | undefined;
}

export interface ThreadListPartition<T> {
  readonly visibleThreads: readonly T[];
  readonly pinnedThreads: readonly T[];
  readonly activeThreads: readonly T[];
  readonly workingThreads: readonly T[];
  /** Automations while they work; done or waiting on the user, they join the list. */
  readonly automationThreads: readonly T[];
  readonly snoozedThreads: readonly T[];
  readonly settledThreads: readonly T[];
  readonly searchableThreads: readonly T[];
  readonly nextSnoozeWakeAt: string | null;
}

export function partitionThreadList<T extends PartitionableThread>(
  input: PartitionThreadListInput<T>,
): ThreadListPartition<T> {
  const visibleThreads = filterVisibleThreadListThreads(input.threads, {
    environmentId: input.environmentId,
    scopedProjectKeys: input.scopedProjectKeys,
    delegatedUnderParent: input.delegatedUnderParent,
    homeThreads: input.homeThreads,
  });
  const workingShelfEnabled = input.workingShelfEnabled === true;
  const checkWorking = input.isWorking ?? isThreadWorking;
  const queuedThreadKeys = input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined;
  const pinned: T[] = [];
  const active: T[] = [];
  const working: T[] = [];
  const automations: T[] = [];
  const snoozed: T[] = [];
  const settled: T[] = [];
  const sections = { pinned, active, working, automations, snoozed, settled };

  for (const thread of visibleThreads) {
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    const overridden = input.overrideThread?.(thread, key) ?? null;
    if (overridden !== null) {
      sections[overridden.section].push(overridden.thread);
      continue;
    }
    const supportsSnooze = input.snoozeEnvironmentIds?.has(thread.environmentId) ?? true;
    const supportsSettlement = input.settlementEnvironmentIds?.has(thread.environmentId) ?? true;
    const isSnoozed = supportsSnooze && effectiveSnoozed(thread, { now: input.now });
    const isSettled =
      supportsSettlement &&
      thread.settledOverride === "settled" &&
      queuedThreadKeys?.has(key) !== true;
    const isPinned = thread.pinnedAt != null;
    const listed = !isSnoozed && !isSettled && !isPinned;
    const section = resolveThreadListSection({
      snoozed: isSnoozed,
      settled: isSettled,
      pinned: isPinned,
      automation: listed && !thread.group && isWorkingAutomation(thread, checkWorking),
      // A group stays in place while its members work, so its threads never wait in Working.
      working: listed && workingShelfEnabled && !thread.group && checkWorking(thread),
    });
    sections[section].push(thread);
  }

  placePinnedGroups(pinned, active);
  const pinnedThreads = adjacentGroupMembers(sortPinnedThreadsByOrderKey(pinned));
  const activeThreads = adjacentGroupMembers(
    input.sortActiveBySend
      ? sortWorkingThreadsBySend(active)
      : workingShelfEnabled
        ? sortInboxThreadsByReturn(active, input.inboxReturnAt, visibleThreads)
        : sortActiveThreadsByOrderKey(active, undefined, visibleThreads),
    true,
  );
  const workingThreads = adjacentGroupMembers(sortWorkingThreadsBySend(working), true);
  const automationThreads = adjacentGroupMembers(sortWorkingThreadsBySend(automations), true);
  const snoozedByWake = sortSnoozedThreads(snoozed);
  const snoozedThreads = adjacentGroupMembers(snoozedByWake, true);
  // Settled stays in settled order: the shelf pages by thread, then gathers each page's groups.
  const settledThreads = (input.sortSettled ?? sortSettledThreads)(settled);
  // Read before grouping: listing groups first can put a later wake on the first row.
  const nextSnoozeWakeAt =
    snoozedByWake.find((thread) => thread.snoozedUntil != null)?.snoozedUntil ?? null;

  return {
    visibleThreads,
    pinnedThreads,
    activeThreads,
    workingThreads,
    automationThreads,
    snoozedThreads,
    settledThreads,
    searchableThreads: [
      ...pinnedThreads,
      ...activeThreads,
      ...workingThreads,
      ...automationThreads,
      ...snoozedThreads,
      ...settledThreads,
    ],
    nextSnoozeWakeAt,
  };
}

function routeThreadOnly<T extends Pick<EnvironmentThreadShell, "environmentId" | "id">>(
  threads: readonly T[],
  routeThreadKey: string | null,
): readonly T[] {
  if (routeThreadKey === null) return EMPTY_THREADS;
  const routeThread = threads.find(
    (thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) === routeThreadKey,
  );
  return routeThread === undefined ? EMPTY_THREADS : [routeThread];
}

export interface DeriveThreadListShelvesInput<
  T extends Pick<EnvironmentThreadShell, "environmentId" | "id">,
> {
  readonly workingThreads: readonly T[];
  readonly automationThreads?: readonly T[] | undefined;
  readonly snoozedThreads: readonly T[];
  readonly settledThreads: readonly T[];
  readonly workingShelfExpanded: boolean;
  readonly automationsShelfExpanded?: boolean | undefined;
  readonly snoozedShelfExpanded: boolean;
  readonly settledShelfExpanded: boolean;
  readonly workingRouteThreadKey: string | null;
  readonly parkedRouteThreadKey: string | null;
  readonly settledLimit: number;
  readonly isListedSettled?: ((thread: T) => boolean) | undefined;
  readonly unloadedSettledCount?: number | undefined;
}

export interface DerivedThreadListShelves<T> {
  readonly listedSettledThreads: readonly T[];
  readonly visibleSettledThreads: readonly T[];
  readonly renderedSettledThreads: readonly T[];
  readonly visibleSnoozedThreads: readonly T[];
  readonly visibleWorkingThreads: readonly T[];
  readonly visibleAutomationThreads: readonly T[];
  readonly workingCount: number;
  readonly automationsCount: number;
  readonly snoozedCount: number;
  readonly settledCount: number;
  readonly hiddenSettledCount: number;
}

export function deriveThreadListShelves<
  T extends Pick<EnvironmentThreadShell, "environmentId" | "id" | "group">,
>(input: DeriveThreadListShelvesInput<T>): DerivedThreadListShelves<T> {
  const listedSettledThreads =
    input.isListedSettled === undefined
      ? input.settledThreads
      : input.settledThreads.filter(input.isListedSettled);
  const settledCount = input.settledThreads.length + (input.unloadedSettledCount ?? 0);
  // The limit counts threads in settled order, so a large group fills a page and loads no further.
  // Older members sort below the rows already shown, so they never push one off the page.
  const limited =
    listedSettledThreads.length > input.settledLimit
      ? listedSettledThreads.slice(0, input.settledLimit)
      : listedSettledThreads;
  const routeSettled =
    input.parkedRouteThreadKey === null ||
    limited.some(
      (thread) =>
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) ===
        input.parkedRouteThreadKey,
    )
      ? undefined
      : input.settledThreads.find(
          (thread) =>
            scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) ===
            input.parkedRouteThreadKey,
        );
  const pagedSettled = routeSettled === undefined ? limited : [...limited, routeSettled];
  // A group's shown members list together under one heading, at its newest member's place.
  const visibleSettledThreads = adjacentGroupMembers(
    pagedSettled.length === input.settledThreads.length ? input.settledThreads : pagedSettled,
  );
  const renderedSettledThreads = input.settledShelfExpanded
    ? visibleSettledThreads
    : routeThreadOnly(visibleSettledThreads, input.parkedRouteThreadKey);
  const visibleSnoozedThreads = input.snoozedShelfExpanded
    ? input.snoozedThreads
    : routeThreadOnly(input.snoozedThreads, input.parkedRouteThreadKey);
  const visibleWorkingThreads = input.workingShelfExpanded
    ? input.workingThreads
    : routeThreadOnly(input.workingThreads, input.workingRouteThreadKey);
  const automationThreads = input.automationThreads ?? EMPTY_THREADS;
  const visibleAutomationThreads = input.automationsShelfExpanded
    ? automationThreads
    : routeThreadOnly(automationThreads, input.workingRouteThreadKey);

  return {
    listedSettledThreads,
    visibleSettledThreads,
    renderedSettledThreads,
    visibleSnoozedThreads,
    visibleWorkingThreads,
    visibleAutomationThreads,
    workingCount: input.workingThreads.length,
    automationsCount: automationThreads.length,
    snoozedCount: input.snoozedThreads.length,
    settledCount,
    hiddenSettledCount: Math.max(0, settledCount - visibleSettledThreads.length),
  };
}

export interface ThreadListSearchOptions<T> {
  readonly projectTitleOf?: (thread: T) => string | null | undefined;
  readonly environmentLabelOf?: (thread: T) => string | null | undefined;
  readonly titleLimit?: number;
}

/**
 * Thread list search results: title, branch, project, environment, and pull
 * request matches ranked as the command palette ranks them, then threads listed
 * only because their messages match, in `contentMatchKeys` order.
 */
export function searchThreadList<
  T extends ThreadSearchShell & {
    readonly environmentId: EnvironmentId;
    readonly id: ThreadId;
  },
>(
  threads: readonly T[],
  query: string,
  contentMatchKeys: ReadonlySet<string> = EMPTY_KEYS,
  // oxlint-disable-next-line effecttsgo/global-date -- Search recency uses wall-clock time outside an Effect runtime.
  now = Date.now(),
  searchOptions?: ThreadListSearchOptions<T>,
): { readonly titleMatches: T[]; readonly contentMatches: T[] } {
  const normalizedQuery = foldSearchQuery(query);
  if (normalizedQuery.length === 0) return { titleMatches: [], contentMatches: [] };
  const rankedTitles = rankSearchItems(threads, (thread, options) =>
    scoreThreadSearch(
      normalizedQuery,
      threadSearchSubject(
        thread,
        searchOptions?.projectTitleOf?.(thread) ?? null,
        searchOptions?.environmentLabelOf?.(thread),
      ),
      now,
      {
        ...options,
        picks: false,
      },
    ),
  ).map(({ item }) => item);
  // Apply any title cap before excluding title matches from contentMatches so overflow message hits stay reachable.
  const titleMatches =
    searchOptions?.titleLimit === undefined
      ? rankedTitles
      : rankedTitles.slice(0, searchOptions.titleLimit);
  const listed = new Set(titleMatches);
  // In the order the server ranked their messages, as the palette lists them.
  const threadByKey = new Map(
    threads.map((thread) => [
      threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
      thread,
    ]),
  );
  const contentMatches = [...contentMatchKeys].flatMap((key) => {
    const thread = threadByKey.get(key);
    return thread && !listed.has(thread) ? [thread] : [];
  });
  return { titleMatches, contentMatches };
}

/** The thread list's older-settled scope per environment: its scoped projects, or every project. */
export function resolveOlderSettledScopes(input: {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly scopedProjectKeys?: ReadonlySet<string> | null | undefined;
  readonly projectRefs?:
    | ReadonlyArray<{
        readonly environmentId: EnvironmentId;
        readonly projectId: ProjectId;
      }>
    | null
    | undefined;
}): ReadonlyArray<OlderSettledScope> {
  const { environmentIds, scopedProjectKeys = null, projectRefs = null } = input;
  if (scopedProjectKeys === null && projectRefs === null) {
    return environmentIds.map((environmentId) => ({ environmentId, projectIds: null }));
  }
  return environmentIds.flatMap((environmentId): ReadonlyArray<OlderSettledScope> => {
    const projectIds =
      projectRefs !== null
        ? projectRefs.flatMap((ref) => (ref.environmentId === environmentId ? [ref.projectId] : []))
        : (() => {
            const prefix = `${environmentId}:`;
            return [...scopedProjectKeys!].flatMap((key) =>
              key.startsWith(prefix) ? [ProjectId.make(key.slice(prefix.length))] : [],
            );
          })();
    return projectIds.length === 0 ? [] : [{ environmentId, projectIds }];
  });
}

export * from "./threadListV2.ts";
