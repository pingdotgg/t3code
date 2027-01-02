// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- Native scroll callbacks, outside an Effect runtime.

/**
 * When a timeline scrolls too fast to read, in px/ms: past 2 a screenful goes by in under half a
 * second. Shaped as LegendList's `experimental_adaptiveRender`.
 */
export const TIMELINE_ADAPTIVE_RENDER = { enterVelocity: 2, exitVelocity: 2, exitDelay: 150 };

// Longer than a frame, so a single jump to a row or the end does not count as a fast scroll.
const SAMPLE_MS = 50;

/** LegendList's adaptive render for a list without one: fed scroll offsets, read as a store. */
export function createTimelineFastScroll() {
  const listeners = new Set<() => void>();
  let fast = false;
  let sample: { readonly offset: number; readonly at: number } | null = null;
  let exit: ReturnType<typeof setTimeout> | undefined;
  const setFast = (next: boolean) => {
    if (fast === next) return;
    fast = next;
    for (const listener of listeners) listener();
  };
  return {
    isFast: () => fast,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    onOffset: (offset: number) => {
      const at = Date.now();
      const elapsed = sample === null ? 0 : at - sample.at;
      if (sample !== null && elapsed < SAMPLE_MS) return;
      const velocity = sample === null ? 0 : Math.abs(offset - sample.offset) / elapsed;
      sample = { offset, at };
      if (velocity <= TIMELINE_ADAPTIVE_RENDER.enterVelocity) return;
      clearTimeout(exit);
      exit = setTimeout(() => setFast(false), TIMELINE_ADAPTIVE_RENDER.exitDelay);
      setFast(true);
    },
  };
}

export type TimelineFastScroll = ReturnType<typeof createTimelineFastScroll>;
