import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

export function T3Wordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  const aspectRatio = 94.3941 / 56.96;
  return (
    <Svg
      accessibilityLabel="AK"
      height={props.height}
      width={props.height * aspectRatio}
      viewBox="15.5309 37 94.3941 56.96"
    >
      <ThemedPath
        d="M32.3 37H44.76L61.53 93H48.3L44.5 80.5H32.56L28.76 93H15.53L32.3 37ZM38.53 50.8L34.45 70.5H42.61L38.53 50.8ZM66.8 37H79.6V60.2L95.8 37H109.4L91.2 62.4L109.92 93H95.6L82.3 70.4L79.6 73.6V93H66.8V37Z"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
