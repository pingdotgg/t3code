import { CheckIcon, CircleAlertIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { cn } from "../../lib/utils";

/** What a setup has done, what it is waiting on, and what stopped it, one line each. */
function Root({ className, ...props }: ComponentProps<"ul">) {
  return <ul className={cn("space-y-1.5", className)} {...props} />;
}

function Item({
  state,
  detail,
  className,
  children,
  ...props
}: ComponentProps<"li"> & {
  readonly state: "done" | "current" | "problem";
  /** Set beside the line, quieter: an address, a platform. */
  readonly detail?: ReactNode;
}) {
  return (
    <li
      className={cn(
        "flex items-start gap-2 text-xs",
        state === "problem" ? "text-destructive" : "text-foreground",
        className,
      )}
      {...props}
    >
      <span aria-hidden className="mt-px flex size-4 shrink-0 items-center justify-center">
        {state === "done" ? (
          <CheckIcon className="size-3.5 text-success" />
        ) : state === "problem" ? (
          <CircleAlertIcon className="size-3.5" />
        ) : (
          <span className="size-1.5 rounded-full bg-foreground" />
        )}
      </span>
      <span className="min-w-0">
        {children}
        {detail === undefined ? null : <span className="ml-2 text-muted-foreground">{detail}</span>}
      </span>
    </li>
  );
}

export const SetupChecklist = { Root, Item };
