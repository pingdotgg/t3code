import { useState, type ComponentProps, type ReactNode } from "react";

import { observeResize } from "../../lib/observeResize";
import { cn } from "../../lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function ThreadDetailsSection({
  headingId,
  title,
  actions,
  separated = true,
  showHeading = true,
  children,
  ...props
}: Omit<ComponentProps<"section">, "className" | "style" | "title" | "aria-labelledby"> & {
  headingId: string;
  title: string;
  actions?: ReactNode;
  separated?: boolean;
  showHeading?: boolean;
}) {
  const [cutOffTitle, setCutOffTitle] = useState<string | null>(null);
  return (
    <section
      {...props}
      aria-labelledby={showHeading ? headingId : undefined}
      aria-label={showHeading ? undefined : title}
      // A row can still render nothing (a fresh draft quiets Git actions), so an empty section
      // collapses, and a divider only follows a section that has content.
      className={cn(
        "px-2 pt-2 pb-2.5 has-[>div:last-child:empty]:hidden",
        separated && "border-border/65 [section:not(:has(>div:last-child:empty))~&]:border-t",
      )}
    >
      <div
        className={cn(
          "mb-1 flex min-h-8 min-w-0 items-center justify-between gap-2 px-2.5",
          !showHeading && "hidden",
        )}
      >
        <SharedTooltipTrigger
          render={
            <h3
              id={headingId}
              ref={(node) => {
                if (node === null || !showHeading) return;
                return observeResize(node, () =>
                  setCutOffTitle(node.scrollWidth > node.clientWidth ? title : null),
                );
              }}
              className="min-w-0 truncate text-2xs font-medium text-muted-foreground select-none"
            />
          }
          label={title}
          align="start"
          disabled={!showHeading || cutOffTitle !== title}
        >
          {title}
        </SharedTooltipTrigger>
        {actions ? <div className="flex shrink-0 items-center gap-1">{actions}</div> : null}
      </div>
      {children}
    </section>
  );
}
