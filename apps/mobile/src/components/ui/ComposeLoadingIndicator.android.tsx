import { Box, LoadingIndicator } from "@expo/ui/jetpack-compose";
import { size } from "@expo/ui/jetpack-compose/modifiers";
import type { ColorValue } from "react-native";

import { useSurfaceLoopActive } from "./SurfaceVisibility";

/**
 * Compose's loading indicator for use inside a Compose host. Hosts keep composing after their
 * screen leaves the window, so a hidden indicator would still animate on every display frame.
 */
export function ComposeLoadingIndicator(props: {
  readonly diameter: number;
  readonly color: ColorValue | undefined;
}) {
  const modifiers = [size(props.diameter, props.diameter)];
  return useSurfaceLoopActive() ? (
    <LoadingIndicator color={props.color} modifiers={modifiers} />
  ) : (
    <Box modifiers={modifiers} />
  );
}
