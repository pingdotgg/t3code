import { useIsFocused } from "@react-navigation/native";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  BOT_ACTIVITY_TURN_ITEM_TAIL,
  findLatestActiveBotAssistantItemId,
  resolveBotAgentText,
  type BotTarget,
} from "@t3tools/client-runtime/state/bot";
import {
  formatWorkingDurationLabel,
  resolveThreadWorkingStartedAt,
  workingDurationShownMs,
} from "@t3tools/client-runtime/state/models";
import {
  resolveThreadListStatus,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useEffect, type ReactNode } from "react";
import {
  Platform,
  Pressable,
  Text as RNText,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  interpolate,
  LinearTransition,
  ReduceMotion,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withDelay,
  withRepeat,
  withSequence,
  withTiming,
} from "react-native-reanimated";

import { SymbolView } from "../../components/ui/AppSymbol";
import { botEmotionDotClassName } from "../threads/BotEmotionDot";
import { AppText as Text } from "../../components/ui/AppText";
import { usePaneRole } from "../../components/ui/Pane";
import { useAppActive } from "../../lib/appState";
import { cn } from "../../lib/cn";
import { useQuietThreadShell } from "../../state/entities";
import {
  useAssistantMessageText,
  useTimelineVisibleTurnItemsWithLiveReasoning,
} from "../../state/use-thread-detail";
import { useThreadQueuedCount } from "../threads/ThreadQueueControl";
import { threadRowStatusLabel } from "../threads/thread-list-items";
import { threadHasUnseenCompletion } from "../threads/threadList";
import { useVisibleSecondClock } from "../threads/use-visible-second-clock";
import { openBotSheet } from "./bot-navigation";

const CAPSULE_SHADOW: ViewStyle = {
  elevation: 5,
  shadowColor: "#000000",
  shadowOffset: { width: 0, height: 2 },
  shadowOpacity: 0.14,
  shadowRadius: 6,
};

const CAPSULE_LAYOUT = LinearTransition.duration(220)
  .easing(Easing.out(Easing.cubic))
  .reduceMotion(ReduceMotion.System);

const PRESS_IN_TIMING = {
  duration: 100,
  easing: Easing.out(Easing.cubic),
  reduceMotion: ReduceMotion.System,
};

const PRESS_OUT_TIMING = {
  duration: 200,
  easing: Easing.bezier(0.22, 1, 0.36, 1),
  reduceMotion: ReduceMotion.System,
};

// DM Sans has no tabular figures, so a ticking timer in it reflows the capsule every second.
const TABULAR_DURATION_STYLE = {
  fontFamily: Platform.OS === "ios" ? "System" : "sans-serif",
  fontWeight: "600",
  fontVariant: ["tabular-nums"],
} as const;

interface MobileBotCapsuleTone {
  readonly borderClassName: string;
  readonly auraBorderClassName: string | null;
  readonly staticRingClassName: string | null;
  readonly dotClassName: string;
  readonly dotMuted?: boolean;
  readonly pingClassName: string | null;
  readonly pressTintClassName: string;
}

function resolveMobileBotCapsuleTone(
  status: ThreadListStatus | "idle",
  unread: boolean,
): MobileBotCapsuleTone {
  switch (status) {
    case "working":
    case "preparing":
      return {
        borderClassName: "border-adaptive-sky-500-a25-400-a25",
        auraBorderClassName: "border-adaptive-sky-600-400",
        staticRingClassName: null,
        dotClassName: "bg-adaptive-sky-600-400",
        pingClassName: "bg-adaptive-sky-600-400",
        pressTintClassName: "bg-adaptive-sky-500-a10-400-a10",
      };
    case "approval":
      return {
        borderClassName: "border-warning-border",
        auraBorderClassName: "border-warning-foreground",
        staticRingClassName: null,
        dotClassName: "bg-warning-foreground",
        pingClassName: "bg-warning-foreground",
        pressTintClassName: "bg-adaptive-amber-500-a10-400-a10",
      };
    case "input":
      return {
        borderClassName: "border-border",
        auraBorderClassName: "border-adaptive-indigo-600-300",
        staticRingClassName: null,
        dotClassName: "bg-adaptive-indigo-600-300",
        pingClassName: "bg-adaptive-indigo-600-300",
        pressTintClassName: "bg-adaptive-indigo-500-a12-a16",
      };
    case "request":
      return {
        borderClassName: "border-adaptive-fuchsia-500-a50-300-a40",
        auraBorderClassName: "border-adaptive-fuchsia-600-300",
        staticRingClassName: null,
        dotClassName: "bg-adaptive-fuchsia-600-300",
        pingClassName: "bg-adaptive-fuchsia-600-300",
        pressTintClassName: "bg-adaptive-fuchsia-500-a50-300-a40",
      };
    case "failed":
      return {
        borderClassName: "border-danger-border",
        auraBorderClassName: null,
        staticRingClassName: null,
        dotClassName: "bg-danger-foreground",
        pingClassName: null,
        pressTintClassName: "bg-adaptive-rose-500-a12-a16",
      };
    case "limited":
      return {
        borderClassName: "border-warning-border",
        auraBorderClassName: null,
        staticRingClassName: null,
        dotClassName: "bg-warning-foreground",
        pingClassName: null,
        pressTintClassName: "bg-adaptive-amber-500-a10-400-a10",
      };
    case "ready":
      if (unread) {
        return {
          borderClassName: "border-border",
          auraBorderClassName: null,
          staticRingClassName: "border-adaptive-emerald-600-400",
          dotClassName: "bg-adaptive-emerald-600-400",
          pingClassName: null,
          pressTintClassName: "bg-adaptive-emerald-500-a12-a16",
        };
      }
      return {
        borderClassName: "border-border",
        auraBorderClassName: null,
        staticRingClassName: null,
        dotClassName: "bg-foreground-muted",
        dotMuted: true,
        pingClassName: null,
        pressTintClassName: "bg-adaptive-neutral-500-a10-a16",
      };
    default:
      return {
        borderClassName: "border-border",
        auraBorderClassName: null,
        staticRingClassName: null,
        dotClassName: "bg-foreground-muted",
        dotMuted: status === "idle",
        pingClassName: null,
        pressTintClassName: "bg-adaptive-neutral-500-a10-a16",
      };
  }
}

/**
 * Floating Dynamic Island capsule for the bot: stays a compact pill while idle, morphs to show
 * live agent-authored text and status animations while running or waiting on the user.
 */
export function BotFab(props: {
  readonly target: BotTarget;
  readonly size: number;
  readonly iconSize: number;
  readonly maxWidth?: number;
  readonly style: StyleProp<ViewStyle>;
}) {
  const gt = useGT();
  const m = useMessages();
  const ref = scopeThreadRef(props.target.environmentId, props.target.threadId);
  const shell = useQuietThreadShell(ref);
  const status = shell === null ? "ready" : resolveThreadListStatus(shell);
  const working = status === "working" || status === "preparing";
  const unread = shell !== null && status === "ready" && threadHasUnseenCompletion(shell);
  const capsuleHeight = Math.max(44, Math.min(props.size, 46));
  const iconSize = Math.min(18, Math.max(15, Math.round(props.iconSize * 0.72)));
  const onPress = () => openBotSheet(props.target);

  if (shell !== null && working) {
    return (
      <WorkingBotFab
        threadRef={ref}
        status={status}
        startedAt={resolveThreadWorkingStartedAt(shell)}
        height={capsuleHeight}
        iconSize={iconSize}
        maxWidth={props.maxWidth}
        style={props.style}
        onPress={onPress}
      />
    );
  }

  const statusLabel = threadRowStatusLabel(status, { goalActive: false, unread });
  const statusText = statusLabel && statusLabel.label !== null ? m(statusLabel.label) : null;
  const isIdle = statusText === null;
  const tone = resolveMobileBotCapsuleTone(isIdle ? "idle" : status, unread);

  return (
    <BotCapsuleFrame
      height={capsuleHeight}
      iconSize={iconSize}
      maxWidth={props.maxWidth}
      style={props.style}
      tone={tone}
      iconTintClassName={isIdle ? "accent-foreground-secondary" : "accent-foreground"}
      text={statusText ?? gt({ context: "name of the one ongoing assistant conversation" })`Bot`}
      textClassName={
        isIdle
          ? "font-t3-medium text-foreground-secondary"
          : cn("font-t3-semibold", statusLabel?.className ?? "text-foreground")
      }
      accessibilityLabel={gt`Open bot`}
      accessibilityValue={statusText ?? undefined}
      busy={false}
      onPress={onPress}
    />
  );
}

/** Mounted only while the bot works, so an idle FAB never opens the thread's detail stream. */
function WorkingBotFab(props: {
  readonly threadRef: ScopedThreadRef;
  readonly status: Extract<ThreadListStatus, "working" | "preparing">;
  readonly startedAt: string | null;
  readonly height: number;
  readonly iconSize: number;
  readonly maxWidth?: number;
  readonly style: StyleProp<ViewStyle>;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const turnItems = useTimelineVisibleTurnItemsWithLiveReasoning(props.threadRef);
  const tail = turnItems.slice(-BOT_ACTIVITY_TURN_ITEM_TAIL);
  const latestAssistantItemId = findLatestActiveBotAssistantItemId(tail);
  const liveAssistantText = useAssistantMessageText(props.threadRef, latestAssistantItemId);
  const queued = useThreadQueuedCount(props.threadRef);
  const { text, hasReasoning, emotion } = resolveBotAgentText(
    tail,
    latestAssistantItemId,
    liveAssistantText,
  );
  const fallbackText = hasReasoning
    ? gt`Thinking`
    : props.status === "preparing"
      ? gt({ context: "connection status" })`Connecting`
      : gt({ context: "thread status" })`Working`;
  const displayText = text ?? fallbackText;
  const baseTone = resolveMobileBotCapsuleTone(props.status, false);
  const emotionDot = emotion === null ? null : botEmotionDotClassName(emotion);
  const tone =
    emotionDot === null
      ? baseTone
      : { ...baseTone, dotClassName: emotionDot, pingClassName: emotionDot };

  const queuedLabel =
    queued > 0
      ? gt`${plural({ count: queued }, { other: part`${{ count: queued }} queued` })}`
      : null;

  return (
    <BotCapsuleFrame
      height={props.height}
      iconSize={props.iconSize}
      maxWidth={props.maxWidth}
      style={props.style}
      tone={tone}
      iconTintClassName="accent-foreground"
      text={displayText}
      textClassName={
        text === null ? "font-t3-medium text-foreground-muted" : "font-t3-medium text-foreground"
      }
      accessibilityLabel={gt`Open bot`}
      accessibilityValue={queuedLabel !== null ? `${displayText}, ${queuedLabel}` : displayText}
      busy
      onPress={props.onPress}
      trailing={
        <>
          {queued > 0 ? (
            <View className="shrink-0 rounded-full bg-adaptive-sky-500-a12-a16 px-1.5 py-0.5">
              <Text className="text-2xs font-t3-bold tabular-nums text-adaptive-sky-700-300">
                +{queued}
              </Text>
            </View>
          ) : null}
          {props.startedAt !== null ? (
            <BotFabDuration
              environmentId={props.threadRef.environmentId}
              startedAt={props.startedAt}
            />
          ) : null}
        </>
      }
    />
  );
}

function BotFabDuration(props: {
  readonly environmentId: EnvironmentId;
  readonly startedAt: string;
}) {
  const messages = useMessages();
  const startedAtMs = Date.parse(props.startedAt);
  const active = Number.isFinite(startedAtMs);
  const shownMs = useVisibleSecondClock(active, (nowMs) =>
    active ? workingDurationShownMs(toServerClock(props.environmentId, nowMs) - startedAtMs) : 0,
  );
  if (!active) return null;
  return (
    <Text className="shrink-0 text-2xs text-foreground-muted">
      <RNText style={TABULAR_DURATION_STYLE}>
        {formatWorkingDurationLabel(shownMs, messages)}
      </RNText>
    </Text>
  );
}

function BotCapsuleFrame(props: {
  readonly height: number;
  readonly iconSize: number;
  readonly maxWidth?: number;
  readonly style: StyleProp<ViewStyle>;
  readonly tone: MobileBotCapsuleTone;
  readonly iconTintClassName: string;
  readonly text: string;
  readonly textClassName: string;
  readonly trailing?: ReactNode;
  readonly accessibilityLabel: string;
  readonly accessibilityValue?: string;
  readonly busy: boolean;
  readonly onPress: () => void;
}) {
  const focused = useIsFocused();
  const inSidebar = usePaneRole() === "sidebar";
  const appActive = useAppActive();
  const reducedMotion = useReducedMotion();
  const animateStatus =
    (props.tone.auraBorderClassName !== null || props.tone.pingClassName !== null) &&
    (focused || inSidebar) &&
    appActive &&
    !reducedMotion;

  const pressProgress = useSharedValue(0);
  const auraOpacity = useSharedValue(props.tone.auraBorderClassName !== null ? 0.55 : 0);
  const pingProgress = useSharedValue(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives duty-cycled Reanimated status pulse and ping while visible
  useEffect(() => {
    if (!animateStatus) {
      cancelAnimation(auraOpacity);
      cancelAnimation(pingProgress);
      auraOpacity.set(props.tone.auraBorderClassName !== null ? 0.55 : 0);
      pingProgress.set(0);
      return;
    }
    auraOpacity.set(
      withRepeat(
        withSequence(
          withTiming(0.25, { duration: 400, easing: Easing.inOut(Easing.quad) }),
          withDelay(600, withTiming(0.75, { duration: 400, easing: Easing.inOut(Easing.quad) })),
          withDelay(600, withTiming(0.75, { duration: 1 })),
        ),
        -1,
      ),
    );
    pingProgress.set(
      withRepeat(
        withSequence(
          withTiming(0, { duration: 1 }),
          withTiming(1, { duration: 800, easing: Easing.out(Easing.quad) }),
          withDelay(1200, withTiming(1, { duration: 1 })),
        ),
        -1,
      ),
    );
    return () => {
      cancelAnimation(auraOpacity);
      cancelAnimation(pingProgress);
    };
  }, [animateStatus, auraOpacity, pingProgress, props.tone.auraBorderClassName]);

  const pressScaleStyle = useAnimatedStyle(() => ({
    transform: [{ scale: interpolate(pressProgress.value, [0, 1], [1, 0.96]) }],
  }));
  const pressTintStyle = useAnimatedStyle(() => ({
    opacity: pressProgress.value,
  }));
  const auraStyle = useAnimatedStyle(() => ({
    opacity: auraOpacity.value,
  }));
  const pingStyle = useAnimatedStyle(() => ({
    opacity: animateStatus ? interpolate(pingProgress.value, [0, 0.15, 1], [0.85, 0.75, 0]) : 0,
    transform: [{ scale: interpolate(pingProgress.value, [0, 1], [0.8, 2.2]) }],
  }));

  const radius = Math.round(props.height / 2);

  return (
    <Animated.View
      layout={CAPSULE_LAYOUT}
      pointerEvents="box-none"
      className="absolute"
      style={[
        props.style,
        props.maxWidth !== undefined ? { maxWidth: props.maxWidth } : null,
        pressScaleStyle,
      ]}
    >
      <View
        className={cn("border bg-card", props.tone.borderClassName)}
        style={[
          {
            height: props.height,
            borderRadius: radius,
            borderCurve: "continuous",
          },
          CAPSULE_SHADOW,
        ]}
      >
        {props.tone.staticRingClassName !== null ? (
          <View
            pointerEvents="none"
            className={cn("absolute -inset-px border", props.tone.staticRingClassName)}
            style={{ borderRadius: radius, borderCurve: "continuous", opacity: 0.45 }}
          />
        ) : null}
        {props.tone.auraBorderClassName !== null ? (
          <Animated.View
            pointerEvents="none"
            className={cn("absolute -inset-px border", props.tone.auraBorderClassName)}
            style={[{ borderRadius: radius, borderCurve: "continuous" }, auraStyle]}
          />
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={props.accessibilityLabel}
          accessibilityValue={
            props.accessibilityValue ? { text: props.accessibilityValue } : undefined
          }
          accessibilityState={{ busy: props.busy }}
          hitSlop={4}
          onPress={props.onPress}
          onPressIn={() => {
            pressProgress.set(withTiming(1, PRESS_IN_TIMING));
          }}
          onPressOut={() => {
            pressProgress.set(withTiming(0, PRESS_OUT_TIMING));
          }}
          android_ripple={{ foreground: true }}
          className="h-full flex-row items-center gap-2 overflow-hidden px-3.5"
          style={{ borderRadius: radius - 1 }}
        >
          <Animated.View
            pointerEvents="none"
            className={cn("absolute inset-0", props.tone.pressTintClassName)}
            style={pressTintStyle}
          />
          <View
            importantForAccessibility="no-hide-descendants"
            className="size-2 shrink-0 items-center justify-center"
          >
            {props.tone.pingClassName !== null ? (
              <Animated.View
                pointerEvents="none"
                className={cn("absolute size-2 rounded-full", props.tone.pingClassName)}
                style={pingStyle}
              />
            ) : null}
            <View
              className={cn("size-2 rounded-full", props.tone.dotClassName)}
              style={props.tone.dotMuted ? { opacity: 0.4 } : undefined}
            />
          </View>
          <SymbolView
            name="robot"
            size={props.iconSize}
            tintColorClassName={props.iconTintClassName}
          />
          <Text numberOfLines={1} className={cn("min-w-0 shrink text-sm", props.textClassName)}>
            {props.text}
          </Text>
          {props.trailing}
        </Pressable>
      </View>
    </Animated.View>
  );
}
