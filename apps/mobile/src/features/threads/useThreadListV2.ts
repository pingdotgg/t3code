import type { OlderSettledScope } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import { useLocale, useMessages } from "gt-react-native";
import { useMemo, useSyncExternalStore } from "react";

import { scopedProjectKey } from "../../lib/scopedEntities";
import { useOlderSettledShelf, useOlderSettledShelfGrowth } from "../../state/olderSettledShelf";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import {
  buildThreadListV2Items,
  buildThreadListV2ListItems,
  getThreadListV2OrderedSections,
  resolveThreadListV2SnoozePresetsByEnvironment,
  threadListInboxReturns,
  threadListV2LayoutTime,
} from "./threadListV2";
import { computeThreadMoveAvailability, type ThreadMoveAvailability } from "./threadOrder";

const EMPTY_MOVE_AVAILABILITY: ReadonlyMap<string, ThreadMoveAvailability> = new Map();
const EMPTY_MATCHED_THREAD_KEYS: ReadonlySet<string> = new Set();

/**
 * Screens' select handlers read the content-only key set; a fresh one per list rebuild gave
 * every row a new handler whenever any thread shell changed. Keyed by a string, the set keeps
 * its identity until its keys change.
 */
function useKeySet(newlineSeparatedKeys: string): ReadonlySet<string> {
  return useMemo(
    () => new Set(newlineSeparatedKeys.length === 0 ? [] : newlineSeparatedKeys.split("\n")),
    [newlineSeparatedKeys],
  );
}

export function useThreadListV2SnoozePresets(
  settings: ReadonlyMap<EnvironmentId, ReadonlyArray<SnoozePresetSetting> | undefined>,
  now: string,
) {
  const resolve = useMessages();
  const locale = useLocale();
  const minute = threadListMinute(now);
  const presetsByEnvironment = useMemo(
    () => resolveThreadListV2SnoozePresetsByEnvironment(settings, minute, resolve, locale),
    [settings, minute, resolve, locale],
  );
  return { locale, presetsByEnvironment };
}

function threadListMinute(now: string) {
  return `${now.slice(0, 16)}:00.000Z`;
}

type LayoutInput = Parameters<typeof buildThreadListV2Items>[0];

/**
 * The React Compiler drops unread dependencies, so pass the expired-grace version through
 * this call to keep inbox updates tied to its subscription.
 */
function observeInbox(
  threads: Parameters<typeof threadListInboxReturns.observe>[0],
  _expiredGraceVersion: number,
) {
  return threadListInboxReturns.observe(threads);
}

/**
 * Shelf callbacks prevent compiler caching across the whole derivation, so each stage keeps
 * its own memo boundary to preserve the list's identity during unrelated navigation renders.
 */
export function useThreadListV2(input: {
  readonly threads: LayoutInput["threads"];
  readonly pendingTasks: ReadonlyArray<PendingNewTask>;
  readonly environmentId: EnvironmentId | null;
  readonly projectRefs: LayoutInput["projectRefs"];
  readonly searchQuery: string;
  /** Threads that match the search by content, keyed like `threadSearchMatchKey`. */
  readonly searchMatches: ReadonlyMap<string, unknown>;
  readonly settlementEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly snoozeEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly pinReorderEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly activeReorderEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly queuedThreadKeys: ReadonlySet<string>;
  readonly settledLimit: number;
  readonly now: string;
  readonly pendingOrder: LayoutInput["pendingOrder"];
  readonly shelfPreferencesLoaded: boolean;
  readonly workingShelfEnabled: boolean;
  readonly workingShelfExpanded: boolean;
  readonly snoozedShelfExpanded: boolean;
  readonly settledShelfExpanded: boolean;
  readonly selectedThreadKey: string | null;
  readonly deferSecondaryWork?: boolean;
}) {
  // Rows hold resolved text, so two builds of an unchanged row compare equal; a language switch rebuilds them.
  const messages = useMessages();
  const { threads, workingShelfEnabled, deferSecondaryWork = false } = input;
  const unarchivedThreads = useMemo(
    () => threads.filter((thread) => thread.archivedAt === null),
    [threads],
  );
  const layoutTime = useMemo(
    () =>
      threadListV2LayoutTime({
        threads: unarchivedThreads,
        now: input.now,
        searchQuery: input.searchQuery,
      }),
    [unarchivedThreads, input.now, input.searchQuery],
  );
  // A thread can stop working when the threads change, or when its exit grace expires.
  const inboxVersion = useSyncExternalStore(
    threadListInboxReturns.subscribe,
    threadListInboxReturns.getSnapshot,
  );
  const inbox = useMemo(
    () => observeInbox(workingShelfEnabled ? threads : null, inboxVersion),
    [threads, workingShelfEnabled, inboxVersion],
  );
  // Compute move availability per section in one pass; skip completely when reordering is disabled or before first paint.
  const moveAvailability = useMemo(() => {
    if (deferSecondaryWork) return EMPTY_MOVE_AVAILABILITY;
    const includePinned = input.pinReorderEnvironmentIds.size > 0;
    const includeActive = !workingShelfEnabled && input.activeReorderEnvironmentIds.size > 0;
    if (!includePinned && !includeActive) return EMPTY_MOVE_AVAILABILITY;
    const sections = getThreadListV2OrderedSections({
      threads: unarchivedThreads,
      includePinned,
      includeActive,
      pendingOrder: input.pendingOrder,
      now: layoutTime,
      settlementEnvironmentIds: input.settlementEnvironmentIds,
      snoozeEnvironmentIds: input.snoozeEnvironmentIds,
      queuedThreadKeys: input.queuedThreadKeys,
    });
    const pinnedAvailability =
      includePinned && sections.pinned.length > 0
        ? computeThreadMoveAvailability({
            allThreads: unarchivedThreads,
            section: "pinned",
            pendingOrder: input.pendingOrder,
            reorderableEnvironmentIds: input.pinReorderEnvironmentIds,
            ordered: sections.pinned,
          })
        : null;
    const activeAvailability =
      includeActive && sections.active.length > 0
        ? computeThreadMoveAvailability({
            allThreads: unarchivedThreads,
            section: "active",
            pendingOrder: input.pendingOrder,
            reorderableEnvironmentIds: input.activeReorderEnvironmentIds,
            ordered: sections.active,
          })
        : null;
    if (pinnedAvailability === null && activeAvailability === null) return EMPTY_MOVE_AVAILABILITY;
    if (pinnedAvailability === null) return activeAvailability!;
    if (activeAvailability === null) return pinnedAvailability;
    return new Map([...pinnedAvailability, ...activeAvailability]);
  }, [
    unarchivedThreads,
    input.pendingOrder,
    input.pinReorderEnvironmentIds,
    input.activeReorderEnvironmentIds,
    layoutTime,
    input.settlementEnvironmentIds,
    input.snoozeEnvironmentIds,
    input.queuedThreadKeys,
    workingShelfEnabled,
    deferSecondaryWork,
  ]);
  // Older settled threads load in pages; the shelf lists them only as far as they are loaded.
  const scopes = useMemo(
    () =>
      olderSettledScopes({
        environmentId: input.environmentId,
        projectRefs: input.projectRefs,
        settlementEnvironmentIds: input.settlementEnvironmentIds,
      }),
    [input.environmentId, input.projectRefs, input.settlementEnvironmentIds],
  );
  const olderSettledShelf = useOlderSettledShelf({
    scopes,
    expanded: input.settledShelfExpanded,
    // A search lists only matches, so the shelf would page forever; loaded pages stay.
    visibleCount: input.searchQuery.trim().length === 0 ? input.settledLimit : 0,
  });
  const { environments: olderShelfEnvironments, isListed, unloadedCount } = olderSettledShelf;
  const {
    pendingOrder,
    environmentId,
    projectRefs,
    searchQuery,
    searchMatches,
    settlementEnvironmentIds,
    snoozeEnvironmentIds,
    queuedThreadKeys,
    settledLimit,
    workingShelfExpanded,
    snoozedShelfExpanded,
    settledShelfExpanded,
    selectedThreadKey,
  } = input;
  const { returnedAt: inboxReturnAt, isWorking: inboxIsWorking } = inbox;
  const layout = useMemo(() => {
    let hasOlderSettled = false;
    for (const entry of olderShelfEnvironments.values()) {
      if (entry.older !== null) {
        hasOlderSettled = true;
        break;
      }
    }
    let unloadedSettledCount = 0;
    if (hasOlderSettled && scopes.length > 0) {
      const scopeProjectsByEnvironment = new Map<EnvironmentId, ReadonlySet<ProjectId> | null>();
      for (const scope of scopes) {
        scopeProjectsByEnvironment.set(
          scope.environmentId,
          scope.projectIds === null ? null : new Set(scope.projectIds),
        );
      }
      const inScopeThreads = unarchivedThreads.filter((thread) => {
        if (!scopeProjectsByEnvironment.has(thread.environmentId)) return false;
        const projectIds = scopeProjectsByEnvironment.get(thread.environmentId);
        return projectIds === null || projectIds?.has(thread.projectId) === true;
      });
      unloadedSettledCount = unloadedCount(inScopeThreads);
    }
    const matchedThreadKeys =
      searchMatches.size === 0 ? EMPTY_MATCHED_THREAD_KEYS : new Set(searchMatches.keys());
    return buildThreadListV2Items({
      pendingOrder,
      threads: unarchivedThreads,
      environmentId,
      projectRefs,
      searchQuery,
      matchedThreadKeys,
      settlementEnvironmentIds,
      snoozeEnvironmentIds,
      queuedThreadKeys,
      settledLimit,
      now: layoutTime,
      workingShelfEnabled,
      workingShelfExpanded,
      inboxReturnAt,
      isWorking: inboxIsWorking,
      snoozedShelfExpanded,
      settledShelfExpanded,
      selectedThreadKey,
      isListedSettled: isListed,
      unloadedSettledCount,
    });
  }, [
    pendingOrder,
    unarchivedThreads,
    environmentId,
    projectRefs,
    searchQuery,
    searchMatches,
    settlementEnvironmentIds,
    snoozeEnvironmentIds,
    queuedThreadKeys,
    settledLimit,
    layoutTime,
    workingShelfEnabled,
    workingShelfExpanded,
    inboxReturnAt,
    inboxIsWorking,
    snoozedShelfExpanded,
    settledShelfExpanded,
    selectedThreadKey,
    olderShelfEnvironments,
    isListed,
    unloadedCount,
    scopes,
  ]);
  useOlderSettledShelfGrowth(olderSettledShelf, layout.listedSettledThreads);
  const contentOnlyThreadKeys = useKeySet([...layout.contentOnlyThreadKeys].sort().join("\n"));
  const pendingTasks = useMemo(() => {
    const scopedProjectKeys =
      input.projectRefs == null
        ? null
        : new Set(
            input.projectRefs.map((ref) => scopedProjectKey(ref.environmentId, ref.projectId)),
          );
    const searchQuery = input.searchQuery.trim().toLocaleLowerCase();
    return input.pendingTasks.filter(
      (pendingTask) =>
        (input.environmentId === null || pendingTask.environmentId === input.environmentId) &&
        (scopedProjectKeys === null ||
          scopedProjectKeys.has(
            scopedProjectKey(pendingTask.environmentId, pendingTask.projectId),
          )) &&
        (searchQuery.length === 0 || pendingTask.title.toLocaleLowerCase().includes(searchQuery)),
    );
  }, [input.projectRefs, input.searchQuery, input.pendingTasks, input.environmentId]);
  const items = useMemo(
    () =>
      buildThreadListV2ListItems({
        items: layout.items,
        pendingTasks,
        workingCount: layout.workingCount,
        workingShelfExpanded: input.workingShelfExpanded,
        workingShelfHeaderIndex: layout.workingShelfHeaderIndex,
        snoozedCount: layout.snoozedCount,
        snoozedShelfExpanded: input.snoozedShelfExpanded,
        snoozedShelfHeaderIndex: layout.snoozedShelfHeaderIndex,
        settledCount: layout.settledCount,
        settledShelfExpanded: input.settledShelfExpanded,
        settledShelfHeaderIndex: layout.settledShelfHeaderIndex,
        snoozeLabelNow: threadListMinute(input.now),
        snoozeEnvironmentIds: input.snoozeEnvironmentIds,
        queuedThreadKeys: input.queuedThreadKeys,
        moveAvailability,
        shelfPreferencesLoading: !input.shelfPreferencesLoaded,
        resolve: messages,
        ...(deferSecondaryWork ? { maxItems: 20 } : {}),
      }),
    [
      layout,
      pendingTasks,
      input.workingShelfExpanded,
      input.snoozedShelfExpanded,
      input.settledShelfExpanded,
      input.now,
      input.snoozeEnvironmentIds,
      input.queuedThreadKeys,
      moveAvailability,
      input.shelfPreferencesLoaded,
      deferSecondaryWork,
      messages,
    ],
  );
  return { layout, items, contentOnlyThreadKeys, olderSettledShelf };
}

/** The list's scope per environment: its projects there, or every project. */
function olderSettledScopes(input: {
  readonly environmentId: EnvironmentId | null;
  readonly projectRefs: LayoutInput["projectRefs"];
  readonly settlementEnvironmentIds: ReadonlySet<EnvironmentId>;
}): ReadonlyArray<OlderSettledScope> {
  const environmentIds =
    input.environmentId === null ? [...input.settlementEnvironmentIds] : [input.environmentId];
  return environmentIds.flatMap((environmentId): ReadonlyArray<OlderSettledScope> => {
    if (input.projectRefs == null) return [{ environmentId, projectIds: null }];
    const projectIds = input.projectRefs.flatMap((ref) =>
      ref.environmentId === environmentId ? [ref.projectId] : [],
    );
    return projectIds.length === 0 ? [] : [{ environmentId, projectIds }];
  });
}
