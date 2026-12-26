import { LegendList, type LegendListRef } from "@legendapp/list/react-native";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { appAtomRegistry } from "../../state/atom-registry";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { adjacentGroupMembers } from "@t3tools/client-runtime/state/thread-groups";
import {
  getThreadListOrderedSection,
  partitionThreadList,
  THREAD_LIST_SETTLED_INITIAL_COUNT,
  THREAD_LIST_SETTLED_PAGE_COUNT,
  threadListInboxReturns,
} from "@t3tools/client-runtime/state/thread-list";
import {
  sortInboxThreadsByReturn,
  sortWorkingThreadsBySend,
} from "@t3tools/client-runtime/state/thread-inbox";
import { msg, T, useGT, useMessages, plural, part } from "gt-react-native";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Animated, Modal, Pressable, useWindowDimensions, View } from "react-native";
import { Gesture, GestureDetector, GestureHandlerRootView } from "react-native-gesture-handler";
import Reanimated, { ReduceMotion, useAnimatedStyle, withTiming } from "react-native-reanimated";
import { threadDragGapOffset } from "./threadDragGap";
import {
  resolveThreadArrangementDrop,
  threadArrangementDropModel,
  type ThreadArrangementDrop,
  type ThreadArrangementRow,
} from "@t3tools/client-runtime/state/thread-drop";
import { joinThreadGroup, removeThreadFromGroup } from "./threadGroupActions";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { deriveThreadArrangementSizing } from "../../lib/layout";
import { environmentServerConfigsAtom } from "../../state/server";
import { threadListEnvironmentsAtom } from "../../state/presentation";
import {
  steadyNavigationThreadShellsAtom,
  steadyShellsHoldingAtom,
  useLiveThreadRows,
} from "../../state/threads";
import { sortSettledThreads } from "@t3tools/client-runtime/state/thread-sort";
import {
  showMoreOlderSettled,
  useOlderSettledShelf,
  useOlderSettledShelfGrowth,
} from "../../state/olderSettledShelf";
import {
  pendingThreadOrderAtom,
  threadDropBusyAtom,
  threadArrangementOpenAtom,
} from "../../state/thread-order";
import { queuedThreadKeysAtom } from "../../state/use-thread-outbox";
import { useThreadListActions } from "../home/useThreadListActions";
import { createThreadMovePlanner, threadDragAction } from "./threadOrder";
import { useThreadListNow } from "./use-thread-list-now";
import { useThreadListShelfPreferences } from "./use-thread-list-shelf-preferences";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

const keyOf = (thread: EnvironmentThreadShell) => scopedThreadKey(thread.environmentId, thread.id);
type Section = "pinned" | "active" | "snoozed" | "settled";
type Row = (
  | ThreadArrangementRow<EnvironmentThreadShell>
  | { kind: "more"; key: string; section: "settled" }
) & {
  offset: number;
  height: number;
};
type Drag = {
  orderVersion: string;
  /** The dragged thread's or group heading's row key. */
  key: string;
  title: string;
  sourceSection: Section;
  startY: number;
  translation: number;
  drop: ThreadArrangementDrop<EnvironmentThreadShell> | null;
};

const SECTION_LABELS = {
  pinned: msg({ context: "thread list section" })`Pinned`,
  active: msg({ context: "thread list section" })`Active`,
  snoozed: msg({ context: "thread list section" })`Snoozed`,
  settled: msg({ context: "thread list section" })`Settled`,
} as const;

function ArrangementRow(props: {
  height: number;
  offset: number;
  lifted: boolean;
  dragging: boolean;
  indented: boolean;
  children: ReactNode;
}) {
  const { dragging, offset, lifted } = props;
  const style = useAnimatedStyle(() => ({
    transform: [
      {
        translateY: dragging
          ? withTiming(offset, { duration: 160, reduceMotion: ReduceMotion.System })
          : offset,
      },
    ],
    opacity: lifted ? 0 : 1,
  }));
  return (
    <Reanimated.View
      style={[{ height: props.height, paddingLeft: props.indented ? 40 : 20 }, style]}
      className="flex-row items-center border-b border-border-subtle pr-5"
    >
      {props.children}
    </Reanimated.View>
  );
}

function DragHandle(props: {
  title: string;
  disabled: boolean;
  onStart: () => void;
  onMove: (translation: number) => void;
  onEnd: (cancelled: boolean) => void;
  onStep: (direction: "up" | "down") => void;
  sectionActions: readonly { name: string; label: string }[];
  onSectionMove: (action: string) => void;
  canMoveUp: boolean;
  canMoveDown: boolean;
}) {
  const gt = useGT();
  const latest = useRef(props);
  /* oxlint-disable react/refs -- The pan gesture captures its callbacks once per `disabled` change; they read the latest handlers when native gesture events fire. */
  latest.current = props;
  const gesture = useMemo(
    () =>
      // oxlint-disable-next-line react/capitalized-calls -- Gesture.Pan is a gesture factory, not a React component.
      Gesture.Pan()
        .enabled(!props.disabled)
        .minDistance(0)
        .shouldCancelWhenOutside(false)
        .runOnJS(true)
        .onStart(() => latest.current.onStart())
        .onUpdate((event) => latest.current.onMove(event.translationY))
        .onEnd((event) => latest.current.onMove(event.translationY))
        .onFinalize((_, success) => latest.current.onEnd(!success)),
    [props.disabled, latest],
  );
  /* oxlint-enable react/refs */
  return (
    <GestureDetector gesture={gesture}>
      <View
        collapsable={false}
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel={gt`Reorder ${{ title: props.title }}`}
        accessibilityHint={gt`Move up and Move down reorder within this section. Other actions move between sections.`}
        accessibilityState={{ disabled: props.disabled }}
        accessibilityActions={[
          ...props.sectionActions,
          ...(props.canMoveUp ? [{ name: "decrement", label: gt`Move up` }] : []),
          ...(props.canMoveDown ? [{ name: "increment", label: gt`Move down` }] : []),
        ]}
        onAccessibilityAction={({ nativeEvent }) => {
          if (props.disabled) return;
          const sectionAction = props.sectionActions.find(
            (action) => action.name === nativeEvent.actionName,
          );
          if (sectionAction) props.onSectionMove(sectionAction.name);
          if (nativeEvent.actionName === "decrement" && props.canMoveUp) props.onStep("up");
          if (nativeEvent.actionName === "increment" && props.canMoveDown) props.onStep("down");
        }}
        style={{
          width: 48,
          height: 48,
          alignItems: "center",
          justifyContent: "center",
          opacity: props.disabled ? 0.3 : 1,
        }}
      >
        <SymbolView
          name="line.3.horizontal"
          size={22}
          tintColorClassName="accent-foreground-muted"
        />
      </View>
    </GestureDetector>
  );
}

function ThreadArrangementSheet(props: { onClose: () => void }) {
  const gt = useGT();
  const m = useMessages();
  const { appearance } = useAppearancePreferences();
  const { fontScale } = useWindowDimensions();
  const { rowHeight, headerHeight } = deriveThreadArrangementSizing({
    baseFontSize: appearance.baseFontSize,
    fontScale,
  });
  const threads = useAtomValue(steadyNavigationThreadShellsAtom);
  const configs = useAtomValue(environmentServerConfigsAtom);
  const listEnvironments = useAtomValue(threadListEnvironmentsAtom);
  const queuedThreadKeys = useAtomValue(queuedThreadKeysAtom);
  const pendingOrder = useAtomValue(pendingThreadOrderAtom);
  const dropBusy = useAtomValue(threadDropBusyAtom);
  // Moves plan from the server's rows, so the sheet lists them as they come.
  useLiveThreadRows();
  const holdingRows = useAtomValue(steadyShellsHoldingAtom);
  const { moveThread, dropThread } = useThreadListActions();
  const { workingShelfEnabled, boringSidebarEnabled } = useThreadListShelfPreferences();
  const now = useThreadListNow(threads);
  const [expanded, setExpanded] = useState({ snoozed: false, settled: false });
  const [settledVisibleCount, setSettledVisibleCount] = useState(THREAD_LIST_SETTLED_INITIAL_COUNT);
  // Older settled threads load in pages, as in the thread list.
  const olderSettledShelf = useOlderSettledShelf({
    scopes: [...configs.keys()].map((environmentId) => ({ environmentId, projectIds: null })),
    expanded: expanded.settled,
    visibleCount: settledVisibleCount,
  });
  const sections = useMemo(() => {
    const shared = {
      threads,
      now,
      queuedThreadKeys,
      pendingOrder,
    };
    const pinned = getThreadListOrderedSection({ ...shared, section: "pinned" });
    const active = getThreadListOrderedSection({ ...shared, section: "active" });
    // Unpinned members of a pinned group list under it, as in the thread list, with no place to arrange.
    const followers = partitionThreadList({ threads, now, queuedThreadKeys }).pinnedThreads.filter(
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
  }, [threads, now, queuedThreadKeys, pendingOrder, workingShelfEnabled, boringSidebarEnabled]);
  // The rows the order hold refreshes against: unpinned members of pinned groups hold no place.
  const heldRows = { pinned: sections.arrangeablePinned, active: sections.active };
  const listedSettled = sections.settled.filter(olderSettledShelf.isListed);
  const olderSettledFailed = useOlderSettledShelfGrowth(olderSettledShelf, listedSettled);
  const visibleSettled = listedSettled.slice(0, settledVisibleCount);
  const settledCount = sections.settled.length + olderSettledShelf.unloadedCount(threads);
  const activeAutoSorted = workingShelfEnabled || boringSidebarEnabled;
  const planners = useMemo(() => {
    const planner = (section: "pinned" | "active") =>
      createThreadMovePlanner({
        ordered: section === "pinned" ? sections.arrangeablePinned : sections.active,
        allThreads: threads,
        section,
        reorderableEnvironmentIds:
          section === "pinned"
            ? listEnvironments.pinReorderEnvironmentIds
            : activeAutoSorted
              ? new Set()
              : listEnvironments.activeReorderEnvironmentIds,
      });
    return { pinned: planner("pinned"), active: planner("active") };
  }, [sections, threads, listEnvironments, activeAutoSorted]);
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
          .filter((thread) => listEnvironments.pinReorderEnvironmentIds.has(thread.environmentId))
          .map(keyOf),
      ),
    [threads, listEnvironments],
  );
  const rows = useMemo(() => {
    const result: Row[] = [];
    let offset = 0;
    const push = (row: Row extends infer R ? Omit<R, "offset" | "height"> : never) => {
      const height = row.kind === "header" ? headerHeight : rowHeight;
      result.push({ ...row, offset, height } as Row);
      offset += height;
    };
    for (const row of model.rows) push(row);
    if (expanded.settled && settledCount > visibleSettled.length)
      push({ kind: "more", key: "settled-more", section: "settled" });
    return result;
  }, [model, expanded.settled, visibleSettled, settledCount, rowHeight, headerHeight]);
  const list = useRef<LegendListRef>(null);
  const geometry = useRef({ height: 0, offset: 0 });
  const drag = useRef<Drag | null>(null);
  const frame = useRef<number | null>(null);
  const lastFrameTime = useRef(0);
  const [preview, setPreview] = useState<Drag | null>(null);
  const [translateY] = useState(() => new Animated.Value(0));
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
  const latest = useRef({ rows, resolveDrop });
  latest.current = { rows, resolveDrop };

  function stop() {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
    drag.current = null;
    setPreview(null);
  }
  function commit(drop: ThreadArrangementDrop<EnvironmentThreadShell>) {
    if (drop.kind === "group") {
      if (drop.group) joinThreadGroup(drop.thread, drop.group.id, m);
      else removeThreadFromGroup(drop.thread, m);
      return Promise.resolve(true);
    }
    return drop.kind === "lifecycle"
      ? moveThread(
          drop.thread,
          { section: "active", targetId: null, placement: "before" },
          { skipActiveReorder: true },
        )
      : dropThread(drop.planned, heldRows);
  }
  const orderVersion = rows
    .map(
      (row) =>
        `${row.key}:${row.height}:${row.kind === "thread" ? `${row.thread.pinOrderKey}:${row.thread.activeOrderKey}:${row.thread.group?.id}` : ""}`,
    )
    .join("|");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the in-progress drag gesture when the thread order changes underneath it
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- A changed thread order cancels the in-progress drag and clears its preview; stop only touches refs and state setters.
    stop();
  }, [orderVersion]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the pending drag animation frame on unmount
  useEffect(
    () => () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current);
    },
    [],
  );

  function update(translation: number, rearm = true) {
    const current = drag.current;
    if (current === null) return;
    current.translation = translation;
    const { height, offset } = geometry.current;
    const y = current.startY + translation;
    translateY.setValue(Math.max(0, Math.min(height - rowHeight, y - rowHeight / 2)));
    const contentY = Math.max(0, y + offset);
    const target =
      latest.current.rows.find((row) => contentY < row.offset + row.height) ??
      latest.current.rows.at(-1);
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
    if (rearm) armAutoscroll();
  }
  function nextScrollOffset(dt: number) {
    const bounds = geometry.current;
    const current = drag.current;
    if (!current) return bounds.offset;
    const y = current.startY + current.translation;
    const speed =
      y < 48
        ? -Math.min(1, (48 - y) / 48)
        : y > bounds.height - 48
          ? Math.min(1, (y - bounds.height + 48) / 48)
          : 0;
    const tail = latest.current.rows.at(-1);
    const maximum = Math.max(0, (tail ? tail.offset + tail.height : 0) - bounds.height);
    return Math.max(0, Math.min(maximum, bounds.offset + speed * dt * 0.5));
  }
  function armAutoscroll() {
    // Geometry can also leave an offset out of range with a neutral finger.
    if (frame.current !== null || nextScrollOffset(1) === geometry.current.offset) return;
    lastFrameTime.current = performance.now();
    frame.current = requestAnimationFrame(tick);
  }
  function tick() {
    frame.current = null;
    const current = drag.current;
    if (!current) return;
    const timestamp = performance.now();
    const dt = Math.min(timestamp - lastFrameTime.current, 32);
    lastFrameTime.current = timestamp;
    const bounds = geometry.current;
    const offset = nextScrollOffset(dt);
    if (offset !== bounds.offset) {
      bounds.offset = offset;
      list.current?.scrollToOffset({ offset, animated: false });
      update(current.translation, false);
    }
    if (frame.current === null && nextScrollOffset(1) !== bounds.offset)
      frame.current = requestAnimationFrame(tick);
  }
  function start(row: Row) {
    if ((row.kind !== "thread" && row.kind !== "group") || preview !== null) return;
    drag.current = {
      orderVersion,
      key: row.key,
      title: row.kind === "thread" ? row.thread.title : row.group.name,
      sourceSection: row.section,
      startY: row.offset + row.height / 2 - geometry.current.offset,
      translation: 0,
      drop: null,
    };
    setPreview({ ...drag.current });
    update(0);
  }
  function finish(cancelled: boolean) {
    const current = drag.current;
    if (cancelled || !current?.drop) {
      stop();
      return;
    }
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
    drag.current = null;
    void commit(current.drop).finally(stop);
  }
  const visiblePreview = preview?.orderVersion === orderVersion ? preview : null;
  const sourceIndex = visiblePreview ? rows.findIndex((row) => row.key === visiblePreview.key) : -1;
  const sourceRow = rows[sourceIndex];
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
    const end = next === -1 ? rows.at(-1) : rows[next - 1];
    return next === -1 ? (end ? end.offset + end.height : 0) : rows[next]!.offset;
  })();
  // A drop that only changes the thread's group names the group instead of a move.
  const leavesGroup =
    !!drop &&
    !drop.group &&
    sourceRow?.kind === "thread" &&
    !!sourceRow.thread.group &&
    drop.section === sourceRow.section;
  const dropAction = !drop
    ? null
    : leavesGroup
      ? gt`Remove from group`
      : drop.kind === "group"
        ? null
        : threadDragAction(visiblePreview.sourceSection, drop.section, m);
  const dropGroup =
    drop && sourceRow?.kind === "thread" && drop.section !== "settled" ? drop.group : null;
  const groupActions = (row: Extract<Row, { kind: "thread" }>) => {
    if (
      (row.section !== "pinned" && row.section !== "active") ||
      configs.get(row.thread.environmentId)?.settings.threadGroupsEnabled !== true
    )
      return [];
    const join = rows.flatMap((candidate) =>
      candidate.kind === "group" &&
      candidate.section === row.section &&
      candidate.group.id !== row.thread.group?.id
        ? [
            {
              name: `group:${candidate.group.id}`,
              label: gt({
                context: "accessibility action, moves a thread into a thread group",
              })`Move to ${{ name: candidate.group.name }}`,
            },
          ]
        : [],
    );
    return row.thread.group
      ? [...join, { name: "group:remove", label: gt`Remove from group` }]
      : join;
  };
  const headingStep = (row: Extract<Row, { kind: "group" }>, direction: "up" | "down") => {
    const index = model.items.findIndex((item) => item.kind === "group" && item.key === row.key);
    const over =
      direction === "up" ? model.items[index - 1] : model.items[index + 1 + row.members.length];
    // A group moves within its section, so a section header ends its steps.
    if (!over || over.kind === "marker") return null;
    const overKey = over.key;
    const result = resolveDrop(row.key, overKey);
    return result?.kind === "plan" ? result : null;
  };
  return (
    <Modal
      visible
      animationType="slide"
      presentationStyle="fullScreen"
      onRequestClose={props.onClose}
    >
      <GestureHandlerRootView style={{ flex: 1 }}>
        {/* A Modal is its own native hierarchy, so measure its own safe area, including side
            insets for the camera, instead of the presenting screen's. */}
        <SafeAreaProvider style={{ flex: 1 }}>
          <View className="flex-1 bg-screen">
            <SafeAreaView style={{ flex: 1 }}>
              <SheetHeader
                presentation="inline"
                title={gt`Arrange threads`}
                onClose={props.onClose}
                accessibilityLabel={gt`Close arrange threads`}
              />
              <Text className="px-5 pb-3 text-sm text-foreground-muted">
                <T>Drag to reorder, pin, or settle. Changes save when you drop.</T>
              </Text>
              <View
                onLayout={(event) => {
                  geometry.current.height = event.nativeEvent.layout.height;
                  armAutoscroll();
                }}
                className="flex-1"
                style={{ overflow: "hidden" }}
              >
                {/* oxlint-disable-next-line t3code/require-registered-list-scroll -- A full-screen Modal with an inline header; there is no navigation header to register with. */}
                <LegendList
                  ref={list}
                  data={rows}
                  keyExtractor={(row) => row.key}
                  extraData={{
                    visiblePreview,
                    insertionOffset,
                    dropBusy,
                    pendingOrder,
                    listEnvironments,
                    planners,
                    configs,
                    activeAutoSorted,
                    model,
                  }}
                  // Rows hold their drag gesture, so each keeps its own view.
                  recycleItems={false}
                  scrollEnabled={visiblePreview === null}
                  onScroll={(event) => {
                    geometry.current.offset = event.nativeEvent.contentOffset.y;
                    armAutoscroll();
                  }}
                  scrollEventThrottle={16}
                  getFixedItemSize={(row) => row.height}
                  renderItem={({ item }) => {
                    const thread = item.kind === "thread" ? item.thread : undefined;
                    const planner =
                      item.section === "pinned" || item.section === "active"
                        ? planners[item.section]
                        : null;
                    const configLoaded = thread ? configs.has(thread.environmentId) : false;
                    const sectionActions =
                      item.kind === "thread" && thread
                        ? [
                            ...(["pinned", "active", "settled"] as const).flatMap<{
                              name: string;
                              label: string;
                            }>((section) => {
                              if (section === item.section) return [];
                              const label = threadDragAction(item.section, section, m);
                              if (!label) return [];
                              if (
                                section === "settled" ||
                                (section === "active" && activeAutoSorted)
                              )
                                return configLoaded ? [{ name: section, label }] : [];
                              if (
                                ((section === "pinned" || thread.pinnedAt != null) &&
                                  !configLoaded) ||
                                (section === "active" &&
                                  item.section === "settled" &&
                                  !configLoaded) ||
                                (section === "active" &&
                                  item.section === "snoozed" &&
                                  !configLoaded)
                              )
                                return [];
                              return planners[section](item.key, {
                                section,
                                targetId: null,
                                placement: "before",
                              })
                                ? [{ name: section, label }]
                                : [];
                            }),
                            ...groupActions(item),
                          ]
                        : [];
                    const handleDisabled = (rowThreads: readonly EnvironmentThreadShell[]) =>
                      dropBusy ||
                      pendingOrder !== null ||
                      holdingRows ||
                      // An unpinned member of a pinned group holds no place to arrange.
                      (item.kind === "thread" &&
                        item.section === "pinned" &&
                        item.thread.pinnedAt == null) ||
                      rowThreads.some(
                        (rowThread) =>
                          !listEnvironments.pinReorderEnvironmentIds.has(rowThread.environmentId),
                      );
                    const handleEvents = {
                      onStart: () => start(item),
                      onMove: update,
                      onEnd: finish,
                    };
                    const headingUp = item.kind === "group" ? headingStep(item, "up") : null;
                    const headingDown = item.kind === "group" ? headingStep(item, "down") : null;
                    return (
                      <ArrangementRow
                        height={item.height}
                        dragging={visiblePreview !== null}
                        lifted={liftedKeys.has(item.key)}
                        indented={item.kind === "thread" && item.grouped}
                        offset={
                          sourceRow && insertionOffset !== undefined
                            ? threadDragGapOffset(
                                item.offset,
                                sourceRow.offset,
                                liftedHeight,
                                insertionOffset,
                              )
                            : 0
                        }
                      >
                        {item.kind === "thread" && thread ? (
                          <>
                            <Text numberOfLines={2} className="flex-1 text-base">
                              {thread.title}
                            </Text>
                            <DragHandle
                              title={thread.title}
                              disabled={handleDisabled([thread])}
                              sectionActions={sectionActions}
                              onSectionMove={(action) => {
                                if (action === "group:remove") removeThreadFromGroup(thread, m);
                                else if (action.startsWith("group:"))
                                  joinThreadGroup(thread, action.slice("group:".length), m);
                                else if (
                                  action === "pinned" ||
                                  action === "active" ||
                                  action === "settled"
                                )
                                  void moveThread(
                                    thread,
                                    { section: action, targetId: null, placement: "before" },
                                    action === "active" && activeAutoSorted
                                      ? { skipActiveReorder: true }
                                      : undefined,
                                  );
                              }}
                              canMoveUp={planner?.(item.key, "up") != null}
                              canMoveDown={planner?.(item.key, "down") != null}
                              onStep={(direction) => {
                                void moveThread(thread, direction);
                              }}
                              {...handleEvents}
                            />
                          </>
                        ) : item.kind === "group" ? (
                          <>
                            <Text
                              numberOfLines={1}
                              className="flex-1 text-sm font-t3-semibold text-foreground-muted"
                            >
                              {item.group.name}
                            </Text>
                            <DragHandle
                              title={item.group.name}
                              // An Active that sorts itself has no order to move a group in.
                              disabled={
                                handleDisabled(item.members) ||
                                (item.section === "active" && activeAutoSorted)
                              }
                              sectionActions={[]}
                              onSectionMove={() => {}}
                              canMoveUp={headingUp !== null}
                              canMoveDown={headingDown !== null}
                              onStep={(direction) => {
                                const step = direction === "up" ? headingUp : headingDown;
                                if (step) void dropThread(step.planned, heldRows);
                              }}
                              {...handleEvents}
                            />
                          </>
                        ) : item.kind === "more" ? (
                          <Pressable
                            disabled={olderSettledShelf.loading}
                            className="flex-1 justify-center self-stretch"
                            onPress={() =>
                              showMoreOlderSettled(olderSettledShelf, olderSettledFailed, () =>
                                setSettledVisibleCount(
                                  (count) => count + THREAD_LIST_SETTLED_PAGE_COUNT,
                                ),
                              )
                            }
                          >
                            <Text className="text-sm text-foreground-muted">
                              {olderSettledShelf.loading
                                ? gt({ context: "older threads are loading" })`Loading`
                                : olderSettledFailed
                                  ? gt`Could not load older threads. Retry`
                                  : gt`${plural(
                                      { count: settledCount - visibleSettled.length },
                                      {
                                        one: part`Show more (${{ count: settledCount - visibleSettled.length }} settled hidden)`,
                                        other: part`Show more (${{ count: settledCount - visibleSettled.length }} settled hidden)`,
                                      },
                                    )}`}
                            </Text>
                          </Pressable>
                        ) : (
                          <Pressable
                            disabled={item.section === "pinned" || item.section === "active"}
                            className="flex-1 justify-center self-stretch"
                            onPress={() => {
                              const section = item.section;
                              if (section === "snoozed" || section === "settled")
                                setExpanded((value) => ({ ...value, [section]: !value[section] }));
                            }}
                          >
                            <Text className="text-sm font-t3-semibold text-foreground-muted">
                              {gt`${{ section: m(SECTION_LABELS[item.section]) }} (${{
                                count:
                                  item.section === "settled"
                                    ? settledCount
                                    : sections[item.section].length,
                              }})`}
                            </Text>
                          </Pressable>
                        )}
                      </ArrangementRow>
                    );
                  }}
                />
                {visiblePreview ? (
                  <Animated.View
                    pointerEvents="none"
                    className="absolute right-5 justify-center rounded-xl border border-border bg-screen px-4"
                    style={{
                      top: 0,
                      left: dropGroup ? 40 : 20,
                      height: rowHeight,
                      transform: [{ translateY }],
                    }}
                  >
                    <Text
                      numberOfLines={dropAction || dropGroup ? 1 : 2}
                      className="text-base font-t3-medium"
                    >
                      {visiblePreview.title}
                    </Text>
                    {dropAction || dropGroup ? (
                      <View className="flex-row gap-1">
                        {dropAction ? (
                          <Text className="text-xs text-foreground-muted">{dropAction}</Text>
                        ) : null}
                        {dropAction && dropGroup ? (
                          <Text className="text-xs text-foreground-muted">·</Text>
                        ) : null}
                        {dropGroup ? (
                          <Text numberOfLines={1} className="shrink text-xs text-foreground-muted">
                            {gt`In group ${{ name: dropGroup.name }}`}
                          </Text>
                        ) : null}
                      </View>
                    ) : null}
                  </Animated.View>
                ) : null}
              </View>
            </SafeAreaView>
          </View>
        </SafeAreaProvider>
      </GestureHandlerRootView>
    </Modal>
  );
}

export function ThreadArrangementHost() {
  const open = useAtomValue(threadArrangementOpenAtom);
  return open ? (
    <ThreadArrangementSheet onClose={() => appAtomRegistry.set(threadArrangementOpenAtom, false)} />
  ) : null;
}
