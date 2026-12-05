export const THREAD_FEED_MAINTAIN_SCROLL_AT_END = {
  animated: false,
  on: { dataChange: true, itemLayout: true, layout: true },
} as const;

// Re-arm end following only at the end itself: a release short of it, such as pulling to
// load earlier activity, must not snap back to the end.
export const THREAD_FEED_MAINTAIN_SCROLL_AT_END_THRESHOLD = 0;

// Keep the floating scroll-to-end button hidden until the reader scrolls meaningfully past
// the bottom so tiny nudges or smooth streaming height updates do not flash it over text.
export const THREAD_FEED_SCROLL_TO_END_BUTTON_THRESHOLD = 120;

export function isThreadFeedNearEndForButton(input: {
  readonly settling: boolean;
  readonly isAtEnd: boolean;
  readonly isFollowingEnd: boolean;
  readonly distanceFromEnd: number;
}): boolean {
  return (
    input.settling ||
    input.isAtEnd ||
    input.isFollowingEnd ||
    input.distanceFromEnd <= THREAD_FEED_SCROLL_TO_END_BUTTON_THRESHOLD
  );
}
