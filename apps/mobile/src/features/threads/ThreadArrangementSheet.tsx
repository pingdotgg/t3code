import { LegendList, type LegendListRef } from "@legendapp/list/react-native";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { appAtomRegistry } from "../../state/atom-registry";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { adjacentGroupMembers } from "@t3tools/client-runtime/state/thread-groups";
import { threadArrangementPreviewTops } from "@t3tools/client-runtime/state/thread-order";
import {
  getThreadListOrderedSection,
  partitionThreadList,
  sortThreadsByProject,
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
import { useWakeableSandboxEnvironmentIds } from "../sandboxes/wakeSandboxEnvironment";
import {
  createThreadMovePlanner,
  threadDragAction,
  type ThreadMoveDestination,
} from "./threadOrder";
import { useThreadListNow } from "./use-thread-list-now";
import { useProjectSortKeys } from "./use-project-sort-keys";
import { useThreadListShelfPreferences } from "./use-thread-list-shelf-preferences";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

const keyOf = (thread: EnvironmentThreadShell) => scopedThreadKey(thread.environmentId, thread.id);
type Section = "pinned" | "active" | "snoozed" | "settled";
type Destination = Exclude<ThreadMoveDestination, string>;
type Row = {
  key: string;
  section: Section;
  thread?: EnvironmentThreadShell;
  /** The Settled section's "Show more" row. */
  more?: true;
  offset: number;
  height: number;
};
type Drag = {
  orderVersion: string;
  sourceSection: Section;
  thread: EnvironmentThreadShell;
  startY: number;
  translation: number;
  destination: Destination | null;
  orderKeys?: ReadonlyMap<string, string> | undefined;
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
      style={[{ height: props.height }, style]}
      className="flex-row items-center border-b border-border-subtle px-5"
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
  sectionActions: readonly { name: "pinned" | "active" | "settled"; label: string }[];
  onSectionMove: (section: "pinned" | "active" | "settled") => void;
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
  const { moveThread } = useThreadListActions();
  const wakeableSandboxEnvironmentIds = useWakeableSandboxEnvironmentIds();
  const { workingShelfEnabled, boringSidebarEnabled } = useThreadListShelfPreferences();
  const projectSortKeys = useProjectSortKeys();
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
    const activeOrder = boringSidebarEnabled
      ? sortWorkingThreadsBySend(active)
      : workingShelfEnabled
        ? sortInboxThreadsByReturn(active, threadListInboxReturns.returnedAt, threads)
        : active;
    return {
      pinned: adjacentGroupMembers([...pinned, ...followers]),
      arrangeablePinned: pinned,
      followers,
      active: projectSortKeys
        ? [
            ...sortThreadsByProject(activeOrder, (thread) =>
              projectSortKeys.get(`${thread.environmentId}:${thread.projectId}`),
            ),
          ]
        : activeOrder,
      snoozed: parked.filter((thread) => effectiveSnoozed(thread, { now })),
      settled: sortSettledThreads(parked.filter((thread) => !effectiveSnoozed(thread, { now }))),
    };
  }, [
    threads,
    now,
    queuedThreadKeys,
    pendingOrder,
    workingShelfEnabled,
    boringSidebarEnabled,
    projectSortKeys,
  ]);
  const listedSettled = sections.settled.filter(olderSettledShelf.isListed);
  const olderSettledFailed = useOlderSettledShelfGrowth(olderSettledShelf, listedSettled);
  const visibleSettled = listedSettled.slice(0, settledVisibleCount);
  const settledCount = sections.settled.length + olderSettledShelf.unloadedCount(threads);
  const activeAutoSorted = workingShelfEnabled || boringSidebarEnabled || projectSortKeys !== null;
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
  const rows = useMemo(() => {
    const result: Row[] = [];
    let offset = 0;
    for (const section of ["pinned", "active", "snoozed", "settled"] as const) {
      if (section === "snoozed" && sections[section].length === 0) continue;
      result.push({ key: section, section, offset, height: headerHeight });
      offset += headerHeight;
      if ((section === "snoozed" || section === "settled") && !expanded[section]) continue;
      for (const thread of section === "settled" ? visibleSettled : sections[section]) {
        result.push({ key: keyOf(thread), section, thread, offset, height: rowHeight });
        offset += rowHeight;
      }
      if (section === "settled" && settledCount > visibleSettled.length) {
        result.push({ key: "settled-more", section, more: true, offset, height: rowHeight });
        offset += rowHeight;
      }
    }
    return result;
  }, [sections, expanded, visibleSettled, settledCount, rowHeight, headerHeight]);
  const list = useRef<LegendListRef>(null);
  const geometry = useRef({ height: 0, offset: 0 });
  const drag = useRef<Drag | null>(null);
  const frame = useRef<number | null>(null);
  const lastFrameTime = useRef(0);
  const [preview, setPreview] = useState<Drag | null>(null);
  const [translateY] = useState(() => new Animated.Value(0));
  const latest = useRef({
    rows,
    planners,
    configs,
    wakeableSandboxEnvironmentIds,
    listEnvironments,
    moveThread,
    activeAutoSorted,
  });
  latest.current = {
    rows,
    planners,
    configs,
    wakeableSandboxEnvironmentIds,
    listEnvironments,
    moveThread,
    activeAutoSorted,
  };

  function stop() {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
    drag.current = null;
    setPreview(null);
  }
  const orderVersion = rows
    .map(
      (row) => `${row.key}:${row.height}:${row.thread?.pinOrderKey}:${row.thread?.activeOrderKey}`,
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
    let destination: Destination | null = null;
    let assignments: ReturnType<typeof planners.pinned> = null;
    if (
      target &&
      y >= 0 &&
      y <= height &&
      (target.section === "pinned" || target.section === "active" || target.section === "settled")
    ) {
      // A follower holds no place, so a drop on it lands after the pin above it.
      const anchor =
        target.section === "pinned" && target.thread && target.thread.pinnedAt == null
          ? latest.current.rows.findLast(
              (row) => row.thread?.pinnedAt != null && row.offset < target.offset,
            )
          : undefined;
      const candidate: Destination = anchor
        ? { section: "pinned", targetId: anchor.key, placement: "after" }
        : {
            section: target.section,
            targetId: target.thread ? target.key : null,
            placement:
              !target.thread || contentY < target.offset + target.height / 2 ? "before" : "after",
          };
      const wakeableUnsettle =
        current.sourceSection === "settled" &&
        target.section === "active" &&
        latest.current.wakeableSandboxEnvironmentIds.has(current.thread.environmentId);
      const wakeableOfflineUnsettle =
        wakeableUnsettle &&
        !latest.current.listEnvironments.activeReorderEnvironmentIds.has(
          current.thread.environmentId,
        );
      if (
        target.section === "settled" ||
        (target.section === "active" &&
          (latest.current.activeAutoSorted || wakeableOfflineUnsettle))
      ) {
        if (
          current.sourceSection !== target.section &&
          (latest.current.configs.has(current.thread.environmentId) || wakeableUnsettle)
        )
          destination = { section: target.section, targetId: null, placement: "before" };
      } else {
        assignments = latest.current.planners[target.section](keyOf(current.thread), candidate);
        if (assignments) destination = candidate;
      }
    }
    if (
      current.destination?.targetId !== destination?.targetId ||
      current.destination?.section !== destination?.section ||
      current.destination?.placement !== destination?.placement
    ) {
      current.destination = destination;
      const orderKeys = assignments
        ? new Map(assignments.map(({ id, orderKey }) => [id, orderKey]))
        : undefined;
      setPreview({ ...current, orderKeys });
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
    if (!row.thread || preview !== null) return;
    drag.current = {
      orderVersion,
      sourceSection: row.section,
      thread: row.thread,
      startY: row.offset + row.height / 2 - geometry.current.offset,
      translation: 0,
      destination: null,
    };
    setPreview({ ...drag.current });
    update(0);
  }
  const visiblePreview = preview?.orderVersion === orderVersion ? preview : null;
  const sourceRow = visiblePreview
    ? rows.find((row) => row.key === keyOf(visiblePreview.thread))
    : undefined;
  const destination = visiblePreview?.destination;
  const targetRow = destination
    ? rows.find(
        (row) =>
          row.section === destination.section &&
          row.key === (destination.targetId ?? destination.section),
      )
    : undefined;
  const previewTops =
    sourceRow?.thread && destination?.section
      ? threadArrangementPreviewTops({
          sections,
          threads,
          source: sourceRow.thread,
          section: destination.section,
          keys: visiblePreview?.orderKeys ?? new Map(),
          now,
          boringSidebarEnabled,
          workingShelfEnabled,
          returnedAt: threadListInboxReturns.returnedAt,
          headerHeight,
          rowHeight,
        })
      : undefined;
  const insertionOffset = targetRow
    ? targetRow.offset +
      (!targetRow.thread || destination?.placement === "after" ? targetRow.height : 0)
    : sourceRow?.offset;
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
                    previewTops,
                    dropBusy,
                    pendingOrder,
                    listEnvironments,
                    planners,
                    configs,
                    wakeableSandboxEnvironmentIds,
                    activeAutoSorted,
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
                    const thread = item.thread;
                    const previewTop =
                      item.key === sourceRow?.key ? undefined : previewTops?.get(item.key);
                    const planner =
                      item.section === "pinned" || item.section === "active"
                        ? planners[item.section]
                        : null;
                    const configLoaded = thread ? configs.has(thread.environmentId) : false;
                    const canWakeUnsettle =
                      thread !== undefined &&
                      item.section === "settled" &&
                      wakeableSandboxEnvironmentIds.has(thread.environmentId);
                    const sectionActions = thread
                      ? (["pinned", "active", "settled"] as const).flatMap<{
                          name: "pinned" | "active" | "settled";
                          label: string;
                        }>((section) => {
                          if (section === item.section) return [];
                          const label = threadDragAction(item.section, section, m);
                          if (!label) return [];
                          if (section === "settled") {
                            return configLoaded ? [{ name: section, label }] : [];
                          }
                          if (
                            section === "active" &&
                            (activeAutoSorted ||
                              (canWakeUnsettle &&
                                !listEnvironments.activeReorderEnvironmentIds.has(
                                  thread.environmentId,
                                )))
                          ) {
                            return configLoaded || canWakeUnsettle
                              ? [{ name: section, label }]
                              : [];
                          }
                          if (
                            ((section === "pinned" || thread.pinnedAt != null) && !configLoaded) ||
                            (section === "active" && item.section === "settled" && !configLoaded) ||
                            (section === "active" && item.section === "snoozed" && !configLoaded)
                          )
                            return [];
                          return planners[section](item.key, {
                            section,
                            targetId: null,
                            placement: "before",
                          })
                            ? [{ name: section, label }]
                            : [];
                        })
                      : [];
                    return (
                      // A translated row must not carry its old transform into its new list slot.
                      <ArrangementRow
                        key={item.offset}
                        height={item.height}
                        dragging={visiblePreview !== null}
                        lifted={item.key === sourceRow?.key}
                        offset={
                          previewTop !== undefined
                            ? previewTop - item.offset
                            : sourceRow && insertionOffset !== undefined
                              ? threadDragGapOffset(
                                  item.offset,
                                  sourceRow.offset,
                                  sourceRow.height,
                                  insertionOffset,
                                )
                              : 0
                        }
                      >
                        {thread ? (
                          <>
                            <Text numberOfLines={2} className="flex-1 text-base">
                              {thread.title}
                            </Text>
                            <DragHandle
                              title={thread.title}
                              disabled={
                                dropBusy ||
                                pendingOrder !== null ||
                                holdingRows ||
                                (item.section === "pinned" && thread.pinnedAt == null) ||
                                (!listEnvironments.pinReorderEnvironmentIds.has(
                                  thread.environmentId,
                                ) &&
                                  !listEnvironments.activeReorderEnvironmentIds.has(
                                    thread.environmentId,
                                  ) &&
                                  !canWakeUnsettle)
                              }
                              sectionActions={sectionActions}
                              onSectionMove={(section) => {
                                void moveThread(
                                  thread,
                                  {
                                    section,
                                    targetId: null,
                                    placement: "before",
                                  },
                                  section === "active" &&
                                    (activeAutoSorted ||
                                      !listEnvironments.activeReorderEnvironmentIds.has(
                                        thread.environmentId,
                                      ))
                                    ? { skipActiveReorder: true }
                                    : undefined,
                                );
                              }}
                              canMoveUp={planner?.(item.key, "up") != null}
                              canMoveDown={planner?.(item.key, "down") != null}
                              onStep={(direction) => {
                                void moveThread(thread, direction);
                              }}
                              onStart={() => start(item)}
                              onMove={update}
                              onEnd={(cancelled) => {
                                const current = drag.current;
                                if (cancelled || !current?.destination) {
                                  stop();
                                  return;
                                }
                                if (frame.current !== null) cancelAnimationFrame(frame.current);
                                frame.current = null;
                                drag.current = null;
                                void moveThread(
                                  current.thread,
                                  current.destination,
                                  current.destination.section === "active" &&
                                    (latest.current.activeAutoSorted ||
                                      !latest.current.listEnvironments.activeReorderEnvironmentIds.has(
                                        current.thread.environmentId,
                                      ))
                                    ? { skipActiveReorder: true }
                                    : undefined,
                                ).finally(stop);
                              }}
                            />
                          </>
                        ) : item.more ? (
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
                    className="absolute left-5 right-5 justify-center rounded-xl border border-border bg-screen px-4"
                    style={{ top: 0, height: rowHeight, transform: [{ translateY }] }}
                  >
                    <Text
                      numberOfLines={visiblePreview.destination?.section ? 1 : 2}
                      className="text-base font-t3-medium"
                    >
                      {visiblePreview.thread.title}
                    </Text>
                    {visiblePreview.destination?.section ? (
                      <Text className="text-xs text-foreground-muted">
                        {threadDragAction(
                          visiblePreview.sourceSection,
                          visiblePreview.destination.section,
                          m,
                        )}
                      </Text>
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
