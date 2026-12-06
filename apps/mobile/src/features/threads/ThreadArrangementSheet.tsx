import { LegendList, type LegendListRef } from "@legendapp/list/react-native";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { appAtomRegistry } from "../../state/atom-registry";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { findThreadBot } from "@t3tools/client-runtime/state/bots";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Animated, Modal, useWindowDimensions, View } from "react-native";
import { Gesture, GestureDetector, GestureHandlerRootView } from "react-native-gesture-handler";
import Reanimated, { ReduceMotion, useAnimatedStyle, withTiming } from "react-native-reanimated";
import { threadDragGapOffset } from "./threadDragGap";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { deriveThreadArrangementSizing } from "../../lib/layout";
import { threadListEnvironmentsAtom } from "../../state/presentation";
import { steadyNavigationThreadShellsAtom, steadyShellsHoldingAtom } from "../../state/threads";
import {
  pendingThreadOrderAtom,
  threadDropBusyAtom,
  threadArrangementOpenAtom,
} from "../../state/thread-order";
import { useThreadListActions } from "../home/useThreadListActions";
import { createThreadMovePlanner, type ThreadMoveDestination } from "./threadOrder";
import { getThreadListV2OrderedSection } from "./threadListV2";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

const keyOf = (thread: EnvironmentThreadShell) => scopedThreadKey(thread.environmentId, thread.id);
const PINNED = "pinned";
type Group = {
  readonly id: typeof PINNED | "threads";
  readonly label: string;
  readonly threads: readonly EnvironmentThreadShell[];
};
type Row = {
  key: string;
  group: Group;
  thread?: EnvironmentThreadShell;
  offset: number;
  height: number;
};
type Destination = {
  readonly group: Group;
  readonly targetKey: string;
  /** Null for a drop that unpins the thread. */
  readonly move: Exclude<ThreadMoveDestination, string> | null;
};
type Drag = {
  orderVersion: string;
  sourceGroup: Group;
  thread: EnvironmentThreadShell;
  startY: number;
  translation: number;
  destination: Destination | null;
};

const PINNED_LABEL = msg({ context: "thread list section" })`Pinned`;
const THREADS_LABEL = msg({ context: "thread list section" })`Threads`;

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
  sectionActions: readonly { name: string; label: string }[];
  onSectionMove: (name: string) => void;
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
        accessibilityHint={gt`Move up and Move down reorder pinned threads. Other actions pin or unpin a thread.`}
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
  const listEnvironments = useAtomValue(threadListEnvironmentsAtom);
  const pendingOrder = useAtomValue(pendingThreadOrderAtom);
  const dropBusy = useAtomValue(threadDropBusyAtom);
  const holdingRows = useAtomValue(steadyShellsHoldingAtom);
  const { moveThread, unpinThread } = useThreadListActions();
  const groups = useMemo((): readonly Group[] => {
    // Bot chats list on their bots' rows, so they are not arranged here.
    const listed = threads.filter(
      (thread) => findThreadBot(listEnvironments.bots, thread) === null,
    );
    return [
      {
        id: PINNED,
        label: m(PINNED_LABEL),
        threads: getThreadListV2OrderedSection({
          threads: listed,
          section: "pinned",
          pendingOrder,
        }),
      },
      {
        id: "threads",
        label: m(THREADS_LABEL),
        threads: getThreadListV2OrderedSection({ threads: listed, section: "active" }),
      },
    ];
  }, [threads, pendingOrder, listEnvironments.bots, m]);
  const pinnedPlanner = useMemo(
    () =>
      createThreadMovePlanner({
        ordered: groups[0]?.threads ?? [],
        allThreads: threads,
        section: "pinned",
        reorderableEnvironmentIds: listEnvironments.pinReorderEnvironmentIds,
      }),
    [groups, threads, listEnvironments.pinReorderEnvironmentIds],
  );
  // Unpinned threads sort by activity, so the only drop onto Threads is an unpin.
  const canJoinGroup = (thread: EnvironmentThreadShell, source: Group, target: Group) =>
    target.id !== PINNED &&
    source.id === PINNED &&
    listEnvironments.pinningEnvironmentIds.has(thread.environmentId);
  const dropLabel = (source: Group, target: Group) => {
    if (target.id === PINNED)
      return source.id === PINNED
        ? m(msg({ context: "verb, thread action" })`Reorder`)
        : m(msg({ context: "verb, thread action" })`Pin`);
    return m(msg({ context: "verb, thread action" })`Unpin`);
  };
  const rows = useMemo(() => {
    const result: Row[] = [];
    let offset = 0;
    for (const group of groups) {
      result.push({ key: `group:${group.id}`, group, offset, height: headerHeight });
      offset += headerHeight;
      for (const thread of group.threads) {
        result.push({ key: keyOf(thread), group, thread, offset, height: rowHeight });
        offset += rowHeight;
      }
    }
    return result;
  }, [groups, rowHeight, headerHeight]);
  const list = useRef<LegendListRef>(null);
  const geometry = useRef({ height: 0, offset: 0 });
  const drag = useRef<Drag | null>(null);
  const frame = useRef<number | null>(null);
  const [preview, setPreview] = useState<Drag | null>(null);
  const [translateY] = useState(() => new Animated.Value(0));
  const latest = useRef({ rows, pinnedPlanner, canJoinGroup });
  // oxlint-disable-next-line react/refs -- The autoscroll rAF loop started at drag start reads the current rows and planner on every frame.
  latest.current = { rows, pinnedPlanner, canJoinGroup };

  function stop() {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
    drag.current = null;
    setPreview(null);
  }
  const orderVersion = rows
    .map((row) => `${row.key}:${row.height}:${row.thread?.pinOrderKey}`)
    .join("|");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the in-progress drag gesture when the thread order changes underneath it
  useEffect(() => {
    // oxlint-disable-next-line react/exhaustive-effect-dependencies, react/set-state-in-effect -- A changed thread order cancels the in-progress drag and clears its preview; stop only touches refs and state setters.
    stop();
  }, [orderVersion]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the pending drag animation frame on unmount
  useEffect(
    () => () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current);
    },
    [],
  );

  function update(translation: number) {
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
    if (target && y >= 0 && y <= height) {
      if (target.group.id === PINNED) {
        const move: Exclude<ThreadMoveDestination, string> = {
          section: "pinned",
          targetId: target.thread ? target.key : null,
          placement:
            !target.thread || contentY < target.offset + target.height / 2 ? "before" : "after",
        };
        if (latest.current.pinnedPlanner(keyOf(current.thread), move) !== null)
          destination = { group: target.group, targetKey: target.key, move };
      } else if (latest.current.canJoinGroup(current.thread, current.sourceGroup, target.group)) {
        destination = { group: target.group, targetKey: `group:${target.group.id}`, move: null };
      }
    }
    if (
      current.destination?.targetKey !== destination?.targetKey ||
      current.destination?.move?.placement !== destination?.move?.placement
    ) {
      current.destination = destination;
      setPreview({ ...current });
    }
  }
  function start(row: Row) {
    if (!row.thread || preview !== null) return;
    drag.current = {
      orderVersion,
      sourceGroup: row.group,
      thread: row.thread,
      startY: row.offset + row.height / 2 - geometry.current.offset,
      translation: 0,
      destination: null,
    };
    setPreview({ ...drag.current });
    update(0);
    // oxlint-disable-next-line react/purity -- runs in an event handler (oxc#27309)
    let last = performance.now();
    const tick = () => {
      const current = drag.current;
      if (!current) return;
      const timestamp = performance.now();
      const dt = Math.min(timestamp - last, 32);
      last = timestamp;
      const bounds = geometry.current;
      const y = current.startY + current.translation;
      const speed =
        y < 48
          ? -Math.min(1, (48 - y) / 48)
          : y > bounds.height - 48
            ? Math.min(1, (y - bounds.height + 48) / 48)
            : 0;
      const tail = latest.current.rows.at(-1);
      const maximum = Math.max(0, (tail ? tail.offset + tail.height : 0) - bounds.height);
      const offset = Math.max(0, Math.min(maximum, bounds.offset + speed * dt * 0.5));
      if (offset !== bounds.offset) {
        bounds.offset = offset;
        list.current?.scrollToOffset({ offset, animated: false });
        update(current.translation);
      }
      frame.current = requestAnimationFrame(tick);
    };
    frame.current = requestAnimationFrame(tick);
  }
  const drop = (thread: EnvironmentThreadShell, destination: Destination) =>
    destination.move === null ? unpinThread(thread) : moveThread(thread, destination.move);
  const visiblePreview = preview?.orderVersion === orderVersion ? preview : null;
  const sourceRow = visiblePreview
    ? rows.find((row) => row.key === keyOf(visiblePreview.thread))
    : undefined;
  const destination = visiblePreview?.destination;
  const targetRow = destination ? rows.find((row) => row.key === destination.targetKey) : undefined;
  const insertionOffset = targetRow
    ? targetRow.offset +
      (!targetRow.thread || destination?.move?.placement === "after" ? targetRow.height : 0)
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
                <T>Drag to pin, unpin, or reorder pinned threads. Changes save when you drop.</T>
              </Text>
              <View
                onLayout={(event) => {
                  geometry.current.height = event.nativeEvent.layout.height;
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
                    pinnedPlanner,
                  }}
                  // Rows hold their drag gesture, so each keeps its own view.
                  recycleItems={false}
                  scrollEnabled={visiblePreview === null}
                  onScroll={(event) => {
                    geometry.current.offset = event.nativeEvent.contentOffset.y;
                  }}
                  scrollEventThrottle={16}
                  getFixedItemSize={(row) => row.height}
                  renderItem={({ item }) => {
                    const thread = item.thread;
                    const pinned = item.group.id === PINNED;
                    const sectionActions = thread
                      ? groups.flatMap((group) => {
                          const label = dropLabel(item.group, group);
                          if (group.id === PINNED)
                            return !pinned &&
                              pinnedPlanner(item.key, {
                                section: "pinned",
                                targetId: null,
                                placement: "before",
                              }) !== null
                              ? [{ name: `group:${group.id}`, label }]
                              : [];
                          return canJoinGroup(thread, item.group, group)
                            ? [{ name: `group:${group.id}`, label }]
                            : [];
                        })
                      : [];
                    return (
                      <ArrangementRow
                        height={item.height}
                        dragging={visiblePreview !== null}
                        lifted={item.key === sourceRow?.key}
                        offset={
                          sourceRow && insertionOffset !== undefined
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
                                !listEnvironments.pinningEnvironmentIds.has(thread.environmentId)
                              }
                              sectionActions={sectionActions}
                              onSectionMove={(name) => {
                                const group = groups.find(({ id }) => `group:${id}` === name);
                                if (group === undefined) return;
                                void (group.id === PINNED
                                  ? moveThread(thread, {
                                      section: "pinned",
                                      targetId: null,
                                      placement: "before",
                                    })
                                  : unpinThread(thread));
                              }}
                              canMoveUp={pinned && pinnedPlanner(item.key, "up") !== null}
                              canMoveDown={pinned && pinnedPlanner(item.key, "down") !== null}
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
                                void drop(current.thread, current.destination).finally(stop);
                              }}
                            />
                          </>
                        ) : (
                          <Text
                            numberOfLines={1}
                            className="flex-1 text-sm font-t3-semibold text-foreground-muted"
                          >
                            {gt`${{ section: item.group.label }} (${{
                              count: item.group.threads.length,
                            }})`}
                          </Text>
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
                      numberOfLines={visiblePreview.destination ? 1 : 2}
                      className="text-base font-t3-medium"
                    >
                      {visiblePreview.thread.title}
                    </Text>
                    {visiblePreview.destination ? (
                      <Text className="text-xs text-foreground-muted">
                        {dropLabel(visiblePreview.sourceGroup, visiblePreview.destination.group)}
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
