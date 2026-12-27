// shadcn/ui base-mira (https://ui.shadcn.com/r/styles/base-mira/message-scroller.json). See shadcn.LICENSE.
import type * as React from "react";
import { cn } from "~/lib/utils";
import { TooltipScrollDismissArea } from "./tooltip";

// LegendList owns the viewport, row measurements and scroll anchoring.
export function MessageScroller({
  className,
  ...props
}: React.ComponentProps<typeof TooltipScrollDismissArea>) {
  return (
    <TooltipScrollDismissArea
      data-slot="message-scroller"
      className={cn("group/message-scroller relative size-full min-h-0 @container-size", className)}
      {...props}
    />
  );
}
