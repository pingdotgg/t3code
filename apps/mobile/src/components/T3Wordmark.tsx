import type { ColorValue } from "react-native";
import Svg, { Path, Text } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

export function T3Wordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  const width = props.height * 3.9;
  return (
    <Svg
      accessibilityLabel="ThronNIL"
      height={props.height}
      width={width}
      viewBox="0 0 224 42"
    >
      <Text
        x="1"
        y="31"
        fill={props.color ?? "currentColor"}
        fontFamily="Inter, system-ui, sans-serif"
        fontSize="30"
        fontWeight="750"
        letterSpacing="-1.4"
      >
        Thron<Text fill="#4d8dff">NIL</Text>
      </Text>
    </Svg>
  );
}
