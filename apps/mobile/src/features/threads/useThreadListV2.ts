import {
  resolveBotChats,
  type EnvironmentBot,
  type EnvironmentBotFolder,
} from "@t3tools/client-runtime/state/bots";
import type { EnvironmentId } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { useMemo } from "react";

import { scopedProjectKey } from "../../lib/scopedEntities";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import {
  buildThreadListV2Items,
  buildThreadListV2ListItems,
  getThreadListV2OrderedSection,
  listThreadListV2Bots,
  threadListV2LayoutTime,
} from "./threadListV2";
import { computeThreadMoveAvailability } from "./threadOrder";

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

type LayoutInput = Parameters<typeof buildThreadListV2Items>[0];

/**
 * Each stage keeps its own memo boundary to preserve the list's identity during unrelated
 * navigation renders.
 */
export function useThreadListV2(input: {
  readonly threads: LayoutInput["threads"];
  readonly pendingTasks: ReadonlyArray<PendingNewTask>;
  readonly environmentId: EnvironmentId | null;
  readonly projectRefs: LayoutInput["projectRefs"];
  readonly searchQuery: string;
  /** Threads that match the search by content, keyed like `threadSearchMatchKey`. */
  readonly searchMatches: ReadonlyMap<string, unknown>;
  readonly bots: readonly EnvironmentBot[];
  readonly botFolders: readonly EnvironmentBotFolder[];
  /** Assignment headings over bot folders, by scoped project key. */
  readonly projectTitles: ReadonlyMap<string, string>;
  readonly pinReorderEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly queuedThreadKeys: ReadonlySet<string>;
  readonly now: string;
  readonly pendingOrder: LayoutInput["pendingOrder"];
}) {
  // Rows hold resolved text, so two builds of an unchanged row compare equal; a language switch rebuilds them.
  const messages = useMessages();
  const { threads } = input;
  const layoutTime = useMemo(
    () => threadListV2LayoutTime({ threads, now: input.now, searchQuery: input.searchQuery }),
    [threads, input.now, input.searchQuery],
  );
  // Only pinned threads reorder; per-row planning is quadratic, so plan the section once.
  const moveAvailability = useMemo(
    () =>
      computeThreadMoveAvailability({
        allThreads: threads,
        section: "pinned",
        pendingOrder: input.pendingOrder,
        reorderableEnvironmentIds: input.pinReorderEnvironmentIds,
        ordered: getThreadListV2OrderedSection({
          threads,
          section: "pinned",
          pendingOrder: input.pendingOrder,
        }),
      }),
    [threads, input.pendingOrder, input.pinReorderEnvironmentIds],
  );
  const layout = useMemo(
    () =>
      buildThreadListV2Items({
        pendingOrder: input.pendingOrder,
        threads,
        environmentId: input.environmentId,
        projectRefs: input.projectRefs,
        searchQuery: input.searchQuery,
        matchedThreadKeys: new Set(input.searchMatches.keys()),
        bots: input.bots,
        now: layoutTime,
      }),
    [
      input.pendingOrder,
      threads,
      input.environmentId,
      input.projectRefs,
      input.searchQuery,
      input.searchMatches,
      input.bots,
      layoutTime,
    ],
  );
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
  const bots = useMemo(
    () =>
      listThreadListV2Bots({
        bots: input.bots,
        folders: input.botFolders,
        environmentId: input.environmentId,
        projectRefs: input.projectRefs,
        projectTitles: input.projectTitles,
        searchQuery: input.searchQuery,
      }),
    [
      input.bots,
      input.botFolders,
      input.environmentId,
      input.projectRefs,
      input.projectTitles,
      input.searchQuery,
    ],
  );
  const botChats = useMemo(() => resolveBotChats(threads), [threads]);
  const items = useMemo(
    () =>
      buildThreadListV2ListItems({
        items: layout.items,
        groups: layout.groups,
        bots,
        botChats,
        pendingTasks,
        queuedThreadKeys: input.queuedThreadKeys,
        moveAvailability,
        now: input.now,
        resolve: messages,
      }),
    [
      layout,
      bots,
      botChats,
      pendingTasks,
      input.queuedThreadKeys,
      moveAvailability,
      input.now,
      messages,
    ],
  );
  return { layout, items, contentOnlyThreadKeys };
}
