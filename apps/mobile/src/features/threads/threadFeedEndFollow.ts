export const THREAD_FEED_MAINTAIN_SCROLL_AT_END = {
  animated: false,
  on: { dataChange: true, itemLayout: true, layout: true },
} as const;

// New rows and growing rows glide into view. Legend animates every end pin of an animated list,
// so viewport resizes stay out of it and the feed pins those instantly itself.
export const THREAD_FEED_MAINTAIN_SCROLL_AT_END_SMOOTH = {
  animated: true,
  on: { dataChange: true, itemLayout: true, layout: false },
} as const;

// Re-arm end following only at the end itself: a release short of it, such as pulling to
// load earlier activity, must not snap back to the end.
export const THREAD_FEED_MAINTAIN_SCROLL_AT_END_THRESHOLD = 0;
