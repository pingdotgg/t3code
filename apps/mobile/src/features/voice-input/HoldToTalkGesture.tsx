import type { VoiceInputPhase } from "@t3tools/client-runtime/voice-input";
import * as Haptics from "expo-haptics";
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  Extrapolation,
  FadeIn,
  FadeOut,
  interpolate,
  ReduceMotion,
  runOnJS,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
  type SharedValue,
} from "react-native-reanimated";

import { SymbolView } from "../../components/ui/AppSymbol";
import {
  HOLD_TO_TALK_LOCK_TRANSLATION_Y,
  HOLD_TO_TALK_THRESHOLD_MS,
  INITIAL_HOLD_TO_TALK_STATE,
  transitionHoldToTalk,
  type HoldToTalkEvent,
  type HoldToTalkMode,
  type HoldToTalkState,
} from "./holdToTalkMachine";

const SPRING_CONFIG = { damping: 20, stiffness: 320 } as const;
const FADE_IN = FadeIn.duration(140).reduceMotion(ReduceMotion.System);
const FADE_OUT = FadeOut.duration(120).reduceMotion(ReduceMotion.System);

function triggerHaptic(kind: "start" | "lock" | "cancel"): void {
  if (kind === "cancel") {
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => {});
    return;
  }
  void Haptics.impactAsync(
    kind === "lock" ? Haptics.ImpactFeedbackStyle.Medium : Haptics.ImpactFeedbackStyle.Light,
  ).catch(() => {});
}

/** Shared by the mic button and the lock pill, which sits outside the composer's clipped surface. */
export type HoldToTalk = {
  readonly mode: HoldToTalkMode;
  readonly setMode: (mode: HoldToTalkMode) => void;
  readonly dragY: SharedValue<number>;
};

export function useHoldToTalk(): HoldToTalk {
  const [mode, setMode] = useState<HoldToTalkMode>("idle");
  const dragY = useSharedValue(0);
  return { mode, setMode, dragY };
}

/**
 * Hold the mic to record and let go to finish; slide up to lock, left to cancel.
 * A quick tap keeps the usual tap-to-dictate flow.
 */
export function HoldToTalkGesture(props: {
  readonly holdToTalk: HoldToTalk;
  readonly phase: VoiceInputPhase;
  /** Whether a new hold may start now. A hold in progress keeps the gesture alive regardless. */
  readonly canStart: boolean;
  readonly onStart: () => void;
  readonly onFinishHold: () => void;
  readonly onCancel: () => void;
  readonly children: ReactNode;
}) {
  const { holdToTalk } = props;
  const reducedMotion = useReducedMotion();
  const stateRef = useRef<HoldToTalkState>(INITIAL_HOLD_TO_TALK_STATE);
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearHoldTimer = () => {
    if (holdTimerRef.current !== null) clearTimeout(holdTimerRef.current);
    holdTimerRef.current = null;
  };

  const applyEvent = useEffectEvent((event: HoldToTalkEvent) => {
    const previousMode = stateRef.current.mode;
    const result = transitionHoldToTalk(stateRef.current, event);
    stateRef.current = result.state;
    if (result.state.mode !== previousMode) holdToTalk.setMode(result.state.mode);
    if (result.state.mode !== "pressed") clearHoldTimer();
    if (result.state.mode !== "holding") {
      holdToTalk.dragY.set(reducedMotion ? 0 : withSpring(0, SPRING_CONFIG));
    }
    switch (result.effect) {
      case "lock":
        triggerHaptic("lock");
        break;
      case "cancel":
        triggerHaptic("cancel");
        props.onCancel();
        break;
      case "finish-hold":
        props.onFinishHold();
        break;
      case "keep-tap-dictation":
      case "none":
        break;
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the external voice session ending into the gesture's state
  useEffect(() => {
    if (props.phase === "idle" || props.phase === "error") applyEvent({ type: "session-ended" });
  }, [props.phase]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears a pending hold timer on unmount
  useEffect(
    () => () => {
      if (holdTimerRef.current !== null) clearTimeout(holdTimerRef.current);
    },
    [],
  );

  const handleBegin = useEffectEvent(() => {
    if (!props.canStart) return;
    applyEvent({ type: "press-start", atMs: Date.now() });
    props.onStart();
    clearHoldTimer();
    holdTimerRef.current = setTimeout(() => {
      holdTimerRef.current = null;
      if (stateRef.current.mode !== "pressed") return;
      triggerHaptic("start");
      applyEvent({ type: "hold-timer", atMs: Date.now() });
    }, HOLD_TO_TALK_THRESHOLD_MS);
  });

  const handleMove = useEffectEvent((translationX: number, translationY: number) => {
    applyEvent({ type: "move", translationX, translationY, atMs: Date.now() });
  });

  const handleEnd = useEffectEvent((interrupted: boolean) => {
    applyEvent(interrupted ? { type: "interrupt" } : { type: "release", atMs: Date.now() });
  });

  const holding = holdToTalk.mode === "pressed" || holdToTalk.mode === "holding";
  const { dragY } = holdToTalk;
  // oxlint-disable-next-line react/capitalized-calls -- Gesture.Pan is a gesture factory, not a React component.
  const pan = Gesture.Pan()
    // Off once locked or idle so the same button's Stop tap reaches the Pressable.
    .enabled(props.canStart || holding)
    .minDistance(0)
    .maxPointers(1)
    .shouldCancelWhenOutside(false)
    .onBegin(() => {
      runOnJS(handleBegin)();
    })
    .onUpdate((event) => {
      dragY.set(Math.min(0, Math.max(HOLD_TO_TALK_LOCK_TRANSLATION_Y, event.translationY)));
      runOnJS(handleMove)(event.translationX, event.translationY);
    })
    .onEnd(() => {
      runOnJS(handleEnd)(false);
    })
    .onFinalize((_, success) => {
      if (!success) runOnJS(handleEnd)(true);
    });

  const showHolding =
    holdToTalk.mode === "holding" && (props.phase === "preparing" || props.phase === "recording");

  return (
    <GestureDetector gesture={pan}>
      <View className="shrink-0">
        {props.children}
        {showHolding ? (
          <Animated.View
            pointerEvents="none"
            entering={reducedMotion ? undefined : FADE_IN}
            exiting={reducedMotion ? undefined : FADE_OUT}
            className="absolute inset-0 items-center justify-center"
          >
            <View className="size-[40px] items-center justify-center rounded-full bg-primary">
              <SymbolView
                name="mic"
                size={20}
                weight="semibold"
                tintColorClassName="accent-primary-foreground"
                type="monochrome"
              />
            </View>
          </Animated.View>
        ) : null}
      </View>
    </GestureDetector>
  );
}

/** The lock target above the mic while holding; it grows as the finger slides toward it. */
export function HoldToTalkLockPill(props: {
  readonly holdToTalk: HoldToTalk;
  readonly bottomOffset: number;
  readonly endOffset: number;
}) {
  const reducedMotion = useReducedMotion();
  const { dragY } = props.holdToTalk;
  const lockStyle = useAnimatedStyle(() => {
    const progress = interpolate(
      dragY.value,
      [0, HOLD_TO_TALK_LOCK_TRANSLATION_Y],
      [0, 1],
      Extrapolation.CLAMP,
    );
    return {
      transform: [{ translateY: progress * -10 }, { scale: 1 + progress * 0.12 }],
    };
  });
  if (props.holdToTalk.mode !== "holding") return null;
  return (
    <View pointerEvents="none" style={{ position: "relative", height: 0, overflow: "visible" }}>
      <Animated.View
        entering={reducedMotion ? undefined : FADE_IN}
        exiting={reducedMotion ? undefined : FADE_OUT}
        style={[
          { position: "absolute", bottom: props.bottomOffset + 58, end: props.endOffset + 4 },
          lockStyle,
        ]}
      >
        <View className="size-[36px] items-center justify-center rounded-full border border-border bg-card shadow-md shadow-black/40">
          <SymbolView
            name="lock"
            size={15}
            tintColorClassName="accent-foreground"
            type="monochrome"
          />
        </View>
      </Animated.View>
    </View>
  );
}
