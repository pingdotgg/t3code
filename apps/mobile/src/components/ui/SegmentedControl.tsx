import { requireNativeView } from "expo";
import { useState } from "react";
import { Text, View, type NativeSyntheticEvent, type ViewProps } from "react-native";

import { SegmentedControl as FlatSegmentedControl } from "./SegmentedControl.shared";
import { segmentedControlColors } from "./segmentedControlColors";
import { useControlTheme } from "./useControlTheme";
import type { SegmentedControlProps } from "./SegmentedControl.types";

export type { SegmentedControlProps } from "./SegmentedControl.types";

const NativeSegmentedControl = requireNativeView<
  ViewProps & {
    labels: string[];
    selectedIndex: number;
    trackColor: string;
    selectedColor: string;
    textColor: string;
    mutedColor: string;
    appearance: string;
    onSelectionChange: (event: NativeSyntheticEvent<{ index: number }>) => void;
  }
>("T3NativeControls", "SegmentedControl");

const NATIVE_LABEL_STYLE = { fontSize: 13, fontWeight: "600" } as const;
const NATIVE_SEGMENT_PADDING = 16;

export function SegmentedControl<Value extends string | number>(
  props: SegmentedControlProps<Value>,
) {
  const { colors, colorScheme, themeId } = useControlTheme();
  const [width, setWidth] = useState(0);
  const [widest, setWidest] = useState(0);
  // UIKit adds a gray fill over the sunken card track.
  if (props.variant === "card") return <FlatSegmentedControl {...props} />;
  const fits =
    width === 0 || widest + NATIVE_SEGMENT_PADDING <= width / Math.max(1, props.options.length);
  const { trackColor, selectedColor, selectedTextColor, mutedColor } = segmentedControlColors(
    colors,
    colorScheme,
    props.variant,
    "ios",
    themeId,
  );
  return (
    <View
      collapsable={false}
      className={props.className}
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
    >
      <Text
        accessibilityElementsHidden
        allowFontScaling={false}
        pointerEvents="none"
        className="absolute opacity-0"
        style={NATIVE_LABEL_STYLE}
        onTextLayout={({ nativeEvent: { lines } }) =>
          setWidest(
            lines.length === props.options.length
              ? Math.max(0, ...lines.map((line) => line.width))
              : Number.POSITIVE_INFINITY,
          )
        }
      >
        {props.options.map((option) => option.label).join("\n")}
      </Text>
      {fits ? (
        <NativeSegmentedControl
          labels={props.options.map((option) => option.label)}
          selectedIndex={props.options.findIndex((option) => option.value === props.selected)}
          trackColor={trackColor}
          selectedColor={selectedColor}
          textColor={selectedTextColor}
          mutedColor={mutedColor}
          appearance={colorScheme}
          onSelectionChange={({ nativeEvent }) => {
            const option = props.options[nativeEvent.index];
            if (option) props.onSelect(option.value);
          }}
          style={{ height: props.size === "compact" ? 32 : 36 }}
        />
      ) : (
        <FlatSegmentedControl {...props} className={undefined} />
      )}
    </View>
  );
}
