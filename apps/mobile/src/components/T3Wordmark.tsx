import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

export function T3Wordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  const aspectRatio = 132 / 58;
  return (
    <Svg
      accessibilityLabel="RA"
      height={props.height}
      width={props.height * aspectRatio}
      viewBox="0 0 132 58"
    >
      <ThemedPath
        d="M22.2 2.4C22.8 0.9 24.2 0 25.8 0H31.8C33.8 0 35.1 2 34.3 3.9L14.5 55.6C13.9 57.1 12.5 58 10.9 58H4.9C2.9 58 1.6 56 2.4 54.1L22.2 2.4ZM39.5 4.2C39.5 1.9 41.4 0 43.7 0H60.8C71.9 0 79.1 6.7 79.1 17.5C79.1 25.3 75.2 31.1 68.5 33.4L78.4 52.8C79.4 54.9 77.9 57.5 75.5 57.5H68.8C67.1 57.5 65.6 56.6 64.9 55.1L56.1 36.2H51.5V53.3C51.5 55.6 49.6 57.5 47.3 57.5H43.7C41.4 57.5 39.5 55.6 39.5 53.3V4.2ZM51.5 10.6V26.2H60.2C64.9 26.2 67.5 23.2 67.5 18.4C67.5 13.6 64.9 10.6 60.2 10.6H51.5ZM99.5 2.6C100.2 1 101.7 0 103.4 0H109.6C111.3 0 112.8 1 113.5 2.6L130.9 53.1C131.6 55.2 130.1 57.5 127.8 57.5H122.4C120.7 57.5 119.2 56.4 118.7 54.8L115.6 45.4H97.3L94.2 54.8C93.7 56.4 92.2 57.5 90.5 57.5H85.1C82.8 57.5 81.3 55.2 82 53.1L99.5 2.6ZM106.5 14.2L100.4 35.1H112.5L106.5 14.2Z"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
