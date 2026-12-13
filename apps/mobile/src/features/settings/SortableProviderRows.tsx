import type { ProviderInstanceId } from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import { useGT } from "gt-react-native";
import { useEffectEvent, useRef, useState, type ComponentRef, type ReactNode } from "react";
import { View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Reanimated, { useAnimatedStyle, useSharedValue } from "react-native-reanimated";

import { cn } from "../../lib/cn";

type ViewRef = ComponentRef<typeof View>;

interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface SortableProviderItem {
  readonly id: ProviderInstanceId;
  readonly label: string;
  readonly expanded: boolean;
}

export interface SortableReorderAccessibilityProps {
  readonly accessibilityActions: ReadonlyArray<{
    readonly name: string;
    readonly label: string;
  }>;
  readonly onAccessibilityAction: (event: {
    readonly nativeEvent: { readonly actionName: string };
  }) => void;
}

const LIFTED_ROW_STYLE = { zIndex: 20, elevation: 6 } as const;

function measure(view: ViewRef | undefined) {
  return new Promise<Rect | null>((resolve) => {
    if (!view) return resolve(null);
    view.measureInWindow((x, y, width, height) => resolve({ x, y, width, height }));
  });
}

/**
 * Vertically sortable container for provider rows. Touch and hold a collapsed row for 300ms to
 * reorder it; screen readers get Move up / Move down actions on each reorderable row.
 */
export function SortableProviderRows<T extends SortableProviderItem>(props: {
  readonly items: readonly T[];
  readonly canReorder: boolean;
  readonly onBeforeDragStart?: () => void;
  readonly onDragActiveChange: (active: boolean) => void;
  readonly onReorder: (fromIndex: number, toIndex: number) => void;
  readonly renderItem: (
    item: T,
    index: number,
    reorderAccessibility?: SortableReorderAccessibilityProps,
  ) => ReactNode;
}) {
  const gt = useGT();
  const containerRef = useRef<ViewRef>(null);
  const rowRefs = useRef(new Map<string, ViewRef>());
  const dragSessionRef = useRef(0);
  const [rects, setRects] = useState<{
    readonly container: Rect;
    readonly rows: ReadonlyMap<string, Rect>;
  } | null>(null);
  const [drag, setDrag] = useState<{
    readonly id: ProviderInstanceId;
    readonly fromIndex: number;
    readonly targetIndex: number;
  } | null>(null);

  const translateY = useSharedValue(0);
  const liftedStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: translateY.value }, { scale: 1.02 }],
  }));

  const targetIndexFor = (id: ProviderInstanceId, fromIndex: number, dy: number): number => {
    if (!rects) return fromIndex;
    const startRect = rects.rows.get(id);
    if (!startRect) return fromIndex;
    const centerY = startRect.y + startRect.height / 2 + dy;
    const others = props.items.filter((item) => item.id !== id);
    return others.filter((other) => {
      const rect = rects.rows.get(other.id);
      return rect ? rect.y + rect.height / 2 < centerY : false;
    }).length;
  };

  const startDrag = (id: ProviderInstanceId, index: number) => {
    if (!props.canReorder || props.items.length < 2) return;
    const item = props.items[index];
    if (!item || item.id !== id || item.expanded) return;
    const session = ++dragSessionRef.current;
    props.onBeforeDragStart?.();
    translateY.set(0);
    setRects(null);
    setDrag({ id, fromIndex: index, targetIndex: index });
    props.onDragActiveChange(true);
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    void Promise.all([
      measure(containerRef.current ?? undefined),
      Promise.all(
        props.items.map(
          async (entry) => [entry.id, await measure(rowRefs.current.get(entry.id))] as const,
        ),
      ),
    ]).then(([containerRect, rowRects]) => {
      if (dragSessionRef.current !== session || !containerRect) return;
      setRects({
        container: containerRect,
        rows: new Map(rowRects.flatMap(([rowId, rect]) => (rect ? [[rowId, rect]] : []))),
      });
    });
  };

  const moveDrag = (id: ProviderInstanceId, dy: number) => {
    if (drag?.id !== id) return;
    translateY.set(dy);
    const targetIndex = targetIndexFor(id, drag.fromIndex, dy);
    if (targetIndex !== drag.targetIndex) {
      setDrag({ id, fromIndex: drag.fromIndex, targetIndex });
    }
  };

  const endDrag = (id: ProviderInstanceId, dy: number, cancelled: boolean) => {
    if (drag?.id !== id) return;
    dragSessionRef.current++;
    const fromIndex = drag.fromIndex;
    const targetIndex = cancelled ? fromIndex : targetIndexFor(id, fromIndex, dy);
    translateY.set(0);
    setDrag(null);
    setRects(null);
    props.onDragActiveChange(false);
    if (!cancelled && targetIndex !== fromIndex) {
      props.onReorder(fromIndex, targetIndex);
    }
  };

  const insertionTop = (() => {
    if (!drag || !rects || drag.targetIndex === drag.fromIndex) return null;
    const targetItem = props.items[drag.targetIndex];
    if (!targetItem) return null;
    const rect = rects.rows.get(targetItem.id);
    if (!rect) return null;
    return drag.targetIndex < drag.fromIndex
      ? rect.y - rects.container.y
      : rect.y + rect.height - rects.container.y - 1;
  })();

  return (
    <View ref={containerRef} collapsable={false} className="relative">
      {props.items.map((item, index) => {
        const lifted = drag?.id === item.id;
        const rowDragEnabled =
          props.canReorder && props.items.length > 1 && !item.expanded && (drag === null || lifted);
        const canMoveUp = rowDragEnabled && index > 0;
        const canMoveDown = rowDragEnabled && index < props.items.length - 1;
        const reorderAccessibility: SortableReorderAccessibilityProps | undefined =
          rowDragEnabled && (canMoveUp || canMoveDown)
            ? {
                accessibilityActions: [
                  ...(canMoveUp
                    ? [{ name: "moveUp", label: gt`Move ${{ item: item.label }} up` }]
                    : []),
                  ...(canMoveDown
                    ? [{ name: "moveDown", label: gt`Move ${{ item: item.label }} down` }]
                    : []),
                ],
                onAccessibilityAction: ({ nativeEvent }) => {
                  if (!rowDragEnabled) return;
                  if (nativeEvent.actionName === "moveUp" && canMoveUp) {
                    props.onReorder(index, index - 1);
                  } else if (nativeEvent.actionName === "moveDown" && canMoveDown) {
                    props.onReorder(index, index + 1);
                  }
                },
              }
            : undefined;
        return (
          <SortableProviderRow
            key={item.id}
            index={index}
            enabled={rowDragEnabled}
            lifted={lifted}
            liftedStyle={liftedStyle}
            onView={(view) => {
              if (view) rowRefs.current.set(item.id, view);
              else rowRefs.current.delete(item.id);
            }}
            onDragStart={() => startDrag(item.id, index)}
            onDragMove={(dy) => moveDrag(item.id, dy)}
            onDragEnd={(dy, cancelled) => endDrag(item.id, dy, cancelled)}
          >
            {props.renderItem(item, index, reorderAccessibility)}
          </SortableProviderRow>
        );
      })}
      {insertionTop !== null ? (
        <View
          pointerEvents="none"
          className="absolute left-4 right-4 z-30 h-0.5 rounded-full bg-primary"
          style={{ top: insertionTop }}
        />
      ) : null}
    </View>
  );
}

function SortableProviderRow(props: {
  readonly index: number;
  readonly enabled: boolean;
  readonly lifted: boolean;
  readonly liftedStyle: ReturnType<typeof useAnimatedStyle>;
  readonly onView: (view: ViewRef | null) => void;
  readonly onDragStart: () => void;
  readonly onDragMove: (dy: number) => void;
  readonly onDragEnd: (dy: number, cancelled: boolean) => void;
  readonly children: ReactNode;
}) {
  const { enabled, index, onView } = props;
  const onStart = useEffectEvent(() => props.onDragStart());
  const onMove = useEffectEvent((dy: number) => props.onDragMove(dy));
  const onEnd = useEffectEvent((dy: number, cancelled: boolean) => props.onDragEnd(dy, cancelled));

  // The worklets plugin copies the values these callbacks close over when the gesture is built,
  // so the drop reads its translation from the final event rather than a tracked variable.
  const [gestures] = useState(() => ({
    enabled: Gesture.Pan()
      .enabled(true)
      .activateAfterLongPress(300)
      .shouldCancelWhenOutside(false)
      .runOnJS(true)
      .onStart(() => onStart())
      .onUpdate((event) => onMove(event.translationY))
      .onFinalize((event, success) => onEnd(event.translationY, !success)),
    disabled: Gesture.Pan().enabled(false),
  }));
  const gesture = enabled ? gestures.enabled : gestures.disabled;

  return (
    <GestureDetector gesture={gesture}>
      <View
        ref={onView}
        collapsable={false}
        className={cn(index > 0 && !props.lifted && "border-t border-border-subtle")}
        style={props.lifted ? LIFTED_ROW_STYLE : undefined}
      >
        <Reanimated.View
          className={cn(
            props.lifted &&
              "overflow-hidden rounded-xl border border-border bg-grouped-card shadow-md",
          )}
          style={props.lifted ? props.liftedStyle : undefined}
        >
          {props.children}
        </Reanimated.View>
      </View>
    </GestureDetector>
  );
}
