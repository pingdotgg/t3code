import {
  PIPELINE_NAME,
  PIPELINE_WORDMARK_BOX,
  PIPELINE_WORDMARK_PATH,
} from "@t3tools/shared/pipelineBrand";
import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

export function T3Wordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  const { x, y, width, height } = PIPELINE_WORDMARK_BOX;
  return (
    <Svg
      accessibilityLabel={PIPELINE_NAME}
      height={props.height}
      width={(props.height * width) / height}
      viewBox={`${x} ${y} ${width} ${height}`}
    >
      <ThemedPath
        d={PIPELINE_WORDMARK_PATH}
        fillRule="evenodd"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
