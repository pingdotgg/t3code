import { useIsFocused } from "@react-navigation/native";
import { requireOptionalNativeModule } from "expo";
import * as Haptics from "expo-haptics";
import { getNativeLocales, useGT } from "gt-react-native";
import {
  createContext,
  memo,
  use,
  useEffect,
  useEffectEvent,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { AppState, Platform, View, type StyleProp, type ViewStyle } from "react-native";
import { Gesture, GestureDetector, State } from "react-native-gesture-handler";
import Animated, {
  cancelAnimation,
  css,
  cubicBezier,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";

import { AppText as Text } from "../../components/ui/AppText";
import { useAppActive, useReduceMotionEnabled } from "../../lib/appState";
import { cn } from "../../lib/cn";
import { classifyBotTimestampDay, feedRowBubbleTimestamp } from "./botCleanFeed";
import {
  BOT_TIMESTAMP_FAIL_DX,
  BOT_TIMESTAMP_FAIL_DY,
  BOT_TIMESTAMP_REVEAL_WIDTH,
  BOT_TIMESTAMP_SPRING,
  computeBotTimestampDragOffset,
  computeBotTimestampOpacity,
  decideBotTimestampTouchMove,
  formatBotSwipeTimestampParts,
  isBotTimestampEdgeGuardedTouch,
  resolveBotDeviceLocale,
  type BotSwipeTimestampParts,
} from "./botTimestampReveal";
import type { ThreadFeedRow } from "./pending-thread-feed";

// The messages-only view of the bot's conversation keeps only plain, borderless bubbles and
// centered timestamps so the phone screen stays focused on the dialogue.

/** The share of the content width a bot bubble may take; the user's bubble takes 85%. */
export const BOT_BUBBLE_WIDTH_RATIO = 0.92;
// px-4 in the app's 14px rem (4 * 3.5px).
const BOT_BUBBLE_PADDING_X = 4 * 3.5;

/** The width the bubble leaves its Markdown, so images and tables fit inside it. */
export function botBubbleContentWidth(maxWidth: number): number {
  return Math.max(120, maxWidth - BOT_BUBBLE_PADDING_X * 2);
}

type BotBubbleTone = "reply" | "update" | "failure" | "limit";

const TONE_CLASS: Readonly<Record<BotBubbleTone, string>> = {
  reply: "rounded-[22px] bg-grouped-card px-4 py-2.5",
  update: "rounded-[22px] bg-grouped-card px-4 py-2",
  failure: "rounded-[20px] bg-danger px-3.5 py-2",
  // A usage limit is a warning in the work log too, not a failure.
  limit: "rounded-[20px] bg-warning px-3.5 py-2",
};

export function BotBubble(props: {
  readonly tone: BotBubbleTone;
  readonly maxWidth: number;
  /**
   * Gives the bubble its full width. Android does not lay out again what a max width clamps, so a
   * table or a code block, and rows that fill their parent, need a definite width.
   */
  readonly wide?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <View
      className={cn("self-start", TONE_CLASS[props.tone])}
      style={[{ maxWidth: props.maxWidth }, props.wide ? { width: props.maxWidth } : null]}
    >
      <View className={cn("min-w-0 shrink", props.wide && "w-full")}>
        <View className={props.tone === "update" ? "opacity-80" : undefined}>{props.children}</View>
      </View>
    </View>
  );
}

const LONG_PRESS_DURATION_MS = 320;
const LONG_PRESS_MAX_DISTANCE = 12;

export interface BotTimestampRevealConfig {
  readonly paneWidth: number;
  readonly windowWidth: number;
  readonly safeLeft: number;
  readonly safeRight: number;
  readonly drawerEdge: "left" | "right" | null;
  readonly drawerOpen: boolean;
}

export const BotTimestampRevealConfigContext = createContext<BotTimestampRevealConfig | null>(null);

interface BotTimestampRevealState {
  readonly dragOffset: SharedValue<number>;
  readonly longPressActive: SharedValue<boolean>;
  readonly formatTimestamp: (iso: string) => BotSwipeTimestampParts | null;
}

const BotTimestampRevealContext = createContext<BotTimestampRevealState | null>(null);

function localDayStartMs(): number {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
}

function readDeviceClockPreference() {
  const dayStartMs = localDayStartMs();
  if (Platform.OS === "android") {
    const nativeControls = requireOptionalNativeModule<{ is24HourFormat(): boolean }>(
      "T3NativeControls",
    );
    return {
      is24Hour: nativeControls?.is24HourFormat(),
      locale: resolveBotDeviceLocale(getNativeLocales()[0]),
      dayStartMs,
    };
  }
  const resolved = new Intl.DateTimeFormat(undefined, { hour: "numeric" }).resolvedOptions();
  return {
    is24Hour:
      resolved.hourCycle === "h23" || resolved.hourCycle === "h24"
        ? true
        : resolved.hourCycle === "h11" || resolved.hourCycle === "h12"
          ? false
          : undefined,
    locale: resolveBotDeviceLocale(getNativeLocales()[0] ?? resolved.locale),
    dayStartMs,
  };
}

export function useBotDeviceTimestampPartsFormatter() {
  const [clockPref, setClockPref] = useState(readDeviceClockPreference);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes device language, 12h/24h preference, and local calendar day when returning to foreground
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active") return;
      setClockPref((current) => {
        const next = readDeviceClockPreference();
        if (
          current.is24Hour === next.is24Hour &&
          current.locale === next.locale &&
          current.dayStartMs === next.dayStartMs
        ) {
          return current;
        }
        return next;
      });
    });
    return () => subscription.remove();
  }, []);

  return useMemo(
    () => (iso: string, nowMs?: number) =>
      formatBotSwipeTimestampParts(iso, {
        locale: clockPref.locale,
        is24Hour: clockPref.is24Hour,
        nowMs: nowMs ?? clockPref.dayStartMs,
      }),
    [clockPref.dayStartMs, clockPref.is24Hour, clockPref.locale],
  );
}

/**
 * Coordinates an iOS Messages-style leftward drag across the bot conversation list, sliding every
 * bubble left together to reveal per-message timestamps along the right edge and springing back on
 * release while yielding to vertical scrolling, long-press actions, and screen/drawer edge swipes.
 */
export function BotTimestampSwipeHost(props: {
  readonly enabled: boolean;
  readonly style?: StyleProp<ViewStyle>;
  readonly children: ReactNode;
}) {
  if (!props.enabled) {
    return (
      <View className="flex-1" style={props.style}>
        {props.children}
      </View>
    );
  }
  return (
    <BotTimestampSwipeHostActive style={props.style}>{props.children}</BotTimestampSwipeHostActive>
  );
}

function BotTimestampSwipeHostActive(props: {
  readonly style?: StyleProp<ViewStyle>;
  readonly children: ReactNode;
}) {
  const config = use(BotTimestampRevealConfigContext);
  const reduceMotion = useReduceMotionEnabled();
  const formatTimestamp = useBotDeviceTimestampPartsFormatter();
  const dragOffset = useSharedValue(0);
  const dragStartOffset = useSharedValue(0);
  const longPressActive = useSharedValue(false);
  const touchStartX = useSharedValue(0);
  const touchStartY = useSharedValue(0);
  const activationX = useSharedValue(0);
  const touchGuarded = useSharedValue(false);
  const settled = useSharedValue(true);
  const enabledSV = useSharedValue(true);
  const paneWidthSV = useSharedValue(config?.paneWidth ?? 0);
  const windowWidthSV = useSharedValue(config?.windowWidth ?? 0);
  const safeLeftSV = useSharedValue(config?.safeLeft ?? 0);
  const safeRightSV = useSharedValue(config?.safeRight ?? 0);
  const drawerEdgeSV = useSharedValue<"left" | "right" | null>(config?.drawerEdge ?? null);
  const reduceMotionSV = useSharedValue(reduceMotion);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors layout geometry and drawer state onto UI-thread shared values without rebuilding the gesture
  useEffect(() => {
    enabledSV.set(!(config?.drawerOpen ?? false));
    paneWidthSV.set(config?.paneWidth ?? 0);
    windowWidthSV.set(config?.windowWidth ?? 0);
    safeLeftSV.set(config?.safeLeft ?? 0);
    safeRightSV.set(config?.safeRight ?? 0);
    drawerEdgeSV.set(config?.drawerEdge ?? null);
    reduceMotionSV.set(reduceMotion);
  }, [
    config,
    reduceMotion,
    enabledSV,
    paneWidthSV,
    windowWidthSV,
    safeLeftSV,
    safeRightSV,
    drawerEdgeSV,
    reduceMotionSV,
  ]);

  const [panGesture] = useState(() =>
    Gesture.Pan()
      .maxPointers(1)
      .manualActivation(true)
      .failOffsetY([-BOT_TIMESTAMP_FAIL_DY, BOT_TIMESTAMP_FAIL_DY])
      .failOffsetX(BOT_TIMESTAMP_FAIL_DX)
      .onTouchesDown((event, stateManager) => {
        "worklet";
        if (event.state === State.ACTIVE) return;
        if (!enabledSV.value || event.numberOfTouches !== 1) {
          touchGuarded.value = true;
          stateManager.fail();
          return;
        }
        const touch = event.allTouches[0];
        if (!touch) {
          touchGuarded.value = true;
          stateManager.fail();
          return;
        }
        if (
          isBotTimestampEdgeGuardedTouch({
            x: touch.x,
            absoluteX: touch.absoluteX,
            paneWidth: paneWidthSV.value,
            windowWidth: windowWidthSV.value,
            safeLeft: safeLeftSV.value,
            safeRight: safeRightSV.value,
            drawerEdge: drawerEdgeSV.value,
          })
        ) {
          touchGuarded.value = true;
          stateManager.fail();
          return;
        }
        touchGuarded.value = false;
        touchStartX.value = touch.x;
        touchStartY.value = touch.y;
      })
      .onTouchesMove((event, stateManager) => {
        "worklet";
        if (event.state === State.ACTIVE) return;
        if (touchGuarded.value || event.numberOfTouches !== 1) {
          stateManager.fail();
          return;
        }
        const touch = event.allTouches[0];
        if (!touch) return;
        const dx = touch.x - touchStartX.value;
        const dy = touch.y - touchStartY.value;
        const decision = decideBotTimestampTouchMove(dx, dy, longPressActive.value);
        if (decision === "fail") {
          stateManager.fail();
        } else if (decision === "activate") {
          stateManager.activate();
        }
      })
      .onStart((event) => {
        "worklet";
        cancelAnimation(dragOffset);
        settled.value = false;
        dragStartOffset.value = dragOffset.value;
        activationX.value = event.translationX;
      })
      .onUpdate((event) => {
        "worklet";
        if (longPressActive.value) return;
        const deltaX = dragStartOffset.value + (event.translationX - activationX.value);
        dragOffset.value = computeBotTimestampDragOffset(deltaX);
      })
      .onEnd((event) => {
        "worklet";
        settled.value = true;
        if (reduceMotionSV.value) {
          dragOffset.value = withTiming(0, { duration: 120 });
        } else {
          dragOffset.value = withSpring(0, {
            ...BOT_TIMESTAMP_SPRING,
            velocity: Math.max(0, event.velocityX),
          });
        }
      })
      .onFinalize(() => {
        "worklet";
        if (!settled.value && dragOffset.value !== 0) {
          settled.value = true;
          dragOffset.value = reduceMotionSV.value
            ? withTiming(0, { duration: 120 })
            : withSpring(0, BOT_TIMESTAMP_SPRING);
        }
      }),
  );

  const reveal = useMemo<BotTimestampRevealState>(
    () => ({ dragOffset, longPressActive, formatTimestamp }),
    [dragOffset, longPressActive, formatTimestamp],
  );

  return (
    <BotTimestampRevealContext value={reveal}>
      <GestureDetector gesture={panGesture}>
        <View collapsable={false} className="flex-1" style={props.style}>
          {props.children}
        </View>
      </GestureDetector>
    </BotTimestampRevealContext>
  );
}

function BotSwipeTimestampRowInner({
  timestamp,
  dragOffset,
  formatTimestamp,
  children,
}: {
  readonly timestamp: string;
  readonly dragOffset: SharedValue<number>;
  readonly formatTimestamp: (iso: string) => BotSwipeTimestampParts | null;
  readonly children: ReactNode;
}) {
  const parts = formatTimestamp(timestamp);
  const contentStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: dragOffset.value }],
  }));
  const timestampStyle = useAnimatedStyle(() => {
    const offset = dragOffset.value;
    return {
      opacity: computeBotTimestampOpacity(offset),
      transform: [{ translateX: BOT_TIMESTAMP_REVEAL_WIDTH + offset }],
    };
  });

  return (
    <View collapsable={false} className="relative">
      <Animated.View style={contentStyle}>{children}</Animated.View>
      {parts !== null ? (
        <Animated.View
          pointerEvents="none"
          accessible={false}
          importantForAccessibility="no-hide-descendants"
          style={[
            {
              position: "absolute",
              top: 0,
              bottom: 10,
              right: 0,
              width: BOT_TIMESTAMP_REVEAL_WIDTH,
              paddingLeft: 8,
              justifyContent: "center",
              alignItems: "flex-end",
            },
            timestampStyle,
          ]}
        >
          {parts.date !== null ? (
            <Text
              numberOfLines={1}
              adjustsFontSizeToFit
              minimumFontScale={0.78}
              className="text-right font-t3-medium text-3xs leading-tight tabular-nums text-foreground-muted"
            >
              {parts.date}
            </Text>
          ) : null}
          <Text
            numberOfLines={1}
            adjustsFontSizeToFit
            minimumFontScale={0.78}
            className="text-right font-t3-medium text-2xs leading-tight tabular-nums text-foreground-muted"
          >
            {parts.time}
          </Text>
        </Animated.View>
      ) : null}
    </View>
  );
}

/** Slides a bot clean-view message row left with the feed drag and reveals its send time on the right. */
export const BotSwipeTimestampRow = memo(function BotSwipeTimestampRow(props: {
  readonly enabled: boolean;
  readonly entry: ThreadFeedRow;
  readonly children: ReactNode;
}) {
  if (!props.enabled) return <>{props.children}</>;
  return (
    <BotSwipeTimestampRowEnabled entry={props.entry}>{props.children}</BotSwipeTimestampRowEnabled>
  );
});

function BotSwipeTimestampRowEnabled(props: {
  readonly entry: ThreadFeedRow;
  readonly children: ReactNode;
}) {
  const reveal = use(BotTimestampRevealContext);
  const timestamp = feedRowBubbleTimestamp(props.entry);
  if (reveal === null || timestamp === null) {
    return <>{props.children}</>;
  }
  return (
    <BotSwipeTimestampRowInner
      timestamp={timestamp}
      dragOffset={reveal.dragOffset}
      formatTimestamp={reveal.formatTimestamp}
    >
      {props.children}
    </BotSwipeTimestampRowInner>
  );
}

/**
 * Reveals per-bubble actions (copy, share, fork, etc.) on long-press in the bot's clean view
 * without cluttering the conversation with action rows under every bubble.
 */
export function BotLongPressBubble(props: {
  readonly actionsRevealed: boolean;
  readonly onLongPress: () => void;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const reveal = use(BotTimestampRevealContext);
  const trigger = useEffectEvent(() => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    props.onLongPress();
  });
  const dragOffset = reveal?.dragOffset ?? null;
  const longPressActive = reveal?.longPressActive ?? null;
  const [gesture] = useState(() =>
    Gesture.LongPress()
      .minDuration(LONG_PRESS_DURATION_MS)
      .maxDistance(LONG_PRESS_MAX_DISTANCE)
      .onStart(() => {
        "worklet";
        if (dragOffset !== null && Math.abs(dragOffset.value) > 2) return;
        if (longPressActive !== null) longPressActive.value = true;
        runOnJS(trigger)();
      })
      .onFinalize(() => {
        "worklet";
        if (longPressActive !== null) longPressActive.value = false;
      }),
  );
  return (
    <GestureDetector gesture={gesture}>
      <View
        collapsable={false}
        accessibilityActions={[
          {
            name: "longpress",
            label: props.actionsRevealed ? gt`Hide message actions` : gt`Show message actions`,
          },
        ]}
        onAccessibilityAction={(event) => {
          if (event.nativeEvent.actionName === "longpress") {
            trigger();
          }
        }}
      >
        {props.children}
      </View>
    </GestureDetector>
  );
}

/** Centered muted timestamp rendered between message groups in the bot's clean view. */
export function BotTimestampSeparator(props: {
  readonly timestamp: string;
  readonly formatMessageTime: (input: string) => string;
  readonly formatClockTime: (input: string) => string;
  readonly first?: boolean;
}) {
  const gt = useGT();
  const kind = classifyBotTimestampDay(props.timestamp);
  if (kind === null) return null;
  const label =
    kind === "today"
      ? gt`Today ${{ time: props.formatClockTime(props.timestamp) }}`
      : kind === "yesterday"
        ? gt`Yesterday ${{ time: props.formatClockTime(props.timestamp) }}`
        : props.formatMessageTime(props.timestamp);
  if (label.trim().length === 0) return null;
  return (
    <View className={cn("items-center pb-2.5", props.first ? "pt-1" : "pt-3.5")}>
      <Text className="text-center font-t3-medium text-xs tabular-nums text-foreground-muted">
        {label}
      </Text>
    </View>
  );
}

// An arrival grows out of the bubble's own corner as it rises, on a curve close to the critically
// damped spring the desktop's floating bot glides its bubbles in on.
function bubbleArrival(transformOrigin: string, delay: number) {
  return {
    opacity: 0,
    transform: [{ translateY: 14 }, { scale: 0.92 }],
    transformOrigin,
    animationName: css.keyframes({
      from: { opacity: 0, transform: [{ translateY: 14 }, { scale: 0.92 }] },
      to: { opacity: 1, transform: [{ translateY: 0 }, { scale: 1 }] },
    }),
    animationDuration: 340,
    animationDelay: delay,
    animationTimingFunction: cubicBezier(0.22, 1, 0.36, 1),
    animationFillMode: "forwards",
  } as const;
}

export const BOT_BUBBLE_ARRIVAL_STYLE = {
  // A reply mounts below the end, and the list scrolls it into view a few frames later; the wait
  // keeps the arrival for when it shows. A sent message takes the working row's place in view.
  start: bubbleArrival("left bottom", 140),
  end: bubbleArrival("right bottom", 0),
} as const;

export type BotBubbleSide = keyof typeof BOT_BUBBLE_ARRIVAL_STYLE;

// Three dots where a highlight steps across one step every 400ms.
const WORKING_DOTS = [0, 1, 2] as const;
const WORKING_STEP_MS = 400;

export function WorkingDots() {
  const reducedMotion = useReduceMotionEnabled();
  const appIsActive = useAppActive();
  const screenIsFocused = useIsFocused();
  const stepping = !reducedMotion && appIsActive && screenIsFocused;
  const [step, setStep] = useState(0);
  // A state change every step, not an animation: a looping Reanimated animation commits every
  // frame and starves React (docs/internals/16_performance-regressions.md), and on the Android
  // emulator a native-driven value's `setValue`, as the work shimmer steps it, never moved the dot.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- steps the highlight on a timer while shown and active, and stops it on cleanup
  useEffect(() => {
    if (!stepping) return;
    const timer = setInterval(() => setStep((current) => (current + 1) % 3), WORKING_STEP_MS);
    return () => clearInterval(timer);
  }, [stepping]);
  const lit = stepping ? step : 0;
  return (
    <View
      accessible={false}
      importantForAccessibility="no-hide-descendants"
      className="flex-row gap-1"
    >
      {WORKING_DOTS.map((dot) => (
        <View
          key={dot}
          className={cn(
            "size-1.5 rounded-full",
            dot === lit ? "bg-foreground" : "bg-foreground-muted opacity-50",
          )}
        />
      ))}
    </View>
  );
}
