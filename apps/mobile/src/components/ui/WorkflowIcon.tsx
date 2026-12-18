import type { IconProps } from "@tabler/icons-react-native/types";
import Svg, { Path, Rect } from "react-native-svg";

/** Matches Lucide's WorkflowIcon used for Ultracode on web and desktop. */
export function WorkflowIcon({
  size = 24,
  color = "currentColor",
  strokeWidth = 2,
  ...props
}: IconProps) {
  return (
    <Svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      {...props}
    >
      <Rect width={8} height={8} x={3} y={3} rx={2} />
      <Path d="M7 11v4a2 2 0 0 0 2 2h4" />
      <Rect width={8} height={8} x={13} y={13} rx={2} />
    </Svg>
  );
}
