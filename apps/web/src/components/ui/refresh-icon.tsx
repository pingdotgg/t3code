import { RefreshCwIcon } from "lucide-react";
import { useState } from "react";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "~/lib/utils";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";

// No default size: inside a Button the parent's svg rule sizes the glyph.
const refreshIconVariants = cva("", {
  variants: {
    size: {
      xs: "size-3",
      sm: "size-3.5",
      md: "size-4",
      lg: "size-5",
    },
  },
});

/**
 * Turns while something reloads and always finishes the turn it is on, so a quick reload is still
 * seen and the arrow never snaps back. A button keeps its full color while its icon turns.
 */
export function RefreshIcon({
  refreshing = false,
  className,
  size,
  onAnimationIteration,
  ...props
}: React.ComponentPropsWithoutRef<typeof RefreshCwIcon> &
  VariantProps<typeof refreshIconVariants> & { refreshing?: boolean }) {
  const [turning, setTurning] = useState(refreshing);
  if (refreshing && !turning) setTurning(true);
  return (
    <RefreshCwIcon
      aria-hidden
      data-refreshing={refreshing ? "" : undefined}
      onAnimationIteration={(event) => {
        onAnimationIteration?.(event);
        if (!refreshing) setTurning(false);
      }}
      ref={turning ? observeVisibleAnimation : undefined}
      className={cn(
        refreshIconVariants({ size }),
        turning && "motion-safe:visible-animate-spin",
        className,
      )}
      {...props}
    />
  );
}
