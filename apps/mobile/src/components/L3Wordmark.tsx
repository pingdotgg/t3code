import { type ColorValue, useColorScheme } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

import geometry from "../../../../assets/l3-geometry.json";

const ThemedPath = withUniwind(Path);

export function L3Wordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
  readonly full?: boolean;
}) {
  const dark = useColorScheme() === "dark";
  if (props.full) {
    return (
      <Svg
        accessibilityLabel="L3 Code"
        height={props.height}
        width={(props.height * geometry.wordmarkWidth) / geometry.wordmarkHeight}
        viewBox={geometry.wordmarkViewBox}
      >
        <Path
          d={geometry.wordmarkLetters.path}
          fill={dark ? geometry.wordmarkLetters.dark : geometry.wordmarkLetters.light}
        />
        <Path d={geometry.wordmarkCursor.path} fill={geometry.wordmarkCursor.fill} />
      </Svg>
    );
  }
  return (
    <Svg
      accessibilityLabel="L3"
      height={props.height}
      width={props.height}
      viewBox={geometry.monoViewBox}
    >
      <ThemedPath
        d={geometry.monoPath}
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
