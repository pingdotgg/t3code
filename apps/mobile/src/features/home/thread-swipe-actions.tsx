import { msg, useMessages } from "gt-react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { Menu } from "../../components/ui/Menu";
import type { MenuAction } from "@react-native-menu/menu";
import * as Haptics from "expo-haptics";
import {
  createContext,
  use,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
  type RefObject,
} from "react";
import type {
  AccessibilityActionEvent,
  AccessibilityActionInfo,
  ColorValue,
  LayoutChangeEvent,
  NativeScrollEvent,
  NativeSyntheticEvent,
  StyleProp,
  ViewStyle,
} from "react-native";
import { Platform, Pressable, StyleSheet, View, useWindowDimensions } from "react-native";
import ReanimatedSwipeable, {
  type SwipeableMethods,
} from "react-native-gesture-handler/ReanimatedSwipeable";
import Animated, {
  cancelAnimation,
  Easing,
  Extrapolation,
  ReduceMotion,
  interpolate,
  runOnJS,
  runOnUI,
  type SharedValue,
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";

import { AppText as Text } from "../../components/ui/AppText";
import type { MessageResolver } from "../../i18n/messages";
import { setListScrolling } from "../../lib/list-scroll-activity";
import { useScaledTextRole } from "../settings/appearance/useScaledTextRole";
import {
  SwipeRowActivationContext,
  type SwipeRowActivation,
  useSwipeRowDormant,
} from "./swipe-row-activation";
import { registerThreadDismissal } from "./thread-dismissal";

const ACTION_ITEM_WIDTH = 58;
const ACTION_CIRCLE_SIZE = 36;
const ACTION_ICON_SIZE = 15;
const COMPACT_ACTION_CIRCLE_SIZE = 28;
const COMPACT_ACTION_ICON_SIZE = 13;
// At the default app text size, "Unarchive", the longest label, fills its slot at about 1.12x.
const ACTION_LABEL_MAX_FONT_SCALE = 1.1;
const ACTION_LABEL_MIN_HEIGHT = 14;
const ACTION_LABEL_OFFSET = 2;

const THREAD_SWIPE_SPRING = {
  damping: 26,
  mass: 0.7,
  overshootClamping: true,
  stiffness: 330,
};

interface ThreadSwipeAction {
  readonly accessibilityLabel: string;
  readonly icon: ComponentProps<typeof SymbolView>["name"];
  readonly label: string;
  readonly destructive?: boolean;
  readonly menu?: {
    readonly actions: MenuAction[];
    readonly onPressAction: NonNullable<ComponentProps<typeof Menu>["onPressAction"]>;
    readonly title?: string;
  };
  readonly onPress: () => void;
}

interface ThreadSwipeSecondaryAction extends ThreadSwipeAction {
  readonly tone: "primary" | "secondary" | "danger";
}

/** Screen readers use the swipe gesture to move focus, so the row offers its swipe actions by name. */
export interface ThreadSwipeAccessibility {
  readonly accessibilityActions: ReadonlyArray<AccessibilityActionInfo>;
  readonly onAccessibilityAction: (event: AccessibilityActionEvent) => void;
}

function swipeActionsWidth(hasSecondaryAction: boolean, hasLastAction: boolean) {
  return ACTION_ITEM_WIDTH * (1 + (hasSecondaryAction ? 1 : 0) + (hasLastAction ? 1 : 0));
}

function fullActionStackHeight(labelLineHeight: number, fontScale: number) {
  const labelHeight = labelLineHeight * Math.min(fontScale, ACTION_LABEL_MAX_FONT_SCALE);
  // The offset shifts the label after centering, so it needs room on both sides.
  return (
    ACTION_CIRCLE_SIZE + ACTION_LABEL_OFFSET * 2 + Math.max(ACTION_LABEL_MIN_HEIGHT, labelHeight)
  );
}

function resolveSecondaryAction(input: {
  readonly close: () => void;
  readonly onDelete: () => void;
  readonly secondaryAction: ThreadSwipeAction | null | undefined;
  readonly threadTitle: string;
  readonly resolve: MessageResolver;
}): ThreadSwipeSecondaryAction | null {
  if (input.secondaryAction === null) return null;
  if (input.secondaryAction === undefined) {
    return {
      accessibilityLabel: input.resolve(msg`Delete ${{ title: input.threadTitle }}`),
      tone: "danger",
      icon: "trash",
      label: input.resolve(msg({ context: "verb, swipe action that deletes a thread" })`Delete`),
      onPress: () => {
        input.close();
        input.onDelete();
      },
    };
  }
  const action = input.secondaryAction;
  return {
    ...action,
    tone: "secondary",
    menu:
      action.menu === undefined
        ? undefined
        : {
            ...action.menu,
            onPressAction: (event) => {
              input.close();
              action.menu?.onPressAction(event);
            },
          },
    onPress: () => {
      input.close();
      action.onPress();
    },
  };
}

/** Keep the scroll gate in context so scroll start cannot re-render every row and its subscriptions. */
const SwipeableScrollGateContext = createContext(true);
// Swipeable rebuilds its native pan gesture whenever its config changes identity, so the props
// that feed it stay stable across row re-renders such as selection.
const FAIL_OFFSET_Y: [number, number] = [-10, 10];

export function SwipeableScrollGateProvider(props: {
  readonly enabled: boolean;
  readonly activation?: SwipeRowActivation;
  readonly children: ReactNode;
}) {
  return (
    <SwipeableScrollGateContext.Provider value={props.enabled}>
      <SwipeRowActivationContext value={props.activation ?? null}>
        {props.children}
      </SwipeRowActivationContext>
    </SwipeableScrollGateContext.Provider>
  );
}

/** Trackpads can start pans mid-momentum, bypassing failOffsetY; disable swipes during vertical scrolls. */
export function useSwipeableScrollGate(options?: {
  readonly onScroll?: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
  readonly onScrollBeginDrag?: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
  /** The user's drag and its momentum are over. */
  readonly onScrollSettled?: () => void;
}) {
  const [gateActive, setGateActive] = useState(false);
  const gateActiveRef = useRef(false);
  const draggingRef = useRef(false);
  const momentumRef = useRef(false);
  const dragStartYRef = useRef(0);
  const scrollOwnerRef = useRef({});
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const externalOnScroll = options?.onScroll;
  const externalOnScrollBeginDrag = options?.onScrollBeginDrag;
  const onScrollSettled = options?.onScrollSettled;

  const update = useCallback((next: boolean) => {
    if (gateActiveRef.current !== next) {
      gateActiveRef.current = next;
      setGateActive(next);
    }
  }, []);
  const clearSettle = useCallback(() => {
    if (settleTimerRef.current !== null) {
      clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
  }, []);
  const settleScroll = useCallback(() => {
    clearSettle();
    momentumRef.current = false;
    update(false);
    setListScrolling(false, scrollOwnerRef.current);
    onScrollSettled?.();
  }, [clearSettle, onScrollSettled, update]);
  const scheduleSettle = useCallback(
    (delayMs: number) => {
      clearSettle();
      settleTimerRef.current = setTimeout(settleScroll, delayMs);
    },
    [clearSettle, settleScroll],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the scroll settle timer and active scroll gate on unmount
  useEffect(
    () => () => {
      clearSettle();
      setListScrolling(false, scrollOwnerRef.current);
    },
    [clearSettle],
  );

  const onScrollBeginDrag = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      draggingRef.current = true;
      momentumRef.current = false;
      dragStartYRef.current = event.nativeEvent.contentOffset.y;
      clearSettle();
      setListScrolling(true, scrollOwnerRef.current);
      externalOnScrollBeginDrag?.(event);
    },
    [clearSettle, externalOnScrollBeginDrag],
  );
  const onScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      if (
        draggingRef.current &&
        !gateActiveRef.current &&
        Math.abs(event.nativeEvent.contentOffset.y - dragStartYRef.current) > 4
      ) {
        update(true);
      }
      if (momentumRef.current) {
        // Guard against platforms dropping onMomentumScrollEnd after overscroll or list updates.
        scheduleSettle(400);
      }
      externalOnScroll?.(event);
    },
    [externalOnScroll, scheduleSettle, update],
  );
  const onScrollEndDrag = useCallback(() => {
    draggingRef.current = false;
    scheduleSettle(160);
  }, [scheduleSettle]);
  const onMomentumScrollBegin = useCallback(() => {
    momentumRef.current = true;
    setListScrolling(true, scrollOwnerRef.current);
    scheduleSettle(400);
  }, [scheduleSettle]);
  const onMomentumScrollEnd = useCallback(() => {
    settleScroll();
  }, [settleScroll]);

  return {
    swipeEnabled: !gateActive,
    scrollGateHandlers: {
      onScroll,
      onScrollBeginDrag,
      onScrollEndDrag,
      onMomentumScrollBegin,
      onMomentumScrollEnd,
    },
  };
}

interface ThreadSwipeableProps {
  readonly backgroundColor: ColorValue;
  readonly children: (close: () => void, accessibility: ThreadSwipeAccessibility) => ReactNode;
  readonly compactActions?: boolean;
  readonly containerStyle?: StyleProp<ViewStyle>;
  readonly enabled?: boolean;
  readonly enableTrackpadSwipe?: boolean;
  /** Omitted uses Delete only with the built-in Delete secondary action; otherwise it uses primary. */
  readonly fullSwipeAction?: "delete" | "primary" | "none";
  readonly fullSwipeWidth: number;
  /** The list animates item layout; collapse in one step so its transition moves siblings once. */
  readonly listAnimatesLayout?: boolean;
  readonly onDelete: () => void;
  readonly onSwipeableClose?: (methods: SwipeableMethods) => void;
  readonly onSwipeableWillOpen?: (methods: SwipeableMethods) => void;
  readonly primaryAction: ThreadSwipeAction;
  readonly threadKey: string;
  /** Omitted defaults to Delete; null removes it so gated Snooze cannot fall back to Delete. */
  readonly secondaryAction?: ThreadSwipeAction | null;
  /** A third action, at the screen's edge, for what is asked about first. */
  readonly lastAction?: ThreadSwipeAction;
  readonly resetKey?: string;
  /** The row's key in its list's `SwipeRowActivation`; without one the row is always active. */
  readonly activationKey?: string | undefined;
  readonly simultaneousWith?: ComponentProps<typeof ReanimatedSwipeable>["simultaneousWith"];
  readonly threadTitle: string;
}

const COLLAPSED_ROW_STYLE = { height: 0, overflow: "hidden" } as const;

export function ThreadSwipeable(props: ThreadSwipeableProps) {
  const m = useMessages();
  const swipeableRef = useRef<SwipeableMethods | null>(null);
  const hasSecondaryAction = props.secondaryAction !== null;
  const actionsWidth = swipeActionsWidth(hasSecondaryAction, props.lastAction !== undefined);
  const fullSwipeThreshold = Math.max(actionsWidth + 44, props.fullSwipeWidth * 0.58);
  const fullSwipeAction =
    props.fullSwipeAction ?? (props.secondaryAction === undefined ? "delete" : "primary");
  const close = useCallback(() => swipeableRef.current?.close(), []);
  // Read here and not in the row: waking a row must not render its content again.
  const dormant = useSwipeRowDormant(props.activationKey);
  const gateEnabled = !dormant && use(SwipeableScrollGateContext);
  const mountedRef = useRef(true);
  const dismissalRef = useRef<{ finished: Promise<void>; restore: () => void } | null>(null);
  const pendingDismissRef = useRef<{ id: number; resolve: () => void } | null>(null);
  const dismissalIdRef = useRef(0);
  const activeTranslationRef = useRef<SharedValue<number> | null>(null);
  const content = useMemo(
    () => ({ resetKey: props.resetKey, threadKey: props.threadKey }),
    [props.resetKey, props.threadKey],
  );
  const contentRef = useRef(content);
  const lastLayout = useRef({ height: 0, width: props.fullSwipeWidth });
  // Only the actions read it: a layout while they are closed must not render the row again.
  const [measuredRowHeight, setMeasuredRowHeight] = useState(0);
  const [actionsFor, setActionsFor] = useState<typeof content | null>(null);
  const [isDismissing, setIsDismissing] = useState(false);
  const [collapsedInList, setCollapsedInList] = useState(false);
  // Each shared value costs every row of a launch, so this one also says whether the row is on its
  // way out: null while it is not.
  const dismissHeight = useSharedValue<number | null>(null);
  const fallbackTranslation = useSharedValue(0);
  const actionOpacity = useSharedValue(1);
  const primaryAction = props.primaryAction;
  const onDelete = props.onDelete;
  const onSwipeableClose = props.onSwipeableClose;
  const listAnimatesLayout = props.listAnimatesLayout === true;

  const restoreRow = useCallback(() => {
    if (!mountedRef.current) return;
    dismissalRef.current = null;
    setActionsFor(null);
    // RN-to-UI jobs run in order, so this also resets a queued dismissal.
    runOnUI((methods: SwipeableMethods | null) => {
      "worklet";
      methods?.reset();
      // RNGH reset() leaves tap-to-close enabled; close() clears it.
      methods?.close();
      fallbackTranslation.set(0);
      dismissHeight.set(null);
      actionOpacity.set(1);
    })(swipeableRef.current);
    setIsDismissing(false);
    setCollapsedInList(false);
  }, [actionOpacity, dismissHeight, fallbackTranslation]);

  const finishDismiss = useCallback((id?: number) => {
    const pending = pendingDismissRef.current;
    if (!pending || (id !== undefined && pending.id !== id)) return;
    pendingDismissRef.current = null;
    pending.resolve();
  }, []);
  const collapseInList = useCallback(
    (id: number) => {
      if (!mountedRef.current || pendingDismissRef.current?.id !== id) return;
      setCollapsedInList(true);
      finishDismiss(id);
    },
    [finishDismiss],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the row's Reanimated animations and settles a pending dismissal on unmount
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelAnimation(dismissHeight);
      cancelAnimation(actionOpacity);
      cancelAnimation(fallbackTranslation);
      if (activeTranslationRef.current) cancelAnimation(activeTranslationRef.current);
      finishDismiss();
    };
  }, [actionOpacity, dismissHeight, fallbackTranslation, finishDismiss]);

  // Reset recycled rows in place so their child views stay mounted.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resets the swipeable and its shared values when the list recycles this row for new content
  useLayoutEffect(() => {
    if (contentRef.current === content) return;
    contentRef.current = content;
    finishDismiss();
    restoreRow();
  }, [content, finishDismiss, restoreRow]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the open swipeable and resets its shared values when the row goes dormant
  useLayoutEffect(() => {
    if (dormant && actionsFor !== null && dismissalRef.current === null) {
      restoreRow();
    }
  }, [actionsFor, dormant, restoreRow]);

  const dismiss = useCallback(
    (
      translation: SharedValue<number>,
      id: number,
      row: { readonly height: number; readonly width: number },
    ) => {
      "worklet";
      if (dismissHeight.value !== null) return;
      dismissHeight.set(row.height);
      const timing = {
        duration: 220,
        easing: Easing.out(Easing.cubic),
        reduceMotion: ReduceMotion.System,
      };
      actionOpacity.set(withTiming(0, timing));
      translation.set(
        withTiming(Math.min(translation.value, -row.width), timing, (finished) => {
          if (!finished) return;
          // LegendList re-measures rows only on React commits, so a UI-thread height animation
          // reaches it in late jumps. Collapse through React and let its transition move rows.
          if (listAnimatesLayout) {
            runOnJS(collapseInList)(id);
            return;
          }
          dismissHeight.set(
            withTiming(0, { ...timing, duration: 180 }, (collapsed) => {
              if (collapsed) runOnJS(finishDismiss)(id);
            }),
          );
        }),
      );
    },
    [actionOpacity, collapseInList, dismissHeight, finishDismiss, listAnimatesLayout],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this row's animated dismissal in the module-level thread dismissal registry
  useLayoutEffect(
    () =>
      dormant
        ? undefined
        : registerThreadDismissal(props.threadKey, () => {
            if (dismissalRef.current) return dismissalRef.current;
            const id = ++dismissalIdRef.current;
            const finished = new Promise<void>((resolve) => {
              pendingDismissRef.current = { id, resolve };
            });
            setIsDismissing(true);
            if (swipeableRef.current) onSwipeableClose?.(swipeableRef.current);
            const { height, width } = lastLayout.current;
            runOnUI(dismiss)(activeTranslationRef.current ?? fallbackTranslation, id, {
              height,
              width,
            });
            const dismissal = {
              finished,
              restore: () => {
                if (dismissalRef.current === dismissal) restoreRow();
              },
            };
            dismissalRef.current = dismissal;
            return dismissal;
          }),
    [dismiss, dormant, fallbackTranslation, onSwipeableClose, props.threadKey, restoreRow],
  );
  const dismissStyle = useAnimatedStyle(() => ({
    // Native prop updates omit undefined, leaving a collapsed height in place.
    height: dismissHeight.value ?? "auto",
    pointerEvents: dismissHeight.value === null ? "auto" : "none",
    overflow: "hidden",
    transform: [{ translateX: fallbackTranslation.value }],
  }));
  const commitPrimaryAction = useCallback(() => {
    if (!mountedRef.current || contentRef.current !== content) return;
    primaryAction.onPress();
    if (!pendingDismissRef.current) swipeableRef.current?.close();
  }, [content, primaryAction]);
  // RNGH lifecycle events call the latest handler, so commit from this release.
  const commitFullSwipe = useCallback(() => {
    if (!mountedRef.current || contentRef.current !== content) return;
    if (fullSwipeAction === "primary") commitPrimaryAction();
    else if (fullSwipeAction === "delete") {
      swipeableRef.current?.close();
      onDelete();
    }
  }, [commitPrimaryAction, content, fullSwipeAction, onDelete]);
  const handleRelease = useCallback(
    (translation: SharedValue<number>, canceled: boolean) => {
      "worklet";
      if (dismissHeight.value !== null) return true;
      if (fullSwipeAction !== "none" && !canceled && -translation.value >= fullSwipeThreshold) {
        runOnJS(commitFullSwipe)();
        return true;
      }
      return false;
    },
    [commitFullSwipe, dismissHeight, fullSwipeAction, fullSwipeThreshold],
  );
  const handleFullSwipeArmedChange = useCallback(
    (armed: boolean) => {
      if (mountedRef.current && contentRef.current === content && armed) {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      }
    },
    [content],
  );
  const { onSwipeableWillOpen, backgroundColor, containerStyle } = props;
  const handleWillOpen = useCallback(() => {
    if (!dormant && !dismissalRef.current && swipeableRef.current) {
      setActionsFor(content);
      setMeasuredRowHeight(lastLayout.current.height);
      onSwipeableWillOpen?.(swipeableRef.current);
    }
  }, [content, dormant, onSwipeableWillOpen]);
  const handleSwipeableClose = useCallback(() => {
    if (!dismissalRef.current) setActionsFor(null);
    if (swipeableRef.current) onSwipeableClose?.(swipeableRef.current);
  }, [onSwipeableClose]);
  const { fontScale } = useWindowDimensions();
  const fullActionsHeight = fullActionStackHeight(useScaledTextRole("micro").lineHeight, fontScale);
  const onRowLayout = useCallback(
    ({ nativeEvent: { layout } }: LayoutChangeEvent) => {
      lastLayout.current = layout;
      if (actionsFor !== null) setMeasuredRowHeight(layout.height);
    },
    [actionsFor],
  );
  // The row measures outside the container's margin, but clips its actions inside it.
  const containerMargin = StyleSheet.flatten(containerStyle)?.marginVertical;
  const actionsHeight =
    measuredRowHeight - (typeof containerMargin === "number" ? containerMargin * 2 : 0);
  const compactActions =
    props.compactActions === true || (actionsHeight > 0 && actionsHeight < fullActionsHeight);
  const { secondaryAction, lastAction, threadTitle } = props;
  /* oxlint-disable react/refs -- The refs are read only when a screen reader runs an action. */
  const swipeAccessibility = useMemo<ThreadSwipeAccessibility>(() => {
    const secondary = resolveSecondaryAction({
      close,
      onDelete,
      secondaryAction,
      threadTitle,
      resolve: m,
    });
    return {
      accessibilityActions: [
        { name: "swipePrimary", label: primaryAction.accessibilityLabel },
        ...(secondary ? [{ name: "swipeSecondary", label: secondary.accessibilityLabel }] : []),
        ...(lastAction ? [{ name: "swipeLast", label: lastAction.accessibilityLabel }] : []),
      ],
      onAccessibilityAction: ({ nativeEvent }) => {
        // A row on its way out ignores touches, but not screen readers.
        if (dismissalRef.current) return;
        if (nativeEvent.actionName === "swipePrimary") commitPrimaryAction();
        if (nativeEvent.actionName === "swipeSecondary") secondary?.onPress();
        if (nativeEvent.actionName === "swipeLast") lastAction?.onPress();
      },
    };
  }, [
    close,
    commitPrimaryAction,
    lastAction,
    m,
    onDelete,
    primaryAction.accessibilityLabel,
    secondaryAction,
    threadTitle,
  ]);
  /* oxlint-enable react/refs */
  const actionSlotStyle = useMemo(
    () => ({ width: actionsWidth, height: "100%" as const }),
    [actionsWidth],
  );
  const renderRightActions = (
    _progress: SharedValue<number>,
    translation: SharedValue<number>,
    methods: SwipeableMethods,
  ) => {
    if (dormant) return null;
    // RNGH measures the slot when the pan activates, before JS receives the start-drag event.
    return (
      <View style={actionSlotStyle}>
        {actionsFor === content && (
          <SwipeActionSlot
            actionOpacity={actionOpacity}
            activeTranslationRef={activeTranslationRef}
            translation={translation}
          >
            <ThreadSwipeActions
              backgroundColor={backgroundColor}
              compact={compactActions}
              rowHeight={actionsHeight}
              fullSwipeAction={fullSwipeAction}
              fullSwipeThreshold={fullSwipeThreshold}
              onFullSwipeArmedChange={handleFullSwipeArmedChange}
              primaryAction={{ ...primaryAction, onPress: commitPrimaryAction }}
              secondaryAction={resolveSecondaryAction({
                close: () => methods.close(),
                onDelete,
                secondaryAction,
                threadTitle,
                resolve: m,
              })}
              {...(lastAction === undefined
                ? {}
                : {
                    lastAction: {
                      ...lastAction,
                      onPress: () => {
                        methods.close();
                        lastAction.onPress();
                      },
                    },
                  })}
              translation={translation}
            />
          </SwipeActionSlot>
        )}
      </View>
    );
  };
  const { children } = props;
  const rowContent = useMemo(
    // oxlint-disable-next-line react/refs -- The render callback receives a close/open handler; only invoking that handler accesses the ref.
    () => children(close, swipeAccessibility),
    [children, close, swipeAccessibility],
  );
  const childrenContainerStyle = useMemo(() => ({ backgroundColor }), [backgroundColor]);
  const swipeableContainerStyle = useMemo(
    () => [{ backgroundColor }, containerStyle],
    [backgroundColor, containerStyle],
  );

  return (
    <View style={collapsedInList ? COLLAPSED_ROW_STYLE : undefined}>
      <Animated.View style={dismissStyle}>
        <View onLayout={onRowLayout}>
          <ReanimatedSwipeable
            ref={swipeableRef}
            animationOptions={THREAD_SWIPE_SPRING}
            childrenContainerStyle={childrenContainerStyle}
            containerStyle={swipeableContainerStyle}
            dragOffsetFromRight={-8}
            enabled={gateEnabled && !isDismissing && props.enabled !== false}
            enableTrackpadTwoFingerGesture={props.enableTrackpadSwipe ?? true}
            // Reject vertical pans via patched RNGH failOffsetY; simultaneous trackpad scrolls otherwise open rows on horizontal drift.
            failOffsetY={FAIL_OFFSET_Y}
            friction={1}
            onSwipeableClose={handleSwipeableClose}
            onSwipeableRelease={handleRelease}
            onSwipeableOpenStartDrag={handleWillOpen}
            onSwipeableWillOpen={handleWillOpen}
            overshootFriction={1}
            overshootRight={fullSwipeAction !== "none"}
            renderRightActions={renderRightActions}
            rightThreshold={actionsWidth * 0.42}
            // Only iPad trackpad pans need rows to swipe while the list scrolls; on Android touch it
            // lets a diagonal swipe scroll the list, which the scroll gate turns into a closed row.
            simultaneousWith={Platform.OS === "ios" ? props.simultaneousWith : undefined}
          >
            {rowContent}
          </ReanimatedSwipeable>
        </View>
      </Animated.View>
    </View>
  );
}

function SwipeActionSlot({
  actionOpacity,
  activeTranslationRef,
  children,
  translation,
}: {
  readonly actionOpacity: SharedValue<number>;
  readonly activeTranslationRef: RefObject<SharedValue<number> | null>;
  readonly children: ReactNode;
  readonly translation: SharedValue<number>;
}) {
  const style = useAnimatedStyle(() => ({ opacity: actionOpacity.value, height: "100%" }));
  const attach = useCallback(() => {
    activeTranslationRef.current = translation;
    return () => {
      if (activeTranslationRef.current === translation) activeTranslationRef.current = null;
    };
  }, [activeTranslationRef, translation]);

  return (
    <Animated.View ref={attach} style={style}>
      {children}
    </Animated.View>
  );
}

function SwipeActionButton(props: {
  readonly accessibilityLabel: string;
  readonly actionsWidth: number;
  readonly tone: "primary" | "secondary" | "danger";
  readonly compact: boolean;
  readonly entryRange: readonly [number, number];
  readonly fullSwipeThreshold: number;
  readonly icon: ComponentProps<typeof SymbolView>["name"];
  readonly label: string;
  readonly menu?: ThreadSwipeAction["menu"];
  readonly onPress: () => void;
  readonly rowHeight: number;
  /** A trailing action slides left under the stretching action's pill on a full swipe. */
  readonly slidesUnderStretch: boolean;
  readonly stretchesOnFullSwipe: boolean;
  readonly translation: SharedValue<number>;
}) {
  const {
    actionsWidth,
    entryRange: [entryRangeStart, entryRangeEnd],
    fullSwipeThreshold,
    slidesUnderStretch,
    stretchesOnFullSwipe,
    translation,
  } = props;
  // An open row clips to its bounds, so a row too short for both gives the label its room first.
  const compactCircleSize =
    props.rowHeight > 0
      ? Math.min(COMPACT_ACTION_CIRCLE_SIZE, props.rowHeight - ACTION_LABEL_MIN_HEIGHT)
      : COMPACT_ACTION_CIRCLE_SIZE;
  const circleSize = props.compact ? compactCircleSize : ACTION_CIRCLE_SIZE;
  const iconSize = props.compact ? COMPACT_ACTION_ICON_SIZE : ACTION_ICON_SIZE;
  const { fontScale } = useWindowDimensions();
  // Even compact actions can outgrow a short row at large app text sizes; shrink the label's
  // leading to the room left under the circle.
  const labelRoom =
    props.compact && props.rowHeight > 0
      ? (props.rowHeight - circleSize) / Math.min(fontScale, ACTION_LABEL_MAX_FONT_SCALE)
      : Infinity;
  const labelLineHeight = Math.min(useScaledTextRole("micro").lineHeight, labelRoom);
  // Android scales lineHeight by the full font scale, past maxFontSizeMultiplier.
  const labelTextStyle = {
    lineHeight:
      Platform.OS === "android" && fontScale > ACTION_LABEL_MAX_FONT_SCALE
        ? (labelLineHeight * ACTION_LABEL_MAX_FONT_SCALE) / fontScale
        : labelLineHeight,
  };
  const actionStyle = useAnimatedStyle(() => {
    const reveal = Math.max(-translation.value, 0);
    const entryProgress = interpolate(
      reveal,
      [entryRangeStart, entryRangeEnd],
      [0, 1],
      Extrapolation.CLAMP,
    );
    const stretch = Math.max(reveal - actionsWidth, 0);
    const fullSwipeProgress = interpolate(
      reveal,
      [actionsWidth, fullSwipeThreshold + 20],
      [0, 1],
      Extrapolation.CLAMP,
    );

    return {
      opacity: stretchesOnFullSwipe ? entryProgress : entryProgress * (1 - fullSwipeProgress),
      transform: [
        {
          translateX:
            interpolate(entryProgress, [0, 1], [22, 0]) - (stretchesOnFullSwipe ? 0 : stretch),
        },
        { scale: interpolate(entryProgress, [0, 1], [0.78, 1]) },
      ],
    };
  });
  const circleStyle = useAnimatedStyle(() => {
    const reveal = Math.max(-translation.value, 0);
    const stretch = stretchesOnFullSwipe ? Math.max(reveal - actionsWidth, 0) : 0;

    return {
      transform: [{ translateX: -stretch }],
      width: circleSize + stretch,
    };
  });
  const iconStyle = useAnimatedStyle(() => {
    const reveal = Math.max(-translation.value, 0);
    const stretch = stretchesOnFullSwipe ? Math.max(reveal - actionsWidth, 0) : 0;
    const armedProgress = interpolate(
      reveal,
      [fullSwipeThreshold, fullSwipeThreshold + 20],
      [0, 1],
      Extrapolation.CLAMP,
    );

    return {
      transform: [{ translateX: -stretch * (0.5 + armedProgress * 0.5) }],
    };
  });
  const labelStyle = useAnimatedStyle(() => {
    const reveal = Math.max(-translation.value, 0);
    const stretch = Math.max(reveal - actionsWidth, 0);
    if (!stretchesOnFullSwipe) {
      // The pill covers this action's circle but not its label, so hide the label before its
      // circle reaches the pill; otherwise it runs into the stretching action's label.
      return {
        opacity: slidesUnderStretch
          ? interpolate(stretch, [0, ACTION_ITEM_WIDTH - circleSize], [1, 0], Extrapolation.CLAMP)
          : 1,
      };
    }

    return {
      opacity: interpolate(
        reveal,
        [fullSwipeThreshold - 24, fullSwipeThreshold],
        [1, 0],
        Extrapolation.CLAMP,
      ),
      transform: [{ translateX: -stretch * 0.5 }],
    };
  });

  const button = (
    <Pressable
      accessibilityLabel={props.accessibilityLabel}
      accessibilityRole="button"
      onPress={props.menu === undefined ? props.onPress : undefined}
      style={({ pressed }) => ({
        alignItems: "center",
        height: "100%",
        justifyContent: "center",
        opacity: pressed ? 0.72 : 1,
        width: "100%",
      })}
    >
      <View style={{ height: circleSize, width: circleSize }}>
        <Animated.View
          className={
            props.tone === "danger"
              ? "bg-danger"
              : props.tone === "secondary"
                ? "bg-secondary"
                : "bg-primary"
          }
          style={[
            {
              borderRadius: 999,
              height: circleSize,
              left: 0,
              position: "absolute",
              top: 0,
            },
            circleStyle,
          ]}
        />
        <Animated.View
          style={[
            {
              alignItems: "center",
              height: circleSize,
              justifyContent: "center",
              left: 0,
              position: "absolute",
              top: 0,
              width: circleSize,
            },
            iconStyle,
          ]}
        >
          <SymbolView
            name={props.icon}
            size={iconSize}
            tintColorClassName={
              props.tone === "danger"
                ? "accent-danger-foreground"
                : props.tone === "secondary"
                  ? "accent-secondary-foreground"
                  : "accent-primary-foreground"
            }
            type="monochrome"
          />
        </Animated.View>
      </View>
      {/* An offset, not padding: padding would grow the box and move the circle at 1x. */}
      <Animated.View
        style={[
          {
            justifyContent: "center",
            minHeight: ACTION_LABEL_MIN_HEIGHT,
            top: props.compact ? 0 : ACTION_LABEL_OFFSET,
          },
          labelStyle,
        ]}
      >
        <Text
          className="text-3xs font-t3-medium text-foreground-muted"
          maxFontSizeMultiplier={ACTION_LABEL_MAX_FONT_SCALE}
          numberOfLines={1}
          style={labelTextStyle}
        >
          {props.label}
        </Text>
      </Animated.View>
    </Pressable>
  );

  return (
    <Animated.View
      style={[
        {
          alignItems: "center",
          height: "100%",
          justifyContent: "center",
          width: ACTION_ITEM_WIDTH,
          zIndex: props.stretchesOnFullSwipe ? 2 : 1,
        },
        actionStyle,
      ]}
    >
      {props.menu === undefined ? (
        button
      ) : (
        <Menu
          actions={props.menu.actions}
          onPressAction={props.menu.onPressAction}
          title={props.menu.title}
          style={{ height: "100%", width: "100%" }}
        >
          {button}
        </Menu>
      )}
    </Animated.View>
  );
}

function ThreadSwipeActions(props: {
  readonly backgroundColor: ColorValue;
  readonly compact: boolean;
  readonly fullSwipeAction?: "delete" | "primary" | "none";
  readonly fullSwipeThreshold: number;
  readonly onFullSwipeArmedChange: (armed: boolean) => void;
  readonly primaryAction: ThreadSwipeAction;
  readonly rowHeight: number;
  readonly secondaryAction: ThreadSwipeSecondaryAction | null;
  readonly lastAction?: ThreadSwipeAction;
  readonly translation: SharedValue<number>;
}) {
  const { fullSwipeThreshold, onFullSwipeArmedChange, secondaryAction, lastAction, translation } =
    props;
  const fullSwipeIsPrimary = props.fullSwipeAction === "primary" || secondaryAction === null;
  const actionsWidth = swipeActionsWidth(secondaryAction !== null, lastAction !== undefined);
  useAnimatedReaction(
    () => -translation.value >= fullSwipeThreshold,
    (armed, previous) => {
      if (armed !== previous) {
        runOnJS(onFullSwipeArmedChange)(armed);
      }
    },
    [fullSwipeThreshold, onFullSwipeArmedChange, translation],
  );

  return (
    <View
      style={{
        backgroundColor: props.backgroundColor,
        flexDirection: "row",
        height: "100%",
        width: actionsWidth,
      }}
    >
      <SwipeActionButton
        accessibilityLabel={props.primaryAction.accessibilityLabel}
        actionsWidth={actionsWidth}
        tone={
          props.fullSwipeAction === "none"
            ? "secondary"
            : props.primaryAction.destructive === true
              ? "danger"
              : "primary"
        }
        compact={props.compact}
        entryRange={
          secondaryAction === null && lastAction === undefined
            ? [8, ACTION_ITEM_WIDTH * 0.72]
            : [actionsWidth - ACTION_ITEM_WIDTH * 1.45, actionsWidth - ACTION_ITEM_WIDTH * 0.3]
        }
        fullSwipeThreshold={props.fullSwipeThreshold}
        icon={props.primaryAction.icon}
        label={props.primaryAction.label}
        onPress={props.primaryAction.onPress}
        rowHeight={props.rowHeight}
        slidesUnderStretch={false}
        stretchesOnFullSwipe={fullSwipeIsPrimary}
        translation={props.translation}
      />
      {secondaryAction === null ? null : (
        <SwipeActionButton
          accessibilityLabel={secondaryAction.accessibilityLabel}
          actionsWidth={actionsWidth}
          tone={secondaryAction.tone}
          compact={props.compact}
          entryRange={
            lastAction === undefined
              ? [8, ACTION_ITEM_WIDTH * 0.72]
              : [ACTION_ITEM_WIDTH * 0.55, ACTION_ITEM_WIDTH * 1.7]
          }
          fullSwipeThreshold={props.fullSwipeThreshold}
          icon={secondaryAction.icon}
          label={secondaryAction.label}
          menu={secondaryAction.menu}
          onPress={secondaryAction.onPress}
          rowHeight={props.rowHeight}
          slidesUnderStretch={fullSwipeIsPrimary}
          stretchesOnFullSwipe={!fullSwipeIsPrimary}
          translation={props.translation}
        />
      )}
      {lastAction === undefined ? null : (
        <SwipeActionButton
          accessibilityLabel={lastAction.accessibilityLabel}
          actionsWidth={actionsWidth}
          tone={lastAction.destructive === true ? "danger" : "secondary"}
          compact={props.compact}
          entryRange={[8, ACTION_ITEM_WIDTH * 0.72]}
          fullSwipeThreshold={props.fullSwipeThreshold}
          icon={lastAction.icon}
          label={lastAction.label}
          onPress={lastAction.onPress}
          rowHeight={props.rowHeight}
          slidesUnderStretch
          stretchesOnFullSwipe={false}
          translation={props.translation}
        />
      )}
    </View>
  );
}
