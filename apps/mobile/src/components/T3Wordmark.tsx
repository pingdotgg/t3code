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
      accessibilityLabel="K2"
      height={props.height}
      width={props.height * aspectRatio}
      viewBox="15.5309 37 94.3941 56.96"
    >
      <ThemedPath
        d="M16 37h12v23l18-21q1.7-2 4.6-2H63L40.7 63.3 64 93H51.1q-3 0-4.8-2.4L28 67v26H16Z M68 37h19c14 0 22 6.7 22 17.2 0 8-4.8 12.7-11.9 17.5L82 82h27v11H65V82l24-16.8c5.1-3.6 7.6-6.3 7.6-10.4 0-4.3-3.2-6.8-9.7-6.8H62Z"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
