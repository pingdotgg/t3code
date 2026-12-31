import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

export function T3Wordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  return (
    <Svg
      accessibilityLabel="base-layer"
      height={props.height}
      width={props.height}
      viewBox="1.7 1.7 12.6 12.6"
    >
      <ThemedPath
        d="M7.75 1.95Q8 1.84 8.25 1.95L13.75 4.45Q14.5 5 13.75 5.55L8.25 8.05Q8 8.16 7.75 8.05L2.25 5.55Q1.5 5 2.25 4.45ZM2.81 7.32L8 9.68L13.19 7.32A.75 .75 0 0 1 13.81 8.68L8.31 11.18Q8 11.32 7.69 11.18L2.19 8.68A.75 .75 0 0 1 2.81 7.32ZM2.81 10.32L8 12.68L13.19 10.32A.75 .75 0 0 1 13.81 11.68L8.31 14.18Q8 14.32 7.69 14.18L2.19 11.68A.75 .75 0 0 1 2.81 10.32Z"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
