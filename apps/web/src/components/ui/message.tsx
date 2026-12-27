// shadcn/ui base-maia (https://ui.shadcn.com/r/styles/base-maia/message.json). See shadcn.LICENSE.
import type * as React from "react";
import { cn } from "~/lib/utils";

function Message({
  className,
  align = "start",
  ...props
}: React.ComponentProps<"div"> & { align?: "start" | "end" }) {
  return (
    <div
      data-slot="message"
      data-align={align}
      className={cn(
        "group/message relative flex w-full min-w-0 gap-2 text-sm data-[align=start]:py-0.5 data-[align=end]:flex-row-reverse",
        className,
      )}
      {...props}
    />
  );
}

function MessageContent({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="message-content"
      className={cn(
        "flex w-full min-w-0 flex-col gap-2.5 wrap-break-word group-data-[align=end]/message:items-end group-data-[align=end]/message:gap-1",
        className,
      )}
      {...props}
    />
  );
}

function MessageFooter({
  className,
  revealOnHover = false,
  ...props
}: React.ComponentProps<"div"> & { revealOnHover?: boolean }) {
  return (
    <div
      data-slot="message-footer"
      className={cn(
        "flex max-w-full min-w-0 items-center px-3.5 text-xs font-medium text-muted-foreground group-has-data-[variant=ghost]/message:px-0 group-data-[align=end]/message:justify-end gap-2 tabular-nums",
        revealOnHover &&
          "opacity-0 transition-opacity duration-200 pointer-coarse:opacity-100 focus-within:opacity-100 group-hover/message:opacity-100 has-[[aria-describedby]]:opacity-100",
        className,
      )}
      {...props}
    />
  );
}

export { Message, MessageContent, MessageFooter };
