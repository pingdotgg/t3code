import type { ColorValue } from "react-native";
import Svg, { Circle } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedCircle = withUniwind(Circle);

export function T3Wordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  return (
    <Svg accessibilityLabel="Halo" height={props.height} width={props.height} viewBox="0 0 24 24">
      <ThemedCircle
        cx={12}
        cy={12}
        r={8.5}
        strokeWidth={3.5}
        fill="none"
        color={props.color}
        colorClassName={props.colorClassName}
        stroke="currentColor"
      />
    </Svg>
  );
}
