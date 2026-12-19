import { lucideIconSvg } from "@t3tools/client-runtime/thread-group-editor";
import type { ColorValue, StyleProp, ViewStyle } from "react-native";
import { SvgXml } from "react-native-svg";

/** Lucide's Bot, the subagent icon web uses, with the props AppSymbol passes its Tabler icons. */
export function LucideBotIcon(props: {
  readonly color?: ColorValue;
  readonly size?: number;
  readonly strokeWidth?: number;
  readonly style?: StyleProp<ViewStyle>;
  readonly accessibilityLabel?: string;
  readonly testID?: string;
}) {
  const size = props.size ?? 24;
  return (
    <SvgXml
      xml={lucideIconSvg("bot", typeof props.color === "string" ? props.color : "currentColor")}
      width={size}
      height={size}
      style={props.style}
      accessibilityLabel={props.accessibilityLabel}
      testID={props.testID}
    />
  );
}
