import { useState } from "react";
import { I18nManager, Platform, Pressable, View } from "react-native";
import Animated, {
  interpolate,
  useAnimatedStyle,
  useDerivedValue,
  useReducedMotion,
  withTiming,
} from "react-native-reanimated";

import { segmentedControlColors } from "./segmentedControlColors";
import { cn } from "../../lib/cn";
import { AppText } from "./AppText";
import { useControlTheme } from "./useControlTheme";
import type { SegmentedControlProps } from "./SegmentedControl.types";

export type { SegmentedControlProps } from "./SegmentedControl.types";

interface SegmentLayout {
  readonly x: number;
  readonly width: number;
}

export function SegmentedControl<Value extends string | number>(
  props: SegmentedControlProps<Value>,
) {
  const { colorScheme, colors, themeId } = useControlTheme();
  const [trackWidth, setTrackWidth] = useState(0);
  const [segmentLayouts, setSegmentLayouts] = useState<readonly (SegmentLayout | undefined)[]>([]);
  // Equal shares split a long word mid-word, so a segment is never narrower than its longest word.
  const [longestWordWidths, setLongestWordWidths] = useState<Readonly<Record<string, number>>>({});
  const neededWidths = props.options.map((option) => (longestWordWidths[option.label] ?? 0) + 16);
  const widened = widenedSegments(neededWidths, Math.max(0, trackWidth - 6));
  const reduceMotion = useReducedMotion();
  const selectedIndex = props.options.findIndex((option) => option.value === props.selected);
  const layouts = Array.from(segmentLayouts.slice(0, props.options.length));
  const measured =
    trackWidth > 0 &&
    layouts.length === props.options.length &&
    layouts.every((layout) => layout !== undefined);
  const direction = I18nManager.isRTL ? -1 : 1;
  const segmentStarts = layouts.map((layout) =>
    layout ? (I18nManager.isRTL ? trackWidth - layout.x - layout.width : layout.x) - 3 : 0,
  );
  const segmentWidths = layouts.map((layout) => layout?.width ?? 0);
  const segmentIndices = layouts.map((_, index) => index);
  // The index animates, not the offset, so a resize moves the selection without sliding it.
  const selectedPosition = useDerivedValue(() =>
    withTiming(selectedIndex, { duration: reduceMotion ? 0 : 160 }),
  );
  const selectionStyle = useAnimatedStyle(() => {
    const start =
      segmentIndices.length > 1
        ? interpolate(selectedPosition.value, segmentIndices, segmentStarts)
        : (segmentStarts[0] ?? 0);
    const width =
      segmentIndices.length > 1
        ? interpolate(selectedPosition.value, segmentIndices, segmentWidths)
        : (segmentWidths[0] ?? 0);
    return { width, transform: [{ translateX: start * direction }] };
  });
  const { trackColor, selectedColor, selectedTextColor, mutedColor } = segmentedControlColors(
    colors,
    colorScheme,
    props.variant,
    Platform.OS,
    themeId,
  );
  const minHeight = props.size === "compact" ? 32 : Platform.OS === "android" ? 40 : 36;

  return (
    <View collapsable={false} className={props.className}>
      <View
        onLayout={(event) => setTrackWidth(event.nativeEvent.layout.width)}
        className="flex-row rounded-full p-[3px]"
        style={{
          minHeight,
          backgroundColor: trackColor,
        }}
      >
        {selectedIndex >= 0 && measured ? (
          <Animated.View
            pointerEvents="none"
            className="absolute bottom-[3px] start-[3px] top-[3px] rounded-full"
            style={[
              {
                backgroundColor: selectedColor,
              },
              selectionStyle,
            ]}
          />
        ) : null}
        {props.options.map((option, index) => {
          const selected = option.value === props.selected;
          return (
            <Pressable
              key={`${typeof option.value}:${option.value}`}
              accessibilityRole={props.role ?? "button"}
              accessibilityLabel={option.accessibilityLabel ?? option.label}
              accessibilityState={{ selected }}
              onPress={() => props.onSelect(option.value)}
              onLayout={(event) => {
                const { x, width } = event.nativeEvent.layout;
                setSegmentLayouts((current) => {
                  const previous = current[index];
                  if (previous?.x === x && previous.width === width) return current;
                  const next = [...current];
                  next[index] = { x, width };
                  return next;
                });
              }}
              className={cn(
                "items-center justify-center rounded-full px-2 py-1 active:opacity-70",
                !widened[index] && "flex-1",
              )}
              style={{
                minHeight: minHeight - 6,
                width: widened[index] ? neededWidths[index] : undefined,
              }}
            >
              <AppText
                textRole="footnote"
                className={selected ? "font-t3-bold" : "font-t3-medium"}
                style={{
                  color: selected ? selectedTextColor : mutedColor,
                }}
              >
                {option.label}
              </AppText>
            </Pressable>
          );
        })}
      </View>
      {/* Text ignores pointerEvents, so the wrapper keeps these off the first segment's touches. */}
      <View aria-hidden pointerEvents="none" className="absolute inset-0 opacity-0">
        {props.options.map((option) => (
          <AppText
            key={`${typeof option.value}:${option.value}`}
            textRole="footnote"
            className="absolute start-0 top-0 font-t3-bold"
            onTextLayout={({ nativeEvent }) => {
              const width = Math.ceil(Math.max(0, ...nativeEvent.lines.map((line) => line.width)));
              setLongestWordWidths((current) =>
                current[option.label] === width ? current : { ...current, [option.label]: width },
              );
            }}
          >
            {option.label.split(/\s+/).join("\n")}
          </AppText>
        ))}
      </View>
    </View>
  );
}

/** Segments whose longest word does not fit an equal share of what the wider ones leave. */
function widenedSegments(neededWidths: readonly number[], availableWidth: number) {
  const widened = neededWidths.map(() => false);
  if (availableWidth <= 0) return widened;
  let changed = true;
  while (changed) {
    changed = false;
    let remaining = availableWidth;
    let equalCount = 0;
    neededWidths.forEach((needed, index) => {
      if (widened[index]) remaining -= needed;
      else equalCount += 1;
    });
    const share = remaining / Math.max(1, equalCount);
    neededWidths.forEach((needed, index) => {
      if (!widened[index] && needed > share) {
        widened[index] = true;
        changed = true;
      }
    });
  }
  return widened;
}
