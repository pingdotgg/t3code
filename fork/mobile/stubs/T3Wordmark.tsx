// Stands in for upstream's T3Wordmark (fork/mobile/metro.cjs): the owner's I-beam (fork/icons.mjs draws the same), with
// upstream's props, so its callers (the header's title, the work log's own tools) draw the fork's mark.
import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

import { DISPLAY_NAME } from "../../ids.ts";

const ThemedPath = withUniwind(Path);

const I_BEAM = "M22 14H78V30H59V70H78V86H22V70H41V30H22Z";

export function T3Wordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  const aspectRatio = 56 / 72;
  return (
    <Svg
      accessibilityLabel={DISPLAY_NAME}
      height={props.height}
      width={props.height * aspectRatio}
      viewBox="22 14 56 72"
    >
      <ThemedPath
        d={I_BEAM}
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
