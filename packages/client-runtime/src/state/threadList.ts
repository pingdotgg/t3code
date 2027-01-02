import { ProjectId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  foldSearchQuery,
  isMessageWordMatch,
  rankSearchItems,
  scoreThreadSearch,
  type ThreadSearchSubject,
} from "@t3tools/shared/paletteSearch";

import { scopeThreadRef, scopedThreadKey } from "../environment/scoped.ts";
import { threadKey as threadEntityKey } from "./entities.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import type { OlderSettledScope } from "./olderSettledThreads.ts";
import {
  isThreadWorking,
  sortInboxThreadsByReturn,
  sortWorkingThreadsBySend,
} from "./threadInbox.ts";
import {
  insertLead,
  threadSearchMatchKey,
  threadSearchSubject,
  type ThreadSearchShell,
  type EnvironmentThreadSearchMatch,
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

export type ThreadListSection = "pinned" | "active" | "working" | "snoozed" | "settled";

export type VisibleThreadListThread = Pick<
  EnvironmentThreadShell,
  "archivedAt" | "environmentId" | "id" | "lineage"
> & {
  readonly projectId: string;
  readonly pinnedAt?: EnvironmentThreadShell["pinnedAt"];
  readonly handoff?: EnvironmentThreadShell["handoff"];
  readonly movedFrom?: EnvironmentThreadShell["movedFrom"];
};

export interface FilterVisibleThreadListOptions {
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly scopedProjectKeys?: ReadonlySet<string> | null | undefined;
  readonly delegatedUnderParent?: ReadonlySet<string> | undefined;
}

const EMPTY_KEYS: ReadonlySet<string> = new Set();
const NO_MESSAGE_MATCHES: ThreadListMessageMatches = new Map();
const EMPTY_THREADS: ReadonlyArray<never> = [];

// Indefinite snoozes share one wake time, so ties list the latest snooze first.
// Threads with no known snooze time keep input order after the dated ones.
function sortSnoozedThreads<
  T extends {
    readonly snoozedUntil?: string | null | undefined;
    readonly snoozedAt?: string | null | undefined;
  },
>(threads: readonly T[]): T[] {
  if (threads.length < 2) return [...threads];
  return threads
    .map((thread) => ({
      thread,
      wake: Date.parse(thread.snoozedUntil ?? "") || 0,
      snoozed: Date.parse(thread.snoozedAt ?? "") || 0,
    }))
    .sort((left, right) => left.wake - right.wake || right.snoozed - left.snoozed)
    .map(({ thread }) => thread);
}

function sameElements<T>(left: readonly T[], right: readonly T[]) {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

/** Reuses the last sorted array while the input (and context) hold the same objects in order. */
function reuseLastSort<T>(sort: (threads: readonly T[], context: readonly T[]) => readonly T[]) {
  let last: { input: readonly T[]; context: readonly T[]; output: readonly T[] } | undefined;
  return (threads: readonly T[], context: readonly T[] = threads): readonly T[] => {
    if (
      last !== undefined &&
      sameElements(threads, last.input) &&
      sameElements(context, last.context)
    ) {
      return last.output;
    }
    const output = sort(threads, context);
    last = { input: threads, context, output };
    return output;
  };
}

/** Reuses the last sorted settled array when input elements are reference-identical. */
export function createMemoizedSettledThreadSorter<
  T extends SettledThreadTimestampInput & { readonly id: string },
>(): (settled: readonly T[]) => readonly T[] {
  return reuseLastSort<T>((settled) => sortSettledThreads(settled));
}

/**
 * Section order and the list layout sort the same pinned and active threads on each shell
 * update; sharing these lets the second sort reuse the first while nothing in it changed.
 */
export function createMemoizedSectionThreadSorters<T extends PartitionableThread>() {
  return {
    pinned: reuseLastSort<T>((threads) => sortPinnedThreadsByOrderKey(threads)),
    active: reuseLastSort<T>((threads, context) =>
      sortActiveThreadsByOrderKey(threads, undefined, context),
    ),
  };
}

export type ThreadListSectionSorters<T extends PartitionableThread> = ReturnType<
  typeof createMemoizedSectionThreadSorters<T>
>;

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
  const listed = threads.filter(
    (thread) =>
      thread.archivedAt === null &&
      !isShownUnderParent(
        { environmentId: thread.environmentId, threadId: thread.id },
        thread.lineage,
        delegatedUnderParent,
        thread.pinnedAt != null,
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
}): ThreadListSection {
  if (input.snoozed) return "snoozed";
  if (input.settled) return "settled";
  if (input.pinned) return "pinned";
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
  | "captain"
  | "hasActionableProposedPlan"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "id"
  | "interactionMode"
  | "latestRun"
  | "latestUserAuthoredMessageAt"
  | "latestUserMessageAt"
  | "lineage"
  | "movedFrom"
  | "pendingGuestMessageCount"
  | "pendingSubagentRequest"
  | "pendingUserInputAt"
  | "pinOrderKey"
  | "pinnedAt"
  | "projectId"
  | "remoteWorking"
  | "hasWorkingSideChat"
  | "runtime"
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
  /** Settled threads with queued offline outbox messages stay out of Settled. */
  readonly queuedThreadKeys?: ReadonlySet<string> | undefined;
  readonly workingShelfEnabled?: boolean | undefined;
  /** Boring mode: sort active threads by user's latest message instead of order key. */
  readonly sortActiveBySend?: boolean | undefined;
  readonly isWorking?: ((thread: T) => boolean) | undefined;
  readonly inboxReturnAt?: ((thread: T) => number | undefined) | undefined;
  readonly sortSettled?: ((threads: readonly T[]) => readonly T[]) | undefined;
  readonly sortSections?: ThreadListSectionSorters<T> | undefined;
  readonly overrideThread?:
    | ((
        thread: T,
        threadKey: string,
      ) => { readonly section: ThreadListSection; readonly thread: T } | null)
    | undefined;
  /** A row being edited in place: it stays in this section whatever its thread does. */
  readonly heldRow?:
    | { readonly key: string; readonly section: ThreadListSection }
    | null
    | undefined;
}

export interface ThreadListPartition<T> {
  readonly visibleThreads: readonly T[];
  readonly pinnedThreads: readonly T[];
  readonly activeThreads: readonly T[];
  readonly workingThreads: readonly T[];
  readonly snoozedThreads: readonly T[];
  readonly settledThreads: readonly T[];
  readonly searchableThreads: readonly T[];
  readonly nextSnoozeWakeAt: string | null;
}

/** A captain in a group brings the group along, so its members stay under their heading. */
const captainsFirst = <T extends PartitionableThread>(
  threads: readonly T[],
  showsGroups: boolean,
): readonly T[] => {
  const captains = threads.filter((thread) => thread.captain);
  if (captains.length === 0) return threads;
  const groupIds = new Set(showsGroups ? captains.flatMap(({ group }) => group?.id ?? []) : []);
  const leads = (thread: T) =>
    Boolean(thread.captain) || (thread.group != null && groupIds.has(thread.group.id));
  return [...threads.filter(leads), ...threads.filter((thread) => !leads(thread))];
};

export function partitionThreadList<T extends PartitionableThread>(
  input: PartitionThreadListInput<T>,
): ThreadListPartition<T> {
  const visibleThreads = filterVisibleThreadListThreads(input.threads, {
    environmentId: input.environmentId,
    scopedProjectKeys: input.scopedProjectKeys,
    delegatedUnderParent: input.delegatedUnderParent,
  });
  const workingShelfEnabled = input.workingShelfEnabled === true;
  const checkWorking = input.isWorking ?? isThreadWorking;
  const queuedThreadKeys = input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined;
  const pinned: T[] = [];
  const active: T[] = [];
  const working: T[] = [];
  const snoozed: T[] = [];
  const settled: T[] = [];

  for (const thread of visibleThreads) {
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    const overridden = input.overrideThread?.(thread, key) ?? null;
    const section = input.heldRow?.key === key ? input.heldRow.section : overridden?.section;
    if (section !== undefined) {
      pushToSection(
        section,
        overridden?.thread ?? thread,
        pinned,
        active,
        working,
        snoozed,
        settled,
      );
      continue;
    }
    const isSnoozed = effectiveSnoozed(thread, { now: input.now });
    const isSettled = thread.settledOverride === "settled" && queuedThreadKeys?.has(key) !== true;
    const isPinned = thread.pinnedAt != null;
    const ownSection = resolveThreadListSection({
      snoozed: isSnoozed,
      settled: isSettled,
      pinned: isPinned,
      // A group stays in place while its members work, so its threads never wait in Working.
      working:
        !isSnoozed &&
        !isSettled &&
        !isPinned &&
        workingShelfEnabled &&
        !thread.group &&
        // A captain is always at work, and its row is where the user finds everything it runs.
        !thread.captain &&
        checkWorking(thread),
    });
    pushToSection(ownSection, thread, pinned, active, working, snoozed, settled);
  }

  placePinnedGroups(pinned, active);
  const pinnedThreads = adjacentGroupMembers(
    input.sortSections?.pinned(pinned) ?? sortPinnedThreadsByOrderKey(pinned),
  );
  // Project folders show flat rows, so hidden groups must not change send order.
  const sortedActiveThreads = input.sortActiveBySend
    ? sortWorkingThreadsBySend(active)
    : adjacentGroupMembers(
        workingShelfEnabled
          ? sortInboxThreadsByReturn(active, input.inboxReturnAt, visibleThreads)
          : (input.sortSections?.active(active, visibleThreads) ??
              sortActiveThreadsByOrderKey(active, undefined, visibleThreads)),
        true,
      );
  const activeThreads = captainsFirst(sortedActiveThreads, !input.sortActiveBySend);
  const workingThreads = adjacentGroupMembers(sortWorkingThreadsBySend(working), true);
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
    snoozedThreads,
    settledThreads,
    searchableThreads: [
      ...pinnedThreads,
      ...activeThreads,
      ...workingThreads,
      ...snoozedThreads,
      ...settledThreads,
    ],
    nextSnoozeWakeAt,
  };
}

function pushToSection<T>(
  section: ThreadListSection,
  thread: T,
  pinned: T[],
  active: T[],
  working: T[],
  snoozed: T[],
  settled: T[],
): void {
  switch (section) {
    case "pinned":
      pinned.push(thread);
      break;
    case "active":
      active.push(thread);
      break;
    case "working":
      working.push(thread);
      break;
    case "snoozed":
      snoozed.push(thread);
      break;
    case "settled":
      settled.push(thread);
      break;
  }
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
  readonly snoozedThreads: readonly T[];
  readonly settledThreads: readonly T[];
  readonly workingShelfExpanded: boolean;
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
  readonly workingCount: number;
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

  return {
    listedSettledThreads,
    visibleSettledThreads,
    renderedSettledThreads,
    visibleSnoozedThreads,
    visibleWorkingThreads,
    workingCount: input.workingThreads.length,
    snoozedCount: input.snoozedThreads.length,
    settledCount,
    hiddenSettledCount: Math.max(0, settledCount - visibleSettledThreads.length),
  };
}

/** Message matches by `threadSearchMatchKey`, best first; `leads` marks `leadFor`. */
export type ThreadListMessageMatches = ReadonlyMap<string, { readonly leads?: boolean }>;

export interface ThreadListSearchOptions<T> {
  readonly projectTitleOf?: (thread: T) => string | null | undefined;
  readonly environmentLabelOf?: (thread: T) => string | null | undefined;
  readonly titleLimit?: number;
}

/**
 * Thread list search results: title, branch, project, environment, and pull
 * request matches ranked as the command palette ranks them, then threads listed
 * only because their messages match (`contentMatches`), in `messageMatches` order. The one
 * that leads goes above threads matched only by project or environment name, as in the palette.
 */
export function searchThreadList<
  T extends ThreadSearchShell & {
    readonly environmentId: EnvironmentId;
    readonly id: ThreadId;
  },
>(
  threads: readonly T[],
  query: string,
  messageMatches: ThreadListMessageMatches = NO_MESSAGE_MATCHES,
  // oxlint-disable-next-line effecttsgo/global-date -- Search recency uses wall-clock time outside an Effect runtime.
  now = Date.now(),
  searchOptions?: ThreadListSearchOptions<T>,
): { readonly results: ReadonlyArray<T>; readonly contentMatches: ReadonlyArray<T> } {
  const normalizedQuery = foldSearchQuery(query);
  if (normalizedQuery.length === 0) return { results: [], contentMatches: [] };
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
  );
  // Apply any title cap before excluding title matches from contentMatches so overflow message hits stay reachable.
  const titleMatches =
    searchOptions?.titleLimit === undefined
      ? rankedTitles
      : rankedTitles.slice(0, searchOptions.titleLimit);
  const listed = new Set(titleMatches.map(({ item }) => item));
  // In the order the server ranked their messages, as the palette lists them.
  const threadByKey = new Map(
    threads.map((thread) => [
      threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
      thread,
    ]),
  );
  let lead: T | undefined;
  const contentMatches = [...messageMatches].flatMap(([key, { leads }]) => {
    const thread = threadByKey.get(key);
    if (leads) lead = thread;
    return thread && !listed.has(thread) ? [thread] : [];
  });
  const rows = [...titleMatches.map(({ item }) => item), ...contentMatches];
  if (lead === undefined) return { results: rows, contentMatches };
  const byName = new Set(
    titleMatches.flatMap(({ item, match }) => (match.contextOnly ? [item] : [])),
  );
  const results = insertLead(rows, lead, (thread) => byName.has(thread));
  // A title one typo away lists the lead too. Moved up for its messages, it shows one.
  return results !== rows && listed.has(lead)
    ? { results, contentMatches: [lead, ...contentMatches] }
    : { results, contentMatches };
}

/**
 * Whether a message match may lead a thread list (`nextShownOrder`'s `canLead`): not one for the
 * open thread, nor for a thread the list already shows for its title, links, project or environment.
 */
export function canLeadThreadList(input: {
  readonly match: EnvironmentThreadSearchMatch | undefined;
  readonly subject: ThreadSearchSubject | undefined;
  readonly openThreadKey: string | null;
  readonly query: string;
  readonly now: number;
}): boolean {
  const { match, subject } = input;
  return (
    match !== undefined &&
    subject !== undefined &&
    isMessageWordMatch(match.quality) &&
    scopedThreadKey(scopeThreadRef(match.environmentId, match.threadId)) !== input.openThreadKey &&
    scoreThreadSearch(foldSearchQuery(input.query), subject, input.now, { picks: false }) === null
  );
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

export * from "./threadListLayout.ts";
