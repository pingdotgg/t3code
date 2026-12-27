// shadcn/ui base-maia (https://ui.shadcn.com/r/styles/base-maia/message-scroller.json). See shadcn.LICENSE.
import type * as React from "react";
import { cn } from "~/lib/utils";
import { ArrowDownIcon } from "lucide-react";
import { Button } from "./ai-button";
import { TooltipScrollDismissArea } from "./tooltip";

// LegendList owns the viewport, row measurements and scroll anchoring.
export function MessageScroller({
  className,
  ...props
}: React.ComponentProps<typeof TooltipScrollDismissArea>) {
  return (
    <TooltipScrollDismissArea
      data-slot="message-scroller"
      className={cn(
        "group/message-scroller relative flex size-full min-h-0 flex-col overflow-hidden @container-size",
        className,
      )}
      {...props}
    />
  );
}

export function MessageScrollerItem({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="message-scroller-item"
      className={cn("messages-timeline-row-frame min-w-0 shrink-0", className)}
      {...props}
    />
  );
}

export function MessageScrollerButton({
  className,
  children,
  variant = "secondary",
  size = "icon-sm",
  ...props
}: React.ComponentProps<typeof Button>) {
  return (
    <Button
      data-slot="message-scroller-button"
      data-direction="end"
      variant={variant}
      size={size}
      className={cn(
        "pointer-events-auto border-border bg-background text-foreground hover:bg-muted hover:text-foreground",
        className,
      )}
      {...props}
    >
      <ArrowDownIcon aria-hidden />
      {children}
    </Button>
  );
}
