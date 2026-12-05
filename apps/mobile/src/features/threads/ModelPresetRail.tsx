import * as Haptics from "expo-haptics";
import { useGT } from "gt-react-native";
import { useLayoutEffect, useRef, useState } from "react";
import { View } from "react-native";
import {
  GestureDetector,
  useCompetingGestures,
  usePanGesture,
  useTapGesture,
} from "react-native-gesture-handler";
import Animated, { runOnJS, useAnimatedStyle, useSharedValue } from "react-native-reanimated";

import { ProviderIcon } from "../../components/ProviderIcon";
import { AppText as Text } from "../../components/ui/AppText";
import { GlassSurface } from "../../components/ui/GlassSurface";
import { useHardwareKeyboardCommand } from "../keyboard/hardwareKeyboardCommands";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { presetStopForPosition } from "./model-preset-switcher";

const THUMB_SIZE = 26;
const DOT_SIZE = 6;
const TRACK_PADDING = 4;
const DRAG_DISTANCE = 5;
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

export function ModelPresetRail(props: {
  readonly registerActions: (actions: ModelPresetRailHandle | null) => void;
  readonly activeModel: ModelPresetDisplay;
  readonly currentPresetId: string | undefined;
  readonly stops: ReadonlyArray<ModelPresetStop>;
  readonly onApply: (choice: ModelPresetChoice) => void;
  readonly onDismiss: () => void;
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
  const width = useSharedValue(0);
  const gestureIndex = useSharedValue(-1);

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

  const updateStop = (x: number) => {
    "worklet";
    const trackWidth = width.get();
    if (trackWidth <= 0) return;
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
    },
    onUpdate: (event) => updateStop(event.x),
    onDeactivate: (event) => {
      if (!event.canceled) updateStop(event.x);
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
  const thumbStyle = useAnimatedStyle(() => ({
    opacity: previewIndex < 0 || width.get() === 0 ? 0 : 1,
    transform: [{ translateX: position * Math.max(0, width.get() - THUMB_SIZE) }],
  }));
  const fillStyle = useAnimatedStyle(() => {
    const trackWidth = width.get();
    if (previewIndex < 0 || trackWidth <= 0) return { width: 0 };
    const thumbWidth = Math.min(THUMB_SIZE, trackWidth);
    return { width: thumbWidth + position * (trackWidth - thumbWidth) };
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
  const detail = previewStop?.available === false ? gt("Unavailable") : model.effort;
  const accent = model.accentColor ?? theme["--color-update-foreground"];
  const accessibilityText = detail ? `${model.label}, ${detail}` : model.label;

  return (
    <GlassSurface
      accessibilityViewIsModal
      onAccessibilityEscape={cancel}
      className="w-full max-w-[360px] self-center border border-composer-border px-3 py-1.5"
      fallbackColor={theme["--color-composer-surface"]}
      style={{ borderRadius: 22 }}
    >
      <View
        accessible={count === 0}
        accessibilityLabel={count === 0 ? accessibilityText : undefined}
        accessibilityElementsHidden={count > 0}
        importantForAccessibility={count > 0 ? "no-hide-descendants" : "auto"}
        className="min-h-7 flex-row items-center justify-center gap-1.5 px-1"
      >
        {model.driver ? (
          <ProviderIcon provider={model.driver} iconUrl={model.iconUrl} size={14} />
        ) : null}
        <Text textRole="footnote" className="shrink font-t3-bold text-foreground" numberOfLines={1}>
          {model.label}
        </Text>
        {detail ? (
          <Text
            textRole="footnote"
            className="shrink"
            numberOfLines={1}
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
              text: accessibilityText,
            }}
            accessibilityActions={[
              { name: "increment" },
              { name: "decrement" },
              { name: "activate", label: gt("Select") },
              { name: "dismiss", label: gt("Cancel") },
            ]}
            onAccessibilityAction={({ nativeEvent }) => {
              if (nativeEvent.actionName === "increment") step(1);
              if (nativeEvent.actionName === "decrement") step(-1);
              if (nativeEvent.actionName === "activate") confirm();
              if (nativeEvent.actionName === "dismiss") cancel();
            }}
            className="h-11 justify-center"
            style={{ direction: "ltr", paddingHorizontal: TRACK_PADDING }}
          >
            <View
              pointerEvents="none"
              className="h-8 justify-center overflow-hidden rounded-full bg-subtle-strong"
              onLayout={(event) => width.set(event.nativeEvent.layout.width)}
            >
              <Animated.View
                className="absolute left-0 rounded-full opacity-80"
                style={[{ height: THUMB_SIZE, backgroundColor: accent }, fillStyle]}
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
                      opacity: stop.available ? 0.68 : 0.26,
                    }}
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
    </GlassSurface>
  );
}
