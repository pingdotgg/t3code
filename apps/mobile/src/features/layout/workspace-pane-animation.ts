import { Easing, ReduceMotion } from "react-native-reanimated";

/**
 * Panes can open and close together; matching parameters prevents the center pane from wobbling.
 * Critically damped spring (ζ = 1) launches immediately on frame 1 with zero overshoot and settles
 * with a natural deceleration tail.
 */
export const WORKSPACE_PANE_SPRING = {
  mass: 0.85,
  stiffness: 340,
  damping: 34,
  overshootClamping: true,
  reduceMotion: ReduceMotion.System,
} as const;

/** Fast-out timing curve for opacity fades and CSS width transitions alongside the spring slide. */
export const WORKSPACE_PANE_TIMING = {
  duration: 280,
  easing: Easing.bezier(0.22, 1, 0.36, 1),
  reduceMotion: ReduceMotion.System,
} as const;
