import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  sortInboxThreadsByReturn,
  sortWorkingThreadsBySend,
} from "@t3tools/client-runtime/state/thread-inbox";
import {
  getThreadListOrderedSection,
  partitionThreadList,
  THREAD_LIST_SETTLED_INITIAL_COUNT,
  THREAD_LIST_SETTLED_PAGE_COUNT,
  threadListInboxReturns,
} from "@t3tools/client-runtime/state/thread-list";
import {
  createThreadMovePlanner,
  threadDragAction,
} from "@t3tools/client-runtime/state/thread-order";
import {
  resolveThreadArrangementDrop,
  threadArrangementDropModel,
  type ThreadArrangementDrop,
  type ThreadArrangementRow,
} from "@t3tools/client-runtime/state/thread-drop";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { adjacentGroupMembers } from "@t3tools/client-runtime/state/thread-groups";
import { sortSettledThreads } from "@t3tools/client-runtime/state/thread-sort";
import { msg, part, plural } from "gt-i18n";
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useNavigation } from "nitro-ui-navigation";
import {
  AnimationCurve,
  GestureRecognizerState,
  PanGestureRecognizer,
  ScrollView,
  ScrollViewContent,
  Text,
  View,
  type ViewRef,
} from "nitro-ui-renderer";
import type { ScrollViewContent as ScrollViewContentRef } from "nitro-ui-renderer/hybrids";

import { useMessages } from "../../i18n/messages.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import {
  environmentServerConfigsAtom,
  threadListEnvironmentsAtom,
  useThreadListNow,
} from "../../state/threadList.ts";
import {
  showMoreOlderSettled,
  useOlderSettledShelf,
  useOlderSettledShelfGrowth,
} from "../../state/olderSettledShelf.ts";
import { pendingThreadOrderAtom, threadDropBusyAtom } from "../../state/threadOrder.ts";
import {
  steadyNavigationThreadShellsAtom,
  steadyShellsHoldingEnvironmentIdsAtom,
  useLiveThreadRows,
} from "../../state/threads.ts";
import { ContextMenu, type MenuEntry } from "../../ui/ContextMenu.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { impactHaptic } from "../../ui/uikit.ts";
import { threadDragGapOffset } from "./threadDragGap.ts";
import { joinThreadGroup, removeThreadFromGroup } from "./threadGroupActions.ts";
import { dropThread, moveThread } from "./threadListActions.ts";

const ROW_HEIGHT = 60;
const HEADER_HEIGHT = 44;

const keyOf = (thread: EnvironmentThreadShell) => `${thread.environmentId}:${thread.id}`;
type Section = "pinned" | "active" | "snoozed" | "settled";

type Row = (
  | ThreadArrangementRow<EnvironmentThreadShell>
  | { readonly kind: "more"; readonly key: string; readonly section: "settled" }
) & {
  readonly offset: number;
  readonly height: number;
};

type Drag = {
  readonly orderVersion: string;
  /** The dragged thread's or group heading's row key. */
  readonly key: string;
  readonly title: string;
  readonly sourceSection: Section;
  readonly startY: number;
  drop: ThreadArrangementDrop<EnvironmentThreadShell> | null;
};

const SECTION_LABELS = {
  pinned: msg({ context: "thread list section" })`Pinned`,
  active: msg({ context: "thread list section" })`Active`,
  snoozed: msg({ context: "thread list section" })`Snoozed`,
  settled: msg({ context: "thread list section" })`Settled`,
} as const;

function ArrangementRow(props: {
  readonly height: number;
  readonly offset: number;
  readonly lifted: boolean;
  readonly dragging: boolean;
  readonly indented: boolean;
  readonly children: ReactNode;
}) {
  const theme = useTheme();
  const viewRef = useRef<ViewRef | null>(null);
  const { offset, dragging } = props;

  useEffect(() => {
    const view = viewRef.current;
    if (view === null) return;
    if (dragging) {
      view.animate(0.16, AnimationCurve.EaseOut, () => {
        view.setTranslation(0, offset, 0);
      });
    } else {
      view.setTranslation(0, offset, 0);
    }
  }, [offset, dragging]);

  return (
    <View ref={viewRef} layout={{ height: props.height }} style={{ opacity: props.lifted ? 0 : 1 }}>
      <View
        layout={{
          flex: 1,
          flexDirection: "row",
          alignItems: "center",
          paddingLeft: props.indented ? 40 : 20,
          paddingRight: 12,
        }}
      >
        {props.children}
      </View>
      <View layout={{ height: 1 }} style={{ background: theme.borderSubtle }} />
    </View>
  );
}

function DragHandle(props: {
  readonly disabled: boolean;
  readonly containerRef: { readonly current: ViewRef | null };
  readonly onStart: () => void;
  readonly onMove: (translationY: number) => void;
  readonly onEnd: (cancelled: boolean) => void;
  readonly menuItems: ReadonlyArray<MenuEntry>;
  readonly onMenuSelect: (id: string) => void;
}) {
  const theme = useTheme();
  const latest = useRef(props);
  useLayoutEffect(() => {
    latest.current = props;
  });

  const gestureRecognizers = useMemo(() => {
    if (props.disabled) return [];
    const pan = new PanGestureRecognizer();
    pan.minimumNumberOfTouches = 1;
    pan.maximumNumberOfTouches = 1;
    pan.onPan = (recognizer, view) => {
      const parent = latest.current.containerRef.current ?? view;
      switch (recognizer.state) {
        case GestureRecognizerState.Began:
          latest.current.onStart();
          break;
        case GestureRecognizerState.Changed:
          latest.current.onMove(recognizer.translation(parent).y);
          break;
        case GestureRecognizerState.Ended:
          latest.current.onMove(recognizer.translation(parent).y);
          latest.current.onEnd(false);
          break;
        case GestureRecognizerState.Cancelled:
        case GestureRecognizerState.Failed:
          latest.current.onEnd(true);
          break;
      }
    };
    return [pan];
  }, [props.disabled]);

  const handle = (
    <View
      gestureRecognizers={gestureRecognizers}
      layout={{
        width: 48,
        height: 48,
        alignItems: "center",
        justifyContent: "center",
      }}
      style={{ opacity: props.disabled ? 0.3 : 1 }}
    >
      <Icon name="line.3.horizontal" size={20} color={theme.muted} />
    </View>
  );

  if (props.disabled || props.menuItems.length === 0) return handle;
  return (
    <ContextMenu items={props.menuItems} onSelect={props.onMenuSelect}>
      {handle}
    </ContextMenu>
  );
}

/**
 * apps/mobile's ThreadArrangementSheet: drag-and-drop thread arrangement across Pinned, Active,
 * Snoozed, and Settled sections.
 */
export function ThreadArrangementSheet() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeArea("top", "left", "right");
  const bottomInset = useBottomInset();
  const threads = useAtomValue(steadyNavigationThreadShellsAtom);
  // Moves plan from the server's rows, so the sheet lists them as they come.
  useLiveThreadRows();
  const holdingEnvironmentIds = useAtomValue(steadyShellsHoldingEnvironmentIdsAtom);
  const configs = useAtomValue(environmentServerConfigsAtom);
  const listEnvironments = useAtomValue(threadListEnvironmentsAtom);
  const pendingOrder = useAtomValue(pendingThreadOrderAtom);
  const dropBusy = useAtomValue(threadDropBusyAtom);
  const workingShelfEnabled = useAtomValue(preferencesAtom, (prefs) => prefs.workingShelfEnabled);
  const boringSidebarEnabled = useAtomValue(preferencesAtom, (prefs) => prefs.boringSidebarEnabled);
  const now = useThreadListNow(threads);
  const [expanded, setExpanded] = useState({ snoozed: false, settled: false });
  const [settledVisibleCount, setSettledVisibleCount] = useState(THREAD_LIST_SETTLED_INITIAL_COUNT);
  // Older settled threads load in pages, as in the thread list.
  const olderSettledScopes = useMemo(
    () => [...configs.keys()].map((environmentId) => ({ environmentId, projectIds: null })),
    [configs],
  );
  const olderSettledShelf = useOlderSettledShelf({
    scopes: olderSettledScopes,
    expanded: expanded.settled,
    visibleCount: settledVisibleCount,
  });

  const sections = useMemo(() => {
    const shared = {
      threads,
      now,
      pendingOrder,
    };
    const pinned = getThreadListOrderedSection({ ...shared, section: "pinned" });
    const active = getThreadListOrderedSection({ ...shared, section: "active" });
    // Unpinned members of a pinned group list under it, as in the thread list, with no place to arrange.
    const followers = partitionThreadList({ threads, now }).pinnedThreads.filter(
      (thread) => thread.pinnedAt == null,
    );
    const visible = new Set([...pinned, ...active, ...followers].map(keyOf));
    const parked = threads.filter(
      (thread) => thread.archivedAt === null && !visible.has(keyOf(thread)),
    );
    return {
      pinned: adjacentGroupMembers([...pinned, ...followers]),
      arrangeablePinned: pinned,
      active: boringSidebarEnabled
        ? sortWorkingThreadsBySend(active)
        : workingShelfEnabled
          ? sortInboxThreadsByReturn(active, threadListInboxReturns.returnedAt, threads)
          : active,
      snoozed: parked.filter((thread) => effectiveSnoozed(thread, { now })),
      settled: sortSettledThreads(parked.filter((thread) => !effectiveSnoozed(thread, { now }))),
    };
  }, [threads, now, pendingOrder, workingShelfEnabled, boringSidebarEnabled]);

  const { isListed: isListedSettled, unloadedCount: countUnloadedSettled } = olderSettledShelf;
  // The rows the order hold refreshes against: unpinned members of pinned groups hold no place.
  const heldRows = { pinned: sections.arrangeablePinned, active: sections.active };
  const listedSettled = useMemo(
    () => sections.settled.filter(isListedSettled),
    [sections.settled, isListedSettled],
  );
  const olderSettledFailed = useOlderSettledShelfGrowth(olderSettledShelf, listedSettled);
  const visibleSettled = listedSettled.slice(0, settledVisibleCount);
  const settledCount = sections.settled.length + countUnloadedSettled(threads);
  const activeAutoSorted = workingShelfEnabled || boringSidebarEnabled;

  const planners = useMemo(() => {
    const planner = (section: "pinned" | "active") => {
      const reorderable =
        section === "pinned"
          ? listEnvironments.pinReorderEnvironmentIds
          : activeAutoSorted
            ? new Set<EnvironmentId>()
            : listEnvironments.activeReorderEnvironmentIds;
      return createThreadMovePlanner({
        ordered: section === "pinned" ? sections.arrangeablePinned : sections.active,
        allThreads: threads,
        section,
        reorderableEnvironmentIds: new Set(
          [...reorderable].filter((id) => !holdingEnvironmentIds.has(id)),
        ),
      });
    };
    return { pinned: planner("pinned"), active: planner("active") };
  }, [sections, threads, listEnvironments, activeAutoSorted, holdingEnvironmentIds]);

  const model = useMemo(
    () =>
      threadArrangementDropModel({
        sections: {
          pinned: sections.pinned,
          active: sections.active,
          snoozed: sections.snoozed.length === 0 ? null : expanded.snoozed ? sections.snoozed : [],
          settled: expanded.settled ? visibleSettled : [],
        },
        activeGrouped: !boringSidebarEnabled,
        allThreads: threads,
      }),
    [sections, expanded, visibleSettled, boringSidebarEnabled, threads],
  );
  const reorderableKeys = useMemo(
    () =>
      new Set(
        threads
          .filter(
            (thread) =>
              listEnvironments.pinReorderEnvironmentIds.has(thread.environmentId) &&
              !holdingEnvironmentIds.has(thread.environmentId),
          )
          .map(keyOf),
      ),
    [threads, listEnvironments, holdingEnvironmentIds],
  );

  const rows = useMemo(() => {
    const result: Row[] = [];
    let offset = 0;
    const push = (row: Row extends infer R ? Omit<R, "offset" | "height"> : never) => {
      const height = row.kind === "header" ? HEADER_HEIGHT : ROW_HEIGHT;
      result.push({ ...row, offset, height } as Row);
      offset += height;
    };
    for (const row of model.rows) push(row);
    if (expanded.settled && settledCount > visibleSettled.length)
      push({ kind: "more", key: "settled-more", section: "settled" });
    return result;
  }, [model, expanded.settled, visibleSettled, settledCount]);

  const resolveDrop = (activeKey: string, overKey: string) =>
    resolveThreadArrangementDrop({
      model,
      activeKey,
      overKey,
      activeAutoSorted,
      activeGrouped: !boringSidebarEnabled,
      reorderableKeys,
      configLoaded: (thread) => configs.has(thread.environmentId),
      groupsEnabled: (thread) =>
        configs.get(thread.environmentId)?.settings.threadGroupsEnabled === true,
    });
  const commit = (drop: ThreadArrangementDrop<EnvironmentThreadShell>) => {
    if (drop.kind === "group") {
      if (drop.group) joinThreadGroup(drop.thread, drop.group);
      else removeThreadFromGroup(drop.thread);
      return Promise.resolve(true);
    }
    return drop.kind === "lifecycle"
      ? moveThread(drop.thread, { section: "active", targetId: null, placement: "before" })
      : dropThread(drop.planned, heldRows);
  };

  const containerRef = useRef<ViewRef | null>(null);
  const contentRef = useRef<ScrollViewContentRef | null>(null);
  const previewRef = useRef<ViewRef | null>(null);
  const drag = useRef<Drag | null>(null);
  const [preview, setPreview] = useState<Drag | null>(null);
  const latest = useRef({ rows, resolveDrop });
  const orderVersion = rows
    .map(
      (row) =>
        `${row.key}:${row.height}:${row.kind === "thread" ? `${row.thread.pinOrderKey}:${row.thread.activeOrderKey}:${row.thread.group?.id}` : ""}`,
    )
    .join("|");

  useLayoutEffect(() => {
    latest.current = { rows, resolveDrop };
    if (drag.current !== null && drag.current.orderVersion !== orderVersion) {
      drag.current = null;
    }
  });

  const stop = () => {
    drag.current = null;
    setPreview(null);
  };

  const currentGeometry = () => {
    const containerFrame = containerRef.current?.getFrameInWindow();
    const contentFrame = contentRef.current?.getFrameInWindow();
    const height = containerFrame?.height ?? 600;
    const scrollOffset =
      containerFrame !== undefined && contentFrame !== undefined
        ? Math.max(0, containerFrame.y - contentFrame.y)
        : 0;
    return { height, scrollOffset };
  };

  const update = (translationY: number) => {
    const current = drag.current;
    if (current === null) return;
    const { height, scrollOffset } = currentGeometry();
    const y = current.startY + translationY;
    const clampedY = Math.max(0, Math.min(height - ROW_HEIGHT, y - ROW_HEIGHT / 2));
    previewRef.current?.setTranslation(0, clampedY, 0);
    const contentY = Math.max(0, y + scrollOffset);
    const currentRows = latest.current.rows;
    const target =
      currentRows.find((row) => contentY < row.offset + row.height) ?? currentRows.at(-1);
    const drop =
      target && y >= 0 && y <= height ? latest.current.resolveDrop(current.key, target.key) : null;
    if (
      current.drop?.section !== drop?.section ||
      current.drop?.before !== drop?.before ||
      current.drop?.group?.id !== drop?.group?.id ||
      (current.drop === null) !== (drop === null)
    ) {
      current.drop = drop;
      setPreview({ ...current });
    }
  };

  const start = (row: Row) => {
    if ((row.kind !== "thread" && row.kind !== "group") || drag.current !== null) return;
    impactHaptic();
    const { scrollOffset } = currentGeometry();
    drag.current = {
      orderVersion,
      key: row.key,
      title: row.kind === "thread" ? row.thread.title : row.group.name,
      sourceSection: row.section,
      startY: row.offset + row.height / 2 - scrollOffset,
      drop: null,
    };
    setPreview({ ...drag.current });
    requestAnimationFrame(() => update(0));
  };

  const finish = (cancelled: boolean) => {
    const current = drag.current;
    if (cancelled || !current?.drop) {
      stop();
      return;
    }
    drag.current = null;
    void commit(current.drop).finally(stop);
  };

  const visiblePreview = preview?.orderVersion === orderVersion ? preview : null;
  const lastRow = rows.at(-1);
  const contentHeight = (lastRow ? lastRow.offset + lastRow.height : 0) + Math.max(bottomInset, 24);
  const sourceRow = visiblePreview ? rows.find((row) => row.key === visiblePreview.key) : undefined;
  // A group heading carries its members.
  const liftedKeys = new Set(
    sourceRow?.kind === "group"
      ? [sourceRow.key, ...sourceRow.members.map(keyOf)]
      : sourceRow
        ? [sourceRow.key]
        : [],
  );
  const liftedHeight = rows
    .filter((row) => liftedKeys.has(row.key))
    .reduce((sum, row) => sum + row.height, 0);
  const drop = visiblePreview?.drop;
  const insertionOffset = (() => {
    if (!drop) return sourceRow?.offset;
    if (drop.before !== null) return rows.find((row) => row.key === drop.before)?.offset;
    // The end of the section: the next section's header, or the end of the list.
    const header = rows.findIndex((row) => row.kind === "header" && row.section === drop.section);
    const next = rows.findIndex((row, index) => index > header && row.kind === "header");
    const end = rows.at(-1);
    return next === -1 ? (end ? end.offset + end.height : 0) : rows[next]!.offset;
  })();
  // A drop that only changes the thread's group names the group instead of a move.
  const leavesGroup =
    !!drop &&
    !drop.group &&
    sourceRow?.kind === "thread" &&
    !!sourceRow.thread.group &&
    drop.section === sourceRow.section;
  const dropAction =
    !drop || !visiblePreview
      ? null
      : leavesGroup
        ? m(msg("Remove from group"))
        : drop.kind === "group"
          ? null
          : threadDragAction(visiblePreview.sourceSection, drop.section, m);
  const dropGroup =
    drop && sourceRow?.kind === "thread" && drop.section !== "settled" ? drop.group : null;
  const headingStep = (row: Extract<Row, { kind: "group" }>, direction: "up" | "down") => {
    const index = model.items.findIndex((item) => item.kind === "group" && item.key === row.key);
    const over =
      direction === "up" ? model.items[index - 1] : model.items[index + 1 + row.members.length];
    // A group moves within its section, so a section header ends its steps.
    if (!over || over.kind === "marker") return null;
    const result = resolveDrop(row.key, over.key);
    return result?.kind === "plan" ? result : null;
  };
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{ text: m(msg("Arrange threads")) }}
        actions={{
          items: [{ id: "close", title: m(msg("Done")), systemImage: "xmark" }],
          onSelect: () => navigation.goBack(),
        }}
      />
      <Text
        fontSize={14}
        color={theme.muted}
        layout={{
          paddingLeft: insets.left + 20,
          paddingRight: insets.right + 20,
          paddingTop: insets.top + 12,
          paddingBottom: 10,
        }}
      >
        {m(msg("Drag to reorder, pin, or settle. Changes save when you drop."))}
      </Text>
      <View ref={containerRef} layout={{ flex: 1, overflow: "hidden" }}>
        <ScrollView contentInsetAdjustmentBehavior="never" layout={{ flex: 1 }}>
          <ScrollViewContent
            ref={contentRef}
            layout={{
              height: contentHeight,
              paddingLeft: insets.left,
              paddingRight: insets.right,
              paddingBottom: Math.max(bottomInset, 24),
            }}
          >
            {rows.map((item) => {
              const thread = item.kind === "thread" ? item.thread : undefined;
              const planner =
                item.section === "pinned" || item.section === "active"
                  ? planners[item.section]
                  : null;
              const configLoaded = thread ? configs.has(thread.environmentId) : false;
              const canMoveUp = thread ? planner?.(item.key, "up") != null : false;
              const canMoveDown = thread ? planner?.(item.key, "down") != null : false;
              const menuItems: MenuEntry[] = [];
              if (thread) {
                if (canMoveUp) {
                  menuItems.push({
                    id: "up",
                    title: m(msg("Move up")),
                    systemImage: "arrow.up",
                  });
                }
                if (canMoveDown) {
                  menuItems.push({
                    id: "down",
                    title: m(msg("Move down")),
                    systemImage: "arrow.down",
                  });
                }
                for (const section of ["pinned", "active", "settled"] as const) {
                  if (section === item.section) continue;
                  const label = threadDragAction(item.section, section, m);
                  if (!label) continue;
                  if (section === "settled" || (section === "active" && activeAutoSorted)) {
                    if (configLoaded) {
                      menuItems.push({
                        id: `section:${section}`,
                        title: label,
                        systemImage: section === "settled" ? "checkmark" : "arrow.uturn.backward",
                      });
                    }
                    continue;
                  }
                  if (
                    ((section === "pinned" || thread.pinnedAt != null) && !configLoaded) ||
                    (section === "active" && item.section === "settled" && !configLoaded) ||
                    (section === "active" && item.section === "snoozed" && !configLoaded)
                  ) {
                    continue;
                  }
                  if (
                    planners[section](item.key, {
                      section,
                      targetId: null,
                      placement: "before",
                    }) !== null
                  ) {
                    menuItems.push({
                      id: `section:${section}`,
                      title: label,
                      systemImage: section === "pinned" ? "pin" : "arrow.uturn.backward",
                    });
                  }
                }
                if (
                  (item.section === "pinned" || item.section === "active") &&
                  configs.get(thread.environmentId)?.settings.threadGroupsEnabled === true
                ) {
                  for (const candidate of rows) {
                    if (
                      candidate.kind !== "group" ||
                      candidate.section !== item.section ||
                      candidate.group.id === thread.group?.id
                    )
                      continue;
                    menuItems.push({
                      id: `group:${candidate.group.id}`,
                      title: m(
                        msg({
                          context: "accessibility action, moves a thread into a thread group",
                        })`Move to ${{ name: candidate.group.name }}`,
                      ),
                      systemImage: "rectangle.stack",
                    });
                  }
                  if (thread.group) {
                    menuItems.push({
                      id: "group:remove",
                      title: m(msg("Remove from group")),
                      systemImage: "minus",
                    });
                  }
                }
              }
              const headingUp = item.kind === "group" ? headingStep(item, "up") : null;
              const headingDown = item.kind === "group" ? headingStep(item, "down") : null;
              if (headingUp)
                menuItems.push({ id: "up", title: m(msg("Move up")), systemImage: "arrow.up" });
              if (headingDown)
                menuItems.push({
                  id: "down",
                  title: m(msg("Move down")),
                  systemImage: "arrow.down",
                });

              const gapOffset =
                sourceRow && insertionOffset !== undefined
                  ? threadDragGapOffset(
                      item.offset,
                      sourceRow.offset,
                      liftedHeight,
                      insertionOffset,
                    )
                  : 0;

              const rowThreads = item.kind === "group" ? item.members : thread ? [thread] : [];
              const handleDisabled =
                dropBusy ||
                // An Active that sorts itself has no order to move a group in.
                (item.kind === "group" && item.section === "active" && activeAutoSorted) ||
                pendingOrder !== null ||
                // An unpinned member of a pinned group holds no place to arrange.
                (item.kind === "thread" &&
                  item.section === "pinned" &&
                  item.thread.pinnedAt == null) ||
                rowThreads.some(
                  (rowThread) =>
                    holdingEnvironmentIds.has(rowThread.environmentId) ||
                    !listEnvironments.pinReorderEnvironmentIds.has(rowThread.environmentId),
                );

              return (
                <ArrangementRow
                  key={item.key}
                  height={item.height}
                  dragging={visiblePreview !== null}
                  lifted={liftedKeys.has(item.key)}
                  indented={item.kind === "thread" && item.grouped}
                  offset={gapOffset}
                >
                  {thread ? (
                    <>
                      <Text
                        fontSize={16}
                        color={theme.foreground}
                        numberOfLines={2}
                        layout={{ flex: 1, paddingRight: 8 }}
                      >
                        {thread.title}
                      </Text>
                      <DragHandle
                        disabled={handleDisabled}
                        containerRef={containerRef}
                        onStart={() => start(item)}
                        onMove={update}
                        onEnd={finish}
                        menuItems={menuItems}
                        onMenuSelect={(id) => {
                          if (id === "up") void moveThread(thread, "up");
                          else if (id === "down") void moveThread(thread, "down");
                          else if (id === "group:remove") removeThreadFromGroup(thread);
                          else if (id.startsWith("group:")) {
                            const group = [...model.headings.values()].find(
                              (heading) => `group:${heading.group.id}` === id,
                            )?.group;
                            if (group) joinThreadGroup(thread, group);
                          } else if (id.startsWith("section:")) {
                            const targetSection = id.slice("section:".length) as
                              | "pinned"
                              | "active"
                              | "settled";
                            void moveThread(thread, {
                              section: targetSection,
                              targetId: null,
                              placement: "before",
                            });
                          }
                        }}
                      />
                    </>
                  ) : item.kind === "group" ? (
                    <>
                      <Text
                        fontSize={14}
                        fontWeight="semibold"
                        color={theme.muted}
                        numberOfLines={1}
                        layout={{ flex: 1, paddingRight: 8 }}
                      >
                        {item.group.name}
                      </Text>
                      <DragHandle
                        disabled={handleDisabled}
                        containerRef={containerRef}
                        onStart={() => start(item)}
                        onMove={update}
                        onEnd={finish}
                        menuItems={menuItems}
                        onMenuSelect={(id) => {
                          const step = id === "up" ? headingUp : id === "down" ? headingDown : null;
                          if (step) void dropThread(step.planned, heldRows);
                        }}
                      />
                    </>
                  ) : item.kind === "more" ? (
                    <Pressable
                      onPress={() => {
                        if (olderSettledShelf.loading) return;
                        showMoreOlderSettled(olderSettledShelf, olderSettledFailed, () =>
                          setSettledVisibleCount((count) => count + THREAD_LIST_SETTLED_PAGE_COUNT),
                        );
                      }}
                      layout={{ flex: 1, height: item.height, justifyContent: "center" }}
                    >
                      <Text fontSize={14} color={theme.muted}>
                        {olderSettledShelf.loading
                          ? m(msg({ context: "older threads are loading" })`Loading`)
                          : olderSettledFailed
                            ? m(msg`Could not load older threads. Retry`)
                            : m(
                                msg`${plural(
                                  { count: settledCount - visibleSettled.length },
                                  {
                                    one: part`Show more (${{ count: settledCount - visibleSettled.length }} settled hidden)`,
                                    other: part`Show more (${{ count: settledCount - visibleSettled.length }} settled hidden)`,
                                  },
                                )}`,
                              )}
                      </Text>
                    </Pressable>
                  ) : (
                    <Pressable
                      onPress={() => {
                        const section = item.section;
                        if (section === "snoozed" || section === "settled") {
                          setExpanded((value) => ({ ...value, [section]: !value[section] }));
                        }
                      }}
                      layout={{
                        flex: 1,
                        height: item.height,
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 6,
                      }}
                    >
                      <Text fontSize={14} fontWeight="semibold" color={theme.muted}>
                        {m(
                          msg`${{ section: m(SECTION_LABELS[item.section]) }} (${{
                            count:
                              item.section === "settled"
                                ? settledCount
                                : sections[item.section].length,
                          }})`,
                        )}
                      </Text>
                      {item.section === "snoozed" || item.section === "settled" ? (
                        <Icon
                          name={expanded[item.section] ? "chevron.up" : "chevron.down"}
                          size={11}
                          color={theme.iconSubtle}
                        />
                      ) : null}
                    </Pressable>
                  )}
                </ArrangementRow>
              );
            })}
          </ScrollViewContent>
        </ScrollView>
        {visiblePreview ? (
          <View
            ref={previewRef}
            isUserInteractionEnabled={false}
            layout={{
              position: "absolute",
              top: 0,
              left: insets.left + (dropGroup ? 40 : 20),
              right: insets.right + 20,
              height: ROW_HEIGHT,
              justifyContent: "center",
              paddingLeft: 16,
              paddingRight: 16,
              borderWidth: 1,
            }}
            style={{
              background: theme.screen,
              borderColor: theme.border,
              cornerRadius: 12,
              boxShadow: [{ offsetX: 0, offsetY: 4, blurRadius: 16, color: theme.composerShadow }],
            }}
          >
            <Text
              fontSize={16}
              fontWeight="medium"
              color={theme.foreground}
              numberOfLines={dropAction || dropGroup ? 1 : 2}
            >
              {visiblePreview.title}
            </Text>
            {dropAction || dropGroup ? (
              <Text fontSize={12} color={theme.muted} numberOfLines={1} iosRenderer="label">
                {[dropAction, dropGroup && m(msg`In group ${{ name: dropGroup.name }}`)]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
            ) : null}
          </View>
        ) : null}
      </View>
    </View>
  );
}
