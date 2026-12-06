import * as Haptics from "expo-haptics";
import { useGT } from "gt-react-native";
import { useLayoutEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import {
  GestureDetector,
  useCompetingGestures,
  usePanGesture,
  useTapGesture,
} from "react-native-gesture-handler";
import Animated, {
  FadeIn,
  runOnJS,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
  type EntryExitAnimationFunction,
} from "react-native-reanimated";

import { ModelBrandIcon } from "../../components/ModelBrandIcon";
import { AppText as Text } from "../../components/ui/AppText";
import { GlassSurface } from "../../components/ui/GlassSurface";
import { useHardwareKeyboardCommand } from "../keyboard/hardwareKeyboardCommands";
import { MOBILE_MOTION } from "../../lib/designTokens";
import { acquirePhoneDrawerSwipeBlock } from "../layout/workspace/phone-workspace-drawer-context";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { presetStopForPosition } from "./model-preset-switcher";

const THUMB_SIZE = 40;
const DOT_SIZE = 7;
const TRACK_PADDING = 8;
const STOP_SPACING = 48;
const TRACK_HEIGHT = THUMB_SIZE + TRACK_PADDING * 2;
const DRAG_DISTANCE = 5;
const DRAG_THUMB_SCALE = 1.08;
const SNAP_SPRING = { damping: 20, stiffness: 260, mass: 0.7 } as const;
const PRESENT_SPRING = { damping: 18, stiffness: 240, mass: 0.8 } as const;
const LABEL_ENTERING = FadeIn.duration(MOBILE_MOTION.adjust);

const railEntering: EntryExitAnimationFunction = () => {
  "worklet";
  return {
    initialValues: { opacity: 0, transform: [{ translateY: 18 }, { scale: 0.9 }] },
    animations: {
      opacity: withTiming(1, { duration: MOBILE_MOTION.adjust }),
      transform: [
        { translateY: withSpring(0, PRESENT_SPRING) },
        { scale: withSpring(1, PRESENT_SPRING) },
      ],
    },
  };
};

const railExiting: EntryExitAnimationFunction = () => {
  "worklet";
  return {
    initialValues: { opacity: 1, transform: [{ translateY: 0 }, { scale: 1 }] },
    animations: {
      opacity: withTiming(0, { duration: MOBILE_MOTION.exit }),
      transform: [
        { translateY: withTiming(12, { duration: MOBILE_MOTION.exit }) },
        { scale: withTiming(0.94, { duration: MOBILE_MOTION.exit }) },
      ],
    },
  };
};
const RAIL_KEYBOARD_COMMANDS = [
  "paletteNext",
  "palettePrevious",
  "paletteDismiss",
  "modelPresetConfirm",
  "back",
] as const;

interface ModelPresetDisplay {
  readonly label: string;
  readonly effort: string;
  readonly model: string;
  readonly driver: string | undefined;
  readonly iconUrl: string | undefined;
  readonly accentColor: string | undefined;
}

export interface ModelPresetChoice {
  readonly id: string;
  readonly selectionKey: string;
}

interface ModelPresetStop extends ModelPresetDisplay, ModelPresetChoice {
  readonly available: boolean;
}

export interface ModelPresetRailHandle {
  readonly confirm: () => void;
  readonly cancel: () => void;
}

/** Positions the Android portal from the host top to the composer bottom so touches above a collapsed composer stay inside parent bounds. */
export function resolveAndroidPresetRailBounds(frame: {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}) {
  return {
    left: frame.x,
    width: frame.width,
    height: Math.max(0, frame.y + frame.height),
  };
}

export function ModelPresetRail(props: {
  readonly registerActions: (actions: ModelPresetRailHandle | null) => void;
  readonly activeModel: ModelPresetDisplay;
  readonly currentPresetId: string | undefined;
  readonly stops: ReadonlyArray<ModelPresetStop>;
  readonly onApply: (choice: ModelPresetChoice) => void;
  readonly onDismiss: () => void;
  readonly onOpenSettings?: () => void;
}) {
  const gt = useGT();
  const { stops } = props;
  const { themeVariables: theme } = useAppearancePreferences();
  const session = useRef<{
    preview: ModelPresetChoice | null;
    lastAvailable: ModelPresetChoice | null;
    closed: boolean;
  }>({ preview: null, lastAvailable: null, closed: false });
  const [preview, setPreview] = useState<ModelPresetChoice | null>(null);
  const previewIndex = stops.findIndex((stop) =>
    preview
      ? stop.id === preview.id && stop.selectionKey === preview.selectionKey
      : stop.id === props.currentPresetId,
  );
  const previewStop = stops[previewIndex];
  const count = stops.length;
  const trackWidth = THUMB_SIZE + (Math.max(2, count) - 1) * STOP_SPACING + 2 * TRACK_PADDING;
  const width = useSharedValue(0);
  const gestureIndex = useSharedValue(-1);
  const dragging = useSharedValue(false);
  const dragX = useSharedValue(0);
  const reducedMotion = useReducedMotion();

  const previewStopById = (id: string, selectionKey: string) => {
    const state = session.current;
    const stop = stops.find(
      (candidate) => candidate.id === id && candidate.selectionKey === selectionKey,
    );
    if (state.closed || !stop) return;
    if (state.preview?.id === id && state.preview.selectionKey === selectionKey) {
      if (stop.available) state.lastAvailable = state.preview;
      return;
    }
    if (id !== (state.preview?.id ?? props.currentPresetId)) void Haptics.selectionAsync();
    const choice = { id, selectionKey };
    state.preview = choice;
    if (stop.available) state.lastAvailable = choice;
    setPreview(choice);
  };

  const close = (apply: boolean) => {
    const state = session.current;
    if (state.closed) return;
    state.closed = true;
    const choice = state.lastAvailable;
    if (
      apply &&
      choice &&
      stops.some(
        (stop) =>
          stop.available && stop.id === choice.id && stop.selectionKey === choice.selectionKey,
      )
    ) {
      props.onApply(choice);
    }
    props.onDismiss();
  };
  const confirm = () => close(true);
  const cancel = () => close(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- routes the screen's outside taps to the latest validated rail preview
  useLayoutEffect(() => {
    props.registerActions({ confirm, cancel });
    return () => props.registerActions(null);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- disables the phone drawer swipe while the model slider is open
  useLayoutEffect(() => acquirePhoneDrawerSwipeBlock(), []);

  const updateStop = (x: number) => {
    "worklet";
    const trackWidth = width.get();
    if (trackWidth <= 0) return;
    dragX.set(Math.max(0, Math.min(trackWidth - THUMB_SIZE, x - TRACK_PADDING - THUMB_SIZE / 2)));
    const next = presetStopForPosition(x - TRACK_PADDING, trackWidth, count, THUMB_SIZE);
    if (next !== gestureIndex.get()) {
      gestureIndex.set(next);
      const stop = stops[next];
      if (stop) runOnJS(previewStopById)(stop.id, stop.selectionKey);
    }
  };
  const pan = usePanGesture({
    minDistance: DRAG_DISTANCE,
    maxPointers: 1,
    shouldCancelWhenOutside: false,
    onActivate: (event) => {
      gestureIndex.set(-1);
      updateStop(event.x);
      dragging.set(true);
    },
    onUpdate: (event) => updateStop(event.x),
    onDeactivate: (event) => {
      if (!event.canceled) updateStop(event.x);
      dragging.set(false);
    },
  });
  const tap = useTapGesture({
    maxDistance: DRAG_DISTANCE,
    onDeactivate: (event) => {
      if (event.canceled) return;
      gestureIndex.set(-1);
      updateStop(event.x);
    },
  });
  const gesture = useCompetingGestures(pan, tap);
  const position = count < 2 ? 0.5 : Math.max(0, previewIndex) / (count - 1);
  // While dragging the thumb follows the finger; on release it springs to the chosen stop.
  const settle = (value: number) => {
    "worklet";
    return reducedMotion ? value : withSpring(value, SNAP_SPRING);
  };
  const thumbStyle = useAnimatedStyle(() => {
    const offset = position * Math.max(0, width.get() - THUMB_SIZE);
    return {
      opacity: previewIndex < 0 || width.get() === 0 ? 0 : 1,
      transform: [{ translateX: dragging.get() ? dragX.get() : settle(offset) }],
    };
  });
  const thumbPressStyle = useAnimatedStyle(() => ({
    transform: [
      { scale: withSpring(dragging.get() && !reducedMotion ? DRAG_THUMB_SCALE : 1, SNAP_SPRING) },
    ],
  }));
  const fillStyle = useAnimatedStyle(() => {
    const trackWidth = width.get();
    if (previewIndex < 0 || trackWidth <= 0) return { width: 0 };
    const thumbWidth = Math.min(THUMB_SIZE, trackWidth);
    if (dragging.get()) return { width: thumbWidth + dragX.get() };
    return { width: settle(thumbWidth + position * (trackWidth - thumbWidth)) };
  });
  const step = (delta: number) => {
    const choice = session.current.preview;
    const index = choice
      ? stops.findIndex(
          (stop) => stop.id === choice.id && stop.selectionKey === choice.selectionKey,
        )
      : previewIndex;
    const next = Math.max(0, Math.min(count - 1, index + delta));
    const stop = stops[next];
    if (stop) previewStopById(stop.id, stop.selectionKey);
  };
  useHardwareKeyboardCommand(RAIL_KEYBOARD_COMMANDS, (command) => {
    if (command === "paletteNext" || command === "palettePrevious") {
      if (count === 0) return false;
      step(command === "paletteNext" ? 1 : -1);
    } else if (command === "modelPresetConfirm") {
      confirm();
    } else {
      cancel();
    }
    return true;
  });

  const model = previewStop ?? props.activeModel;
  const detail = previewStop?.available === false ? gt`Unavailable` : model.effort;
  const accent = model.accentColor ?? theme["--color-update-foreground"];
  const fillColorStyle = useAnimatedStyle(() => ({
    backgroundColor: reducedMotion
      ? accent
      : withTiming(accent, { duration: MOBILE_MOTION.adjust }),
  }));
  const accessibilityText = detail ? `${model.label}, ${detail}` : model.label;

  return (
    <Animated.View
      accessibilityViewIsModal
      onAccessibilityEscape={cancel}
      entering={reducedMotion ? FadeIn.duration(MOBILE_MOTION.adjust) : railEntering}
      exiting={reducedMotion ? undefined : railExiting}
      pointerEvents="box-none"
      className="w-full max-w-[440px] gap-3 self-center"
    >
      <View
        pointerEvents="none"
        accessible={count === 0}
        accessibilityLabel={count === 0 ? accessibilityText : undefined}
        accessibilityElementsHidden={count > 0}
        importantForAccessibility={count > 0 ? "no-hide-descendants" : "auto"}
        className="min-h-8 items-center justify-center px-4"
      >
        <Animated.View
          key={previewStop ? `${previewStop.id}:${previewStop.selectionKey}` : "active"}
          entering={reducedMotion ? undefined : LABEL_ENTERING}
          className="max-w-full flex-row items-center gap-2"
        >
          {model.driver ? (
            <ModelBrandIcon
              model={model.model}
              driver={model.driver}
              iconUrl={model.iconUrl}
              size={18}
            />
          ) : null}
          <Text
            textRole="title"
            className="shrink font-t3-semibold text-foreground"
            numberOfLines={1}
          >
            {model.label}
          </Text>
          {detail ? (
            <Text
              textRole="title"
              className="shrink"
              numberOfLines={1}
              style={{
                color:
                  previewStop?.available === false ? theme["--color-foreground-muted"] : accent,
              }}
            >
              {detail}
            </Text>
          ) : null}
        </Animated.View>
      </View>

      {count > 0 ? (
        <GestureDetector gesture={gesture}>
          <View
            accessible
            collapsable={false}
            accessibilityRole="adjustable"
            accessibilityLabel={gt`Models`}
            accessibilityValue={{
              min: 1,
              max: count,
              ...(previewIndex >= 0 ? { now: previewIndex + 1 } : {}),
              text: accessibilityText,
            }}
            accessibilityActions={[
              { name: "increment" },
              { name: "decrement" },
              { name: "activate", label: gt`Select` },
              { name: "dismiss", label: gt`Cancel` },
            ]}
            onAccessibilityAction={({ nativeEvent }) => {
              if (nativeEvent.actionName === "increment") step(1);
              if (nativeEvent.actionName === "decrement") step(-1);
              if (nativeEvent.actionName === "activate") confirm();
              if (nativeEvent.actionName === "dismiss") cancel();
            }}
            className="justify-center self-center"
            style={{
              direction: "ltr",
              height: TRACK_HEIGHT,
              maxWidth: "100%",
              paddingHorizontal: TRACK_PADDING,
              width: trackWidth,
            }}
          >
            <GlassSurface
              pointerEvents="none"
              className="absolute inset-0 border border-composer-border"
              fallbackColor={theme["--color-composer-surface"]}
              style={{ borderRadius: TRACK_HEIGHT / 2 }}
            >
              {null}
            </GlassSurface>
            <View
              pointerEvents="none"
              className="justify-center"
              style={{ height: THUMB_SIZE }}
              onLayout={(event) => width.set(event.nativeEvent.layout.width)}
            >
              <Animated.View
                className="absolute left-0 rounded-full"
                style={[{ height: THUMB_SIZE }, fillStyle, fillColorStyle]}
              />
              <View
                className={count === 1 ? "items-center" : "flex-row items-center justify-between"}
                style={{ paddingHorizontal: (THUMB_SIZE - DOT_SIZE) / 2 }}
              >
                {stops.map((stop) => (
                  <View
                    key={stop.id}
                    className="rounded-full bg-foreground-muted"
                    style={{
                      height: DOT_SIZE,
                      width: DOT_SIZE,
                      opacity: stop.available ? 0.6 : 0.22,
                    }}
                  />
                ))}
              </View>
              <Animated.View
                className="absolute left-0"
                style={[{ height: THUMB_SIZE, width: THUMB_SIZE }, thumbStyle]}
              >
                <Animated.View
                  className="flex-1 rounded-full bg-foreground shadow-[0_2px_8px] shadow-adaptive-black-a15-a35"
                  style={thumbPressStyle}
                />
              </Animated.View>
            </View>
          </View>
        </GestureDetector>
      ) : null}

      {props.onOpenSettings ? (
        <View className="flex-row items-center justify-center gap-2">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`All models`}
            onPress={props.onOpenSettings}
            className="min-h-[44px] items-center justify-center rounded-full border border-composer-border bg-composer-surface px-4 active:opacity-70"
          >
            <Text textRole="footnote" className="font-t3-medium text-foreground">
              {gt`All models`}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt({ context: "verb, confirms model selection" })`Done`}
            onPress={confirm}
            className="min-h-[44px] items-center justify-center rounded-full bg-primary px-4 active:opacity-70"
          >
            <Text textRole="footnote" className="font-t3-semibold text-primary-foreground">
              {gt({ context: "verb, confirms model selection" })`Done`}
            </Text>
          </Pressable>
        </View>
      ) : null}
    </Animated.View>
  );
}
