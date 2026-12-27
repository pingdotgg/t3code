// shadcn/ui base-mira (https://ui.shadcn.com/r/styles/base-mira/message.json). See shadcn.LICENSE.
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
        "group/message relative p-1 flex w-full min-w-0 gap-1.5 text-sm/relaxed data-[align=end]:flex-row-reverse",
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
        "flex w-full min-w-0 flex-col gap-2 wrap-break-word group-data-[align=end]/message:*:data-slot:self-end",
        className,
      )}
      {...props}
    />
  );
}

export { Message, MessageContent };
