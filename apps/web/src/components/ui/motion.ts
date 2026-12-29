/**
 * Shared presence motion for portaled surfaces. Base UI marks the start and end frames
 * with `data-starting-style` and `data-ending-style`; these classes keep every overlay
 * on the same curve and duration scale, and drop the transition for reduced motion.
 */
export const BACKDROP_MOTION_CLASS =
  "transition-opacity duration-(--motion-duration-base) ease-out motion-reduce:transition-none data-ending-style:opacity-0 data-starting-style:opacity-0";

export const DIALOG_POPUP_MOTION_CLASS =
  "origin-center transition-[opacity,scale,translate] duration-(--motion-duration-base) ease-out motion-reduce:transition-none data-ending-style:scale-98 data-starting-style:scale-98 data-ending-style:opacity-0 data-starting-style:opacity-0";

export const POPUP_MOTION_CLASS =
  "origin-(--transform-origin) transition-[opacity,scale] duration-(--motion-duration-fast) ease-out motion-reduce:transition-none data-ending-style:scale-98 data-starting-style:scale-98 data-ending-style:opacity-0 data-starting-style:opacity-0";

export const POPOVER_POPUP_MOTION_CLASS =
  "origin-(--transform-origin) transition-[width,height,scale,opacity] duration-(--motion-duration-fast) ease-out motion-reduce:transition-none data-ending-style:scale-98 data-starting-style:scale-98 data-ending-style:opacity-0 data-starting-style:opacity-0";

export const SHEET_POPUP_MOTION_CLASS =
  "transition-[opacity,translate] duration-(--motion-duration-base) ease-out will-change-transform motion-reduce:transition-none data-ending-style:opacity-0 data-starting-style:opacity-0";

/** Entrance for overlays that mount once without a Base UI exit state. */
export const OVERLAY_ENTER_MOTION_CLASS =
  "origin-center transition-[opacity,scale] duration-(--motion-duration-base) ease-out starting:scale-98 starting:opacity-0 motion-reduce:transition-none";

export const POPUP_ENTER_MOTION_CLASS =
  "origin-(--transform-origin) transition-[opacity,scale] duration-(--motion-duration-fast) ease-out starting:scale-98 starting:opacity-0 motion-reduce:transition-none";
