import * as Haptics from "expo-haptics";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, { runOnJS, useAnimatedStyle, useSharedValue } from "react-native-reanimated";

import { AppText as Text } from "../../components/ui/AppText";
import { GlassSurface } from "../../components/ui/GlassSurface";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { useHardwareKeyboardCommand } from "../keyboard/hardwareKeyboardCommands";
import { presetStopForPosition } from "./model-preset-switcher";

const THUMB_SIZE = 32;
const TRACK_PADDING = 6;
const RAIL_KEYBOARD_COMMANDS = [
  "paletteNext",
  "palettePrevious",
  "paletteDismiss",
  "modelPresetConfirm",
  "back",
] as const;

export interface ModelPresetStop {
  readonly id: string;
  readonly label: string;
  readonly effort: string;
  readonly accentColor?: string;
  readonly available: boolean;
}

export function ModelPresetRail(props: {
  readonly currentLabel: string;
  readonly currentEffort: string;
  readonly stops: ReadonlyArray<ModelPresetStop>;
  readonly initialIndex: number;
  readonly onApply: (id: string) => void;
  readonly onDismiss: () => void;
  readonly onOpenLibrary: () => void;
}) {
  const gt = useGT();
  const { themeVariables: theme } = useAppearancePreferences();
  const { onDismiss } = props;
  const [previewIndex, setPreviewIndex] = useState(props.initialIndex);
  const previewStop = props.stops[previewIndex];
  const count = props.stops.length;
  const width = useSharedValue(0);
  const index = useSharedValue(props.initialIndex);
  const preview = (next: number) => {
    void Haptics.selectionAsync();
    setPreviewIndex(next);
  };
  const applyStop = (next: number) => {
    const stop = props.stops[next];
    if (stop?.available) props.onApply(stop.id);
  };
  const updateStop = (x: number) => {
    "worklet";
    const trackWidth = width.get();
    if (trackWidth <= 0) return;
    const next = presetStopForPosition(x - TRACK_PADDING, trackWidth, count, THUMB_SIZE);
    if (next !== index.get()) {
      index.set(next);
      runOnJS(preview)(next);
    }
  };
  const gesture = usePanGesture({
    minDistance: 0,
    shouldCancelWhenOutside: false,
    onActivate: (event) => updateStop(event.x),
    onUpdate: (event) => updateStop(event.x),
    onDeactivate: (event) => {
      if (event.canceled) {
        runOnJS(onDismiss)();
      } else if (width.get() > 0) {
        updateStop(event.x);
        runOnJS(applyStop)(index.get());
      }
    },
  });
  const thumbStyle = useAnimatedStyle(() => {
    const selected = index.get();
    const travel = Math.max(0, width.get() - THUMB_SIZE);
    return {
      opacity: selected < 0 || width.get() === 0 ? 0 : 1,
      transform: [
        { translateX: count <= 1 ? travel / 2 : (Math.max(0, selected) * travel) / (count - 1) },
      ],
    };
  });
  const fillStyle = useAnimatedStyle(() => {
    const selected = index.get();
    const trackWidth = width.get();
    if (selected < 0 || trackWidth <= 0) return { width: 0 };
    const thumbWidth = Math.min(THUMB_SIZE, trackWidth);
    const travel = trackWidth - thumbWidth;
    return { width: thumbWidth + (count <= 1 ? travel / 2 : (selected * travel) / (count - 1)) };
  });
  const step = (delta: number) => {
    const next = Math.max(0, Math.min(count - 1, previewIndex + delta));
    if (next === previewIndex) return;
    index.set(next);
    preview(next);
  };
  useHardwareKeyboardCommand(RAIL_KEYBOARD_COMMANDS, (command) => {
    if (command === "paletteNext" || command === "palettePrevious") {
      if (count === 0) return false;
      step(command === "paletteNext" ? 1 : -1);
    } else if (command === "modelPresetConfirm") {
      applyStop(previewIndex);
    } else {
      onDismiss();
    }
    return true;
  });

  const label = previewStop?.label ?? props.currentLabel;
  const detail = previewStop
    ? previewStop.available
      ? previewStop.effort
      : gt("Unavailable")
    : props.currentEffort;
  const accent = previewStop?.accentColor ?? theme["--color-update-foreground"];

  return (
    <GlassSurface
      accessibilityViewIsModal
      onAccessibilityEscape={props.onDismiss}
      className="mx-2 border border-composer-border px-4 pb-1 pt-4"
      fallbackColor={theme["--color-composer-surface"]}
      style={{ borderRadius: 26 }}
    >
      <View className="min-h-12 items-center justify-center px-2 pb-2">
        <Text
          textRole="headline"
          className="text-center font-t3-bold text-foreground"
          numberOfLines={1}
        >
          {label}
        </Text>
        {detail ? (
          <Text
            textRole="footnote"
            style={{
              color: previewStop?.available === false ? theme["--color-foreground-muted"] : accent,
            }}
          >
            {detail}
          </Text>
        ) : null}
      </View>

      {count > 0 ? (
        <GestureDetector gesture={gesture}>
          <View
            accessible
            collapsable={false}
            accessibilityRole="adjustable"
            accessibilityLabel={gt("Model Switcher")}
            accessibilityValue={{
              min: 1,
              max: count,
              ...(previewIndex >= 0 ? { now: previewIndex + 1 } : {}),
              text: detail ? `${label}, ${detail}` : label,
            }}
            accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
            onAccessibilityAction={({ nativeEvent }) => {
              if (nativeEvent.actionName === "increment") step(1);
              if (nativeEvent.actionName === "decrement") step(-1);
            }}
            className="h-12 justify-center rounded-full bg-subtle-strong"
            style={{ direction: "ltr", paddingHorizontal: TRACK_PADDING }}
          >
            <View
              pointerEvents="none"
              className="h-8 justify-center overflow-hidden rounded-full"
              onLayout={(event) => width.set(event.nativeEvent.layout.width)}
            >
              <Animated.View
                className="absolute left-0 h-8 rounded-full opacity-80"
                style={[{ backgroundColor: accent }, fillStyle]}
              />
              <View
                className={
                  count === 1 ? "items-center" : "flex-row items-center justify-between px-3"
                }
              >
                {props.stops.map((stop) => (
                  <View
                    key={stop.id}
                    className="size-2 rounded-full bg-foreground-muted"
                    style={{ opacity: stop.available ? 0.68 : 0.26 }}
                  />
                ))}
              </View>
              <Animated.View
                className="absolute left-0 rounded-full bg-foreground"
                style={[{ height: THUMB_SIZE, width: THUMB_SIZE }, thumbStyle]}
              />
            </View>
          </View>
        </GestureDetector>
      ) : null}

      <View className="min-h-11 flex-row flex-wrap items-center justify-between">
        <Pressable
          accessibilityRole="button"
          className="min-h-11 justify-center rounded-full px-2 active:opacity-65"
          onPress={props.onDismiss}
        >
          <Text textRole="footnote" className="text-foreground-muted">
            {gt("Cancel")}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          className="min-h-11 justify-center rounded-full px-2 active:opacity-65"
          onPress={props.onOpenLibrary}
        >
          <Text textRole="footnote" className="text-foreground">
            {gt("All models")}
          </Text>
        </Pressable>
        {previewStop?.available ? (
          <Pressable
            accessibilityRole="button"
            className="min-h-11 justify-center rounded-full px-2 active:opacity-65"
            onPress={() => applyStop(previewIndex)}
          >
            <Text textRole="footnote" className="font-t3-bold text-foreground">
              {gt("Select")}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </GlassSurface>
  );
}
