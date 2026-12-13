import type * as React from "react";

import { cn } from "~/lib/utils";

function Kbd({
  className,
  variant = "default",
  ...props
}: React.ComponentProps<"kbd"> & {
  /** `outline` draws a physical key; `subtle` recedes inside dense menus and lists. */
  variant?: "default" | "outline" | "subtle";
}) {
  return (
    <kbd
      className={cn(
        "pointer-events-none inline-flex h-5 min-w-5 select-none items-center justify-center gap-1 rounded px-1 font-medium font-sans text-muted-foreground text-xs [&_svg:not([class*='size-'])]:size-3",
        variant === "outline"
          ? "border border-b-2 border-foreground/15 px-1.5"
          : variant === "subtle"
            ? "h-4.5 min-w-4.5 bg-foreground/[0.05] text-2xs text-muted-foreground/75"
            : "bg-foreground/[0.07]",
        className,
      )}
      data-slot="kbd"
      {...props}
    />
  );
}

function KbdGroup({ className, ...props }: React.ComponentProps<"kbd">) {
  return (
    <kbd
      className={cn("inline-flex items-center gap-1", className)}
      data-slot="kbd-group"
      {...props}
    />
  );
}

export { Kbd, KbdGroup };
