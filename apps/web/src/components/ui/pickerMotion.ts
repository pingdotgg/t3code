// Without will-change, Chromium re-snaps text after the scale-in at fractional zoom, so hovered rows jump a pixel.
export const pickerMotionClassName =
  "transition-[width,height,scale,opacity] data-ending-style:scale-98 data-starting-style:scale-98 data-ending-style:opacity-0 data-starting-style:opacity-0 will-change-[scale] motion-reduce:transition-none";
