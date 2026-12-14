import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

// Moorage Next's anchor mark, in place of upstream's wordmark (TRADEMARK.md).
const ThemedPath = withUniwind(Path);

export function T3Wordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  return (
    <Svg
      // oxlint-disable-next-line t3code/no-untranslated-copy -- the product name
      accessibilityLabel="Moorage Next"
      height={props.height * 1.25}
      width={props.height * 1.25}
      viewBox="0 0 24 24"
    >
      <ThemedPath
        d="M12 8A3 3 0 1 0 12 2A3 3 0 1 0 12 8M12 22V8M5 12H2a10 10 0 0 0 20 0h-3"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="none"
        stroke="currentColor"
        strokeWidth={2.5}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}
