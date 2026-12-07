import * as Haptics from "expo-haptics";
import { useLayoutEffect, useRef, useState } from "react";
import { Platform, StyleSheet, Text, View } from "react-native";
import { useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import Animated, {
  interpolate,
  runOnJS,
  useAnimatedProps,
  useAnimatedReaction,
  useAnimatedStyle,
  useDerivedValue,
  useEvent,
  useSharedValue,
  withSpring,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";
import Svg, { Circle, Defs, LinearGradient, Path, Rect, Stop } from "react-native-svg";
import { useResolveClassNames } from "uniwind";

import { SymbolView, type AppSymbolName } from "./ui/AppSymbol";
import { SCROLL_PULL_DISTANCE_SCALE, type ScrollPullEvent } from "../native/T3ScrollPull";
import {
  PULL_HOLD_MS,
  PULL_SPEED_WINDOW_MS,
  PULL_THRESHOLD as THRESHOLD,
  isPullActionEnabled,
  isPullReady,
  pointPullAction,
  pullNeedleAngle,
  pullSlotAngle,
  samplePull,
  selectedPullAction,
  trackPull,
  type PullSamples,
} from "@t3tools/client-runtime/pull-action-wheel";

export type PullActionTone = "primary" | "success" | "warning" | "neutral";

export interface PullAction {
  readonly id: string;
  readonly icon: AppSymbolName;
  readonly label: string;
  readonly tone: PullActionTone;
  readonly enabled: boolean;
  readonly run: () => void;
}

const TONE_ON_FILL_CLASS = {
  primary: "accent-primary-foreground",
  success: "accent-screen",
  warning: "accent-screen",
  neutral: "accent-screen",
} satisfies Record<PullActionTone, string>;

const SETTLE = { duration: 180 };
const CHANGE = { duration: 120 };
const BOUNCE_BACK = { duration: 450, dampingRatio: 1 };

const HUB = 18;
const RADIUS = 80;
const BUTTON = 44;
const LABEL_WIDTH = 76;
const WHEEL_HEIGHT = 122;
const HUB_Y = WHEEL_HEIGHT - HUB / 2 - 2;
const NEEDLE = RADIUS - BUTTON / 2;
const RING_RADIUS = HUB / 2 - 1.5;
const RING_LENGTH = 2 * Math.PI * RING_RADIUS;
const SCRIM_SOLID = WHEEL_HEIGHT + 8;
const SCRIM_FADE = 48;

const AnimatedCircle = Animated.createAnimatedComponent(Circle);

export function pullEnabledMask(actions: ReadonlyArray<PullAction | null>) {
  return actions.reduce((mask, action, index) => (action?.enabled ? mask | (1 << index) : mask), 0);
}

const readyHaptic =
  Platform.OS === "android"
    ? () => void Haptics.performAndroidHapticsAsync(Haptics.AndroidHaptics.Confirm)
    : () => void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
const selectionHaptic =
  Platform.OS === "android"
    ? () => void Haptics.performAndroidHapticsAsync(Haptics.AndroidHaptics.Segment_Tick)
    : () => void Haptics.selectionAsync();

export function usePullActionWheel(
  actions: ReadonlyArray<PullAction | null>,
  defaultIndex: number,
) {
  const enabled = actions.some((action) => action !== null);
  const count = actions.length;
  const enabledMask = pullEnabledMask(actions);
  const choices = useDerivedValue(() => ({ count, defaultIndex, enabledMask }));
  const latestActions = useRef(actions);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a release on the UI thread calls back into the actions this commit rendered
  useLayoutEffect(() => {
    latestActions.current = actions;
  });
  const [runAction] = useState(() => (index: number) => {
    const action = latestActions.current[index];
    if (action?.enabled) action.run();
  });

  const distance = useSharedValue(0);
  const lift = useSharedValue(0);
  const crossedAt = useSharedValue<number | null>(null);
  const samples = useSharedValue<PullSamples>([]);
  const ready = useSharedValue(false);
  const watching = useSharedValue(false);
  const drag = useSharedValue<"idle" | "pulling" | "keyboard">("idle");
  const needle = useSharedValue(0);
  const pointed = useSharedValue(-1);
  const selected = useSharedValue(-1);
  const { progress: keyboard } = useReanimatedKeyboardAnimation();

  const steer = (dx: number, dy: number, tick: boolean) => {
    "worklet";
    const options = choices.get();
    needle.set(pullNeedleAngle(dx, dy, options.count, options.defaultIndex));
    const nextPointed = pointPullAction(dx, dy, pointed.get(), options.count, options.defaultIndex);
    pointed.set(nextPointed);
    const next = selectedPullAction(nextPointed, options.enabledMask);
    if (next === selected.get()) return;
    selected.set(next);
    if (tick && next >= 0) runOnJS(selectionHaptic)();
  };
  const reset = () => {
    "worklet";
    crossedAt.set(null);
    samples.set([]);
    ready.set(false);
    pointed.set(-1);
    selected.set(-1);
    steer(0, 0, false);
  };
  const settle = (now: number) => {
    "worklet";
    const next = isPullReady(crossedAt.get(), samples.get(), now);
    if (next === ready.get()) return next;
    ready.set(next);
    if (next && selected.get() >= 0) runOnJS(readyHaptic)();
    return next;
  };
  const watch = () => {
    "worklet";
    if (watching.get()) return;
    watching.set(true);
    const tick = () => {
      const since = crossedAt.get();
      const last = samples.get().at(-1);
      const now = Date.now();
      const live = drag.get() === "pulling" && since !== null;
      if (live) settle(now);
      const pending =
        live && (now < since + PULL_HOLD_MS || now < (last?.at ?? 0) + PULL_SPEED_WINDOW_MS);
      watching.set(pending);
      if (pending) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  };
  const pull = (next: number, dx: number, dy: number) => {
    "worklet";
    if (drag.get() === "idle") {
      reset();
      drag.set(keyboard.get() < 0.01 ? "pulling" : "keyboard");
    }
    lift.set(next);
    if (drag.get() !== "pulling") return;
    distance.set(next);
    const now = Date.now();
    samples.set(next > 0 ? samplePull(samples.get(), now, dy) : []);
    const nextCrossedAt = trackPull(crossedAt.get(), next, THRESHOLD, now);
    crossedAt.set(nextCrossedAt);
    steer(dx, dy, nextCrossedAt !== null);
    settle(now);
    if (nextCrossedAt !== null) watch();
  };
  const release = (released: boolean) => {
    "worklet";
    const index = selected.get();
    const run =
      released &&
      settle(Date.now()) &&
      index >= 0 &&
      isPullActionEnabled(choices.get().enabledMask, index);
    drag.set("idle");
    crossedAt.set(null);
    ready.set(false);
    distance.set(
      withTiming(0, SETTLE, (finished) => {
        "worklet";
        if (finished) reset();
      }),
    );
    if (lift.get() !== 0) lift.set(withSpring(0, BOUNCE_BACK));
    if (run) runOnJS(runAction)(index);
  };

  const pullEvents = useEvent<ScrollPullEvent>(
    (event) => {
      "worklet";
      if ("released" in event) release(event.released);
      else pull(event.distance * SCROLL_PULL_DISTANCE_SCALE, event.dx, event.dy);
    },
    ["onPull", "onPullEnd"],
  );

  return {
    lift,
    pullEvents: enabled ? pullEvents : undefined,
    wheel: enabled ? { actions, defaultIndex, distance, ready, needle, selected } : null,
  };
}

export type PullActionWheelState = NonNullable<ReturnType<typeof usePullActionWheel>["wheel"]>;

export const PULL_STAGE_HIDDEN = 0;
export const PULL_STAGE_EMERGING = 1;
export const PULL_STAGE_OPEN = 2;
const EMERGE_AT = 0.25;
const OPEN_AT = 0.6;

export function pullStage(distance: number) {
  "worklet";
  if (distance < THRESHOLD * EMERGE_AT) return PULL_STAGE_HIDDEN;
  return distance < THRESHOLD * OPEN_AT ? PULL_STAGE_EMERGING : PULL_STAGE_OPEN;
}

export function usePullWheelView(wheel: PullActionWheelState) {
  const { distance, ready, selected } = wheel;
  const [view, setView] = useState({
    stage: PULL_STAGE_HIDDEN,
    selected: -1,
    shown: wheel.defaultIndex,
    ready: false,
  });
  const show = (stage: number, picked: number, nextReady: boolean) =>
    setView((previous) => ({
      stage,
      selected: picked,
      shown: picked >= 0 ? picked : previous.shown,
      ready: nextReady,
    }));
  useAnimatedReaction(
    () => ({
      stage: pullStage(distance.get()),
      selected: selected.get(),
      ready: ready.get(),
    }),
    (next, previous) => {
      if (
        previous &&
        next.stage === previous.stage &&
        next.selected === previous.selected &&
        next.ready === previous.ready
      ) {
        return;
      }
      runOnJS(show)(next.stage, next.selected, next.ready);
    },
  );
  return view;
}

export type PullWheelView = ReturnType<typeof usePullWheelView>;

export function pullItemState(view: PullWheelView, action: PullAction, index: number) {
  const picked = view.stage === PULL_STAGE_OPEN && view.selected === index;
  return { picked, ready: picked && view.ready && action.enabled };
}

export function useToneColors(): Record<PullActionTone, string> {
  return {
    primary: String(useResolveClassNames("text-primary").color),
    success: String(useResolveClassNames("text-adaptive-emerald-600-400").color),
    warning: String(useResolveClassNames("text-warning-foreground").color),
    neutral: String(useResolveClassNames("text-foreground").color),
  };
}

export function useTonePalette(screenColor: string) {
  const tone = useToneColors();
  const primaryForeground = String(useResolveClassNames("text-primary-foreground").color);
  const onFill: Record<PullActionTone, string> = {
    primary: primaryForeground,
    success: screenColor,
    warning: screenColor,
    neutral: screenColor,
  };
  return { tone, onFill };
}

export type TonePalette = ReturnType<typeof useTonePalette>;

function slot(index: number, count: number) {
  const angle = (pullSlotAngle(index, count) * Math.PI) / 180;
  return { x: RADIUS * Math.sin(angle), y: HUB_Y - RADIUS * Math.cos(angle) };
}

function wheelGeometry(count: number) {
  const halfWidth = Math.max(Math.abs(slot(0, count).x) + LABEL_WIDTH / 2, BUTTON);
  const arcAngle = ((Math.abs(pullSlotAngle(0, count)) + 16) * Math.PI) / 180;
  const arcX = RADIUS * Math.sin(arcAngle);
  const arcY = HUB_Y - RADIUS * Math.cos(arcAngle);
  return {
    halfWidth,
    width: halfWidth * 2,
    arc: `M ${halfWidth - arcX} ${arcY} A ${RADIUS} ${RADIUS} 0 0 1 ${halfWidth + arcX} ${arcY}`,
  };
}

export function PullActionScrim(props: {
  readonly distance: SharedValue<number>;
  readonly bottom: number;
  readonly screenColor: string;
  readonly opacity: number;
}) {
  const { distance, opacity } = props;
  const scrimStyle = useAnimatedStyle(() => ({
    opacity:
      opacity * interpolate(distance.get(), [THRESHOLD * 0.2, THRESHOLD * 0.7], [0, 1], "clamp"),
  }));
  return (
    <Animated.View
      pointerEvents="none"
      className="absolute inset-x-0 bottom-0"
      style={[{ height: props.bottom + SCRIM_SOLID + SCRIM_FADE }, scrimStyle]}
    >
      <Svg width="100%" height="100%">
        <Defs>
          <LinearGradient id="pull-action-wheel-scrim" x1="0%" x2="0%" y1="0%" y2="100%">
            <Stop offset="0%" stopColor={props.screenColor} stopOpacity={0} />
            <Stop
              offset={SCRIM_FADE / (props.bottom + SCRIM_SOLID + SCRIM_FADE)}
              stopColor={props.screenColor}
              stopOpacity={1}
            />
          </LinearGradient>
        </Defs>
        <Rect width="100%" height="100%" fill="url(#pull-action-wheel-scrim)" />
      </Svg>
    </Animated.View>
  );
}

export function PullActionWheel(props: {
  readonly wheel: PullActionWheelState;
  readonly bottom: number;
  readonly screenColor: string;
}) {
  const { actions, distance, ready, needle, selected } = props.wheel;
  const count = actions.length;
  const toneColors = useToneColors();
  const mutedColor = String(useResolveClassNames("text-border").color);
  const colors = actions.map((action) => (action ? toneColors[action.tone] : mutedColor));
  const { halfWidth, width, arc } = wheelGeometry(count);

  const appearStyle = useAnimatedStyle(() => {
    const value = distance.get();
    return {
      opacity: interpolate(value, [THRESHOLD * 0.2, THRESHOLD * 0.7], [0, 1], "clamp"),
      transform: [
        { translateY: interpolate(value, [0, THRESHOLD], [24, 0], "clamp") },
        { scale: interpolate(value, [0, THRESHOLD], [0.85, 1], "clamp") },
      ],
    };
  });
  const needleStyle = useAnimatedStyle(() => ({
    backgroundColor: colors[selected.get()] ?? mutedColor,
    transform: [{ rotate: `${needle.get()}deg` }],
  }));
  const ringProps = useAnimatedProps(() => ({
    stroke: colors[selected.get()] ?? mutedColor,
    strokeDashoffset: RING_LENGTH * (1 - Math.min(distance.get() / THRESHOLD, 1)),
  }));
  const hubDotStyle = useAnimatedStyle(() => ({
    backgroundColor: colors[selected.get()] ?? mutedColor,
    opacity: withTiming(!ready.get() || selected.get() < 0 ? 0 : 1, CHANGE),
  }));

  return (
    <>
      <PullActionScrim
        distance={distance}
        bottom={props.bottom}
        screenColor={props.screenColor}
        opacity={1}
      />
      <Animated.View
        pointerEvents="none"
        importantForAccessibility="no-hide-descendants"
        accessibilityElementsHidden
        className="absolute inset-x-0 items-center"
        style={[{ bottom: props.bottom }, appearStyle]}
      >
        <View style={{ height: WHEEL_HEIGHT, width }}>
          <Svg width={width} height={WHEEL_HEIGHT} style={StyleSheet.absoluteFill}>
            <Path d={arc} fill="none" stroke={mutedColor} strokeWidth={1.5} strokeDasharray="3 5" />
          </Svg>
          <Animated.View
            style={[
              {
                position: "absolute",
                left: halfWidth - 1,
                top: HUB_Y - NEEDLE,
                width: 2,
                height: NEEDLE,
                borderRadius: 1,
                transformOrigin: "50% 100%",
              },
              needleStyle,
            ]}
          />
          {actions.map((action, index) => {
            if (action === null) return null;
            const { x, y } = slot(index, count);
            return (
              <WheelButton
                key={action.id}
                action={action}
                index={index}
                color={colors[index] ?? mutedColor}
                labelBackground={props.screenColor}
                left={halfWidth + x}
                top={y}
                ready={ready}
                selected={selected}
              />
            );
          })}
          <View
            className="absolute items-center justify-center rounded-full bg-card"
            style={{ left: halfWidth - HUB / 2, top: HUB_Y - HUB / 2, width: HUB, height: HUB }}
          >
            <Animated.View className="size-2 rounded-full" style={hubDotStyle} />
            <Svg width={HUB} height={HUB} style={StyleSheet.absoluteFill}>
              <Circle
                cx={HUB / 2}
                cy={HUB / 2}
                r={RING_RADIUS}
                fill="none"
                stroke={mutedColor}
                strokeWidth={2.5}
              />
              <AnimatedCircle
                cx={HUB / 2}
                cy={HUB / 2}
                r={RING_RADIUS}
                fill="none"
                strokeWidth={2.5}
                strokeDasharray={RING_LENGTH}
                strokeLinecap="round"
                rotation={-90}
                origin={`${HUB / 2}, ${HUB / 2}`}
                animatedProps={ringProps}
              />
            </Svg>
          </View>
        </View>
      </Animated.View>
    </>
  );
}

function WheelButton(props: {
  readonly action: PullAction;
  readonly index: number;
  readonly color: string;
  readonly labelBackground: string;
  readonly left: number;
  readonly top: number;
  readonly ready: SharedValue<boolean>;
  readonly selected: SharedValue<number>;
}) {
  const { index, ready, selected } = props;
  const buttonStyle = useAnimatedStyle(() => ({
    transform: [
      {
        scale: withTiming(selected.get() !== index ? 1 : ready.get() ? 1.2 : 1.08, CHANGE),
      },
    ],
  }));
  const fillStyle = useAnimatedStyle(() => ({
    opacity: withTiming(selected.get() !== index ? 0 : ready.get() ? 1 : 0.2, CHANGE),
  }));
  const mutedIconStyle = useAnimatedStyle(() => ({
    opacity: withTiming(selected.get() === index ? 0 : 1, CHANGE),
  }));
  const toneIconStyle = useAnimatedStyle(() => ({
    opacity: withTiming(selected.get() === index && !ready.get() ? 1 : 0, CHANGE),
  }));
  const onFillIconStyle = useAnimatedStyle(() => ({
    opacity: withTiming(selected.get() === index && ready.get() ? 1 : 0, CHANGE),
  }));
  const labelStyle = useAnimatedStyle(() => ({
    opacity: withTiming(selected.get() === index ? 1 : 0.6, CHANGE),
  }));
  const icon = (
    className: string | undefined,
    style: ReturnType<typeof useAnimatedStyle>,
    tintColor?: string,
  ) => (
    <Animated.View className="items-center justify-center" style={[StyleSheet.absoluteFill, style]}>
      <SymbolView
        name={props.action.icon}
        size={18}
        tintColor={tintColor}
        tintColorClassName={className}
        type="monochrome"
      />
    </Animated.View>
  );
  return (
    <View
      className="absolute items-center"
      style={{
        left: props.left - LABEL_WIDTH / 2,
        top: props.top - BUTTON / 2,
        width: LABEL_WIDTH,
        opacity: props.action.enabled ? 1 : 0.35,
      }}
    >
      <Animated.View
        className="overflow-hidden rounded-full border border-border bg-card"
        style={[{ width: BUTTON, height: BUTTON }, buttonStyle]}
      >
        <Animated.View
          style={[StyleSheet.absoluteFill, { backgroundColor: props.color }, fillStyle]}
        />
        {icon("accent-icon-muted", mutedIconStyle)}
        {icon(undefined, toneIconStyle, props.color)}
        {icon(TONE_ON_FILL_CLASS[props.action.tone], onFillIconStyle)}
      </Animated.View>
      <Animated.View
        className="mt-1 rounded px-1"
        style={[{ backgroundColor: props.labelBackground }, labelStyle]}
      >
        <Text className="text-center text-[11px] font-t3-medium text-foreground" numberOfLines={1}>
          {props.action.label}
        </Text>
      </Animated.View>
    </View>
  );
}
