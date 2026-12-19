import type { ColorValue } from "react-native";
import Svg, { TSpan, Text } from "react-native-svg";

export function T3Wordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  return (
    <Svg
      accessibilityLabel="ThronNIL"
      height={props.height}
      width={props.height * (224 / 42)}
      viewBox="0 0 224 42"
    >
      <Text
        x="1"
        y="31"
        fill={props.color ?? "#f5f8ff"}
        fontFamily="Inter, system-ui, sans-serif"
        fontSize="30"
        fontWeight="750"
        letterSpacing="-1.4"
      >
        Thron<TSpan fill="#4d8dff">NIL</TSpan>
      </Text>
    </Svg>
  );
}
