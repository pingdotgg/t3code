// Within this distance of the list end the feed rides on the composer's top edge in full.
const FULL_LIFT_DISTANCE = 24;
// Past it the lift fades out over this much scrolling, so the top of a long thread stays reachable.
const MIN_FADE_DISTANCE = 160;

/**
 * How far the feed is raised (<= 0) for an editor `growth` taller than at rest. `freeSpace` (room
 * under the last message) absorbs growth, and `topRoom` (how far the content can rise before its
 * first row leaves the list) caps the lift.
 */
export function resolveFeedLift(
  growth: number,
  distanceFromEnd: number,
  freeSpace = 0,
  topRoom = Number.POSITIVE_INFINITY,
): number {
  "worklet";
  const overlap = Math.max(0, growth - Math.max(0, freeSpace));
  const fade = Math.max(MIN_FADE_DISTANCE, growth * 3);
  const reach = 1 - Math.max(0, distanceFromEnd - FULL_LIFT_DISTANCE) / fade;
  return -Math.min(overlap * Math.min(1, Math.max(0, reach)), Math.max(0, topRoom));
}
