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
      accessibilityLabel="K3"
      height={props.height}
      width={props.height * aspectRatio}
      viewBox="15.5309 37 94.3941 56.96"
    >
      <ThemedPath
        d="M16 37h12v23l18-21q1.7-2 4.6-2H63L40.7 63.3 64 93H51.1q-3 0-4.8-2.4L28 67v26H16Z M70 37h18.2c13.4 0 20.3 6 20.3 15.6 0 5.7-2.8 9.5-7.2 12 5.3 2.2 8.4 6.4 8.4 12.7 0 10-7.8 15.7-20.7 15.7H65l8.5-11h14.9c6 0 9-2 9-6.1 0-4-3.1-6.1-9.2-6.1H74.5V59.5h13.1c6.2 0 9-2.1 9-6.1 0-3.7-2.8-5.6-8.7-5.6H62Z"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
