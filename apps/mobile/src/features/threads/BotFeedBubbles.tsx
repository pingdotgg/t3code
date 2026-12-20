import { useIsFocused } from "@react-navigation/native";
import * as Haptics from "expo-haptics";
import { useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useState, type ReactNode } from "react";
import { View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import { css, cubicBezier, runOnJS } from "react-native-reanimated";

import { AppText as Text } from "../../components/ui/AppText";
import { useAppActive, useReduceMotionEnabled } from "../../lib/appState";
import { cn } from "../../lib/cn";
import { classifyBotTimestampDay } from "./botCleanFeed";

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
  const trigger = useEffectEvent(() => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    props.onLongPress();
  });
  const [gesture] = useState(() =>
    Gesture.LongPress()
      .minDuration(LONG_PRESS_DURATION_MS)
      .maxDistance(LONG_PRESS_MAX_DISTANCE)
      .onStart(() => {
        "worklet";
        runOnJS(trigger)();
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
