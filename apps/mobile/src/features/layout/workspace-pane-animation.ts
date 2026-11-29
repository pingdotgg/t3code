import { Easing, ReduceMotion } from "react-native-reanimated";

/**
 * Panes can open and close together; matching duration and easing prevents the center pane from
 * wobbling. Fast-out launches immediately on tap instead of feeling sluggish during ease-in.
 */
export const WORKSPACE_PANE_TIMING = {
  duration: 280,
  easing: Easing.bezier(0.22, 1, 0.36, 1),
  reduceMotion: ReduceMotion.System,
} as const;
