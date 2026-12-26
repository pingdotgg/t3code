import type { GestureResponderEvent } from "react-native";

// React Native's default long press.
const LONG_PRESS_MS = 500;

/**
 * Whether a press was a hold that React Native reported as a tap: it times long presses in JS, so
 * while JS is behind, the release is handled before the timer. Native touch times do not lag.
 */
export function isHeldPress(event: GestureResponderEvent): boolean {
  const { identifier, timestamp } = event.nativeEvent;
  // Accessibility clicks lack touch identifiers.
  if (typeof identifier !== "number") return false;
  const touch = event.touchHistory.touchBank[identifier];
  return touch !== undefined && timestamp - touch.startTimeStamp >= LONG_PRESS_MS;
}
