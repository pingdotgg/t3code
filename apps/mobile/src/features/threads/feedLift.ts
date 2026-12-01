// Within this distance of the list end the feed rides on the composer's top edge in full.
const FULL_LIFT_DISTANCE = 24;
// Past it the lift fades out over this much scrolling, so the top of a long thread stays reachable.
const MIN_FADE_DISTANCE = 160;

/** How far the feed is raised (<= 0) while the composer's editor is `growth` taller than at rest. */
export function resolveFeedLift(growth: number, distanceFromEnd: number): number {
  "worklet";
  const fade = Math.max(MIN_FADE_DISTANCE, growth * 3);
  const reach = 1 - Math.max(0, distanceFromEnd - FULL_LIFT_DISTANCE) / fade;
  return -growth * Math.min(1, Math.max(0, reach));
}
