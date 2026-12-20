import { useAtomValue } from "@effect/atom-react";
import { useIsFocused } from "@react-navigation/native";
import {
  formatLiveThoughtPreview,
  type ThreadFeedStreamingTextSource,
} from "@t3tools/client-runtime/work-log/thread-feed";
import type { ScopedThreadRef } from "@t3tools/contracts";
import type { BotSentMessageMeta } from "@t3tools/shared/toolOutput";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useEffect, useState, type ReactNode } from "react";
import { Platform, View } from "react-native";
import { css, cubicBezier } from "react-native-reanimated";

import { AppText as Text } from "../../components/ui/AppText";
import { useAppActive, useReduceMotionEnabled } from "../../lib/appState";
import { cn } from "../../lib/cn";
import { environmentThreadDetails } from "../../state/threads";
import { BotEmotionDotButton, BotEmotionInspector } from "./BotEmotionDot";

// The messages-only view of the bot's conversation draws its messages as the desktop's floating
// bot does in a pane of the main window: the bot's replies are cards and the user's messages keep
// the chat's bubble. The sheet is opaque, so the bubbles get no glass of their own.

/** The share of the content width a bot bubble may take; the user's bubble takes 85%. */
export const BOT_BUBBLE_WIDTH_RATIO = 0.92;
// px-3.5 and the emotion dot's size-5 button with gap-1, in the app's 14px rem.
const BOT_BUBBLE_PADDING_X = 3.5 * 3.5;
const BOT_BUBBLE_DOT_SLOT = 5 * 3.5 + 3.5;
const BOT_BUBBLE_BORDER = 1;

/** The width the bubble leaves its Markdown, so images and tables fit inside it. */
export function botBubbleContentWidth(maxWidth: number, hasDot: boolean): number {
  return Math.max(
    120,
    maxWidth -
      BOT_BUBBLE_PADDING_X * 2 -
      BOT_BUBBLE_BORDER * 2 -
      (hasDot ? BOT_BUBBLE_DOT_SLOT : 0),
  );
}

type BotBubbleTone = "reply" | "update" | "failure" | "limit";

const TONE_CLASS: Readonly<Record<BotBubbleTone, string>> = {
  reply: "rounded-[20px] border border-border bg-card px-3.5 py-2",
  // A mid-turn update is a dashed outline without a fill, so the final reply below it stands out.
  update: "rounded-[20px] border border-dashed border-border px-3.5 py-1.5",
  failure: "rounded-[16px] border border-danger-border bg-danger px-2 py-0.5",
  // A usage limit is a warning in the work log too, not a failure.
  limit: "rounded-[16px] border border-warning-border bg-warning px-2 py-0.5",
};

// Android draws no box shadow here, as elsewhere in the app; the card's border holds its edge.
const REPLY_SHADOW =
  Platform.OS === "ios"
    ? {
        boxShadow: [{ offsetX: 0, offsetY: 2, blurRadius: 8, color: "rgba(0, 0, 0, 0.06)" }],
      }
    : undefined;

export function BotBubble(props: {
  readonly tone: BotBubbleTone;
  readonly maxWidth: number;
  /**
   * Gives the bubble its full width. Android does not lay out again what a max width clamps, so a
   * table or a code block, and rows that fill their parent, need a definite width.
   */
  readonly wide?: boolean;
  readonly botMessage?: BotSentMessageMeta | undefined;
  readonly children: ReactNode;
}) {
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const { botMessage } = props;
  return (
    <View
      className={cn("self-start", TONE_CLASS[props.tone])}
      style={[
        { maxWidth: props.maxWidth },
        props.wide ? { width: props.maxWidth } : null,
        props.tone === "reply" ? REPLY_SHADOW : null,
      ]}
    >
      <View className="flex-row items-start gap-1">
        {botMessage ? (
          <BotEmotionDotButton
            className="mt-px"
            meta={botMessage}
            expanded={inspectorOpen}
            onToggle={() => setInspectorOpen((open) => !open)}
          />
        ) : null}
        <View className={cn("min-w-0 shrink", props.wide && "flex-1")}>
          <View className={props.tone === "update" ? "opacity-75" : undefined}>
            {props.children}
          </View>
          {botMessage && inspectorOpen ? <BotEmotionInspector meta={botMessage} /> : null}
        </View>
      </View>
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

const NO_STREAMING_TEXT = Atom.make<string | null>(null);
// The desktop's working bubble: a highlight steps across three dots, one step every 400ms.
const WORKING_DOTS = [0, 1, 2] as const;
const WORKING_STEP_MS = 400;

/**
 * The bot's working row as a small bubble: three stepping dots and what the run is doing. It reads
 * the same live line as `ThreadThinkingRow`.
 */
export function BotWorkingBubble(props: {
  readonly detailRef?: ScopedThreadRef | null | undefined;
  readonly maxWidth: number;
  readonly label?: string | undefined;
  readonly providerStartingLabel?: string | undefined;
  readonly streamingSource?: ThreadFeedStreamingTextSource | undefined;
}) {
  const gt = useGT();
  const liveText = useAtomValue(
    props.detailRef != null && props.streamingSource !== undefined
      ? props.streamingSource.type === "reasoning"
        ? environmentThreadDetails.reasoningTextAtom(props.detailRef, props.streamingSource.itemId)
        : environmentThreadDetails.assistantMessageTextAtom(
            props.detailRef,
            props.streamingSource.itemId,
          )
      : NO_STREAMING_TEXT,
  );
  const liveLabel = liveText !== null ? formatLiveThoughtPreview(liveText) || undefined : undefined;
  const label = props.providerStartingLabel ?? liveLabel ?? props.label ?? gt`Thinking`;
  return (
    <View
      accessible
      accessibilityLabel={label}
      className="mb-2 min-h-9 flex-row items-center gap-2.5 self-start rounded-full border border-border bg-card pl-3.5 pr-4"
      style={[{ maxWidth: props.maxWidth }, REPLY_SHADOW]}
    >
      <WorkingDots />
      <Text numberOfLines={1} className="shrink text-sm text-foreground-muted">
        {label}
      </Text>
    </View>
  );
}

function WorkingDots() {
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
