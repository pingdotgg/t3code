import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

export function HaloGlyph(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  return (
    <Svg accessibilityLabel="Halo" height={props.height} width={props.height} viewBox="0 0 120 120">
      <ThemedPath
        d="M28 103C9 90 2 73 4 55C7 27 30 8 60 8C91 8 113 28 116 55C118 74 108 92 93 105C105 89 109 72 105 58C100 39 82 26 60 26C38 26 23 40 16 59C10 76 15 91 28 103Z M60 38C62 56 69 61 89 65C69 68 62 74 60 95C58 74 51 68 31 65C51 61 58 56 60 38Z M44 72C31 82 31 90 44 89C65 88 91 76 95 64C98 57 91 54 81 55C98 51 106 58 102 68C95 82 68 95 43 97C23 98 22 86 44 72Z"
        fill="currentColor"
        color={props.color}
        colorClassName={props.colorClassName}
      />
    </Svg>
  );
}
