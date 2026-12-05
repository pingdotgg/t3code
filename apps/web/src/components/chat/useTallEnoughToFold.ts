import { useLayoutEffect, useRef, useState } from "react";

import { observeResize } from "~/lib/observeResize";

/**
 * Put `ref` on the unclipped content inside a fold. `tallEnough` is true when that content reaches
 * `foldThresholdRem`, which defaults to twice the folded height so opening a fold at least doubles
 * what was on screen.
 */
export function useTallEnoughToFold(
  enabled = true,
  foldedHeightRem = 11,
  foldThresholdRem?: number,
) {
  const threshold = foldThresholdRem ?? foldedHeightRem * 2;
  const ref = useRef<HTMLDivElement>(null);
  const [tallEnough, setTallEnough] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the fold depends on the rendered height, which only the DOM knows
  useLayoutEffect(() => {
    const content = ref.current;
    if (!enabled || !content) return;
    // The observer reports after the browser's own layout and flushes before paint, so the first
    // frame is already folded. Measuring here instead would force a layout mid-commit.
    return observeResize(content, (entries) => {
      const height = entries.at(-1)?.borderBoxSize[0]?.blockSize ?? content.offsetHeight;
      const remPx = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      setTallEnough(height >= threshold * remPx);
    });
  }, [enabled, threshold]);
  return { ref, tallEnough: enabled && tallEnough };
}
