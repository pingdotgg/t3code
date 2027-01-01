// shadcn/ui base-maia (https://ui.shadcn.com/r/styles/base-maia/trace.json). See shadcn.LICENSE.
import type * as React from "react";
import { cn } from "~/lib/utils";

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./collapsible";
import { ChevronRightIcon } from "lucide-react";

function Trace({
  className,
  compact,
  ...props
}: React.ComponentProps<"div"> & { compact?: boolean }) {
  return (
    <div
      data-slot="trace"
      className={cn(
        "flex w-full min-w-0 flex-col gap-3 *:has-[>[data-slot=trace-line]]:flex *:has-[>[data-slot=trace-line]]:w-fit *:has-[>[data-slot=trace-line]]:max-w-full *:has-[>[data-slot=trace-line]]:min-w-0 *:has-[>[data-slot=trace-line]]:rounded-lg *:has-[>[data-slot=trace-line]]:text-start *:has-[>[data-slot=trace-line]]:outline-none *:has-[>[data-slot=trace-line]]:focus-visible:ring-[3px] *:has-[>[data-slot=trace-line]]:focus-visible:ring-inset *:has-[>[data-slot=trace-line]]:focus-visible:ring-ring/50",
        compact && "gap-1",
        className,
      )}
      {...props}
    />
  );
}

function TraceLine({
  className,
  status,
  ...props
}: React.ComponentProps<"span"> & {
  status?: "running" | "error" | "pending" | undefined;
}) {
  return (
    <span
      data-slot="trace-line"
      data-status={status}
      className={cn(
        "flex w-fit max-w-full min-w-0 items-center gap-2 text-sm text-muted-foreground transition-colors in-[a,button]:cursor-pointer in-[a:hover,button:hover]:text-foreground data-[status=error]:text-destructive data-[status=error]:in-[a:hover,button:hover]:text-destructive data-[status=pending]:text-muted-foreground data-[status=running]:text-foreground",
        className,
      )}
      {...props}
    />
  );
}

function TraceIcon({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="trace-icon"
      aria-hidden="true"
      className={cn(
        "flex size-4 shrink-0 items-center justify-center [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4 [[data-slot=trace-title]~&]:-ms-1",
        className,
      )}
      {...props}
    />
  );
}

function TraceTitle({
  className,
  wrap,
  ...props
}: React.ComponentProps<"span"> & { wrap?: boolean | undefined }) {
  return (
    <span
      data-slot="trace-title"
      className={cn("min-w-0", wrap ? "wrap-anywhere" : "truncate", className)}
      {...props}
    />
  );
}

function TraceDescription({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="trace-description"
      className={cn("shrink-0 text-muted-foreground tabular-nums", className)}
      {...props}
    />
  );
}

function TraceCollapsible({
  className,
  ...props
}: Omit<React.ComponentProps<typeof Collapsible>, "open"> &
  (
    | { open?: undefined }
    | {
        open: boolean;
        onOpenChange: NonNullable<React.ComponentProps<typeof Collapsible>["onOpenChange"]>;
      }
  )) {
  return (
    <Collapsible
      data-slot="trace-collapsible"
      className={cn("flex w-full min-w-0 flex-col", className)}
      {...props}
    />
  );
}

function TraceCollapsibleTrigger({
  className,
  children,
  ...props
}: React.ComponentProps<typeof CollapsibleTrigger>) {
  return (
    <CollapsibleTrigger
      data-slot="trace-collapsible-trigger"
      className={cn(
        "group/trace-collapsible-trigger flex w-fit max-w-full min-w-0 cursor-pointer items-center gap-1 rounded-lg text-start text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-inset focus-visible:ring-ring/50 has-[[data-status=error]]:text-destructive",
        className,
      )}
      {...props}
    >
      {children}
      <TraceIcon className="motion-safe:transition-transform rtl:-scale-x-100 group-aria-expanded/trace-collapsible-trigger:rotate-90">
        <ChevronRightIcon />
      </TraceIcon>
    </CollapsibleTrigger>
  );
}

function TraceCollapsibleContent({
  className,
  compact = false,
  children,
  ...props
}: Omit<React.ComponentProps<typeof CollapsibleContent>, "className"> & {
  className?: string;
  compact?: boolean;
}) {
  return (
    <CollapsibleContent data-slot="trace-collapsible-content" animate={false} {...props}>
      <TraceBranch
        compact={compact}
        className={cn(compact && "motion-safe:animate-step-in", className)}
      >
        {children}
      </TraceBranch>
    </CollapsibleContent>
  );
}

export {
  Trace,
  TraceLine,
  TraceIcon,
  TraceTitle,
  TraceDescription,
  TraceCollapsible,
  TraceCollapsibleTrigger,
  TraceCollapsibleContent,
};

// The timeline virtualizes the trigger and the branch in separate rows.
export function TraceBranch({
  className,
  compact,
  ...props
}: React.ComponentProps<"div"> & { compact?: boolean }) {
  return (
    <div
      data-slot="trace-collapsible-content-inner"
      className={cn(
        "mt-2.5 mb-1 ms-[calc(--spacing(2)-1px)] min-w-0 border-s pe-1 ps-4 leading-relaxed wrap-break-word text-muted-foreground",
        compact && "mt-1.5 mb-0.5 border-border/75 ps-2.5 sm:ps-3.5",
        className,
      )}
      {...props}
    />
  );
}

export function TraceIndicator({ expanded }: { expanded: boolean }) {
  return (
    <TraceIcon>
      <ChevronRightIcon
        className={cn(
          "motion-safe:transition-transform",
          expanded ? "rotate-90" : "rtl:rotate-180",
        )}
      />
    </TraceIcon>
  );
}

export function TraceSection({
  label,
  icon,
  count,
  defaultOpen = false,
  children,
  status,
}: {
  label: React.ReactNode;
  icon: React.ReactNode;
  count?: number;
  defaultOpen?: boolean;
  children: React.ReactNode;
  status?: "running" | "error" | "pending";
}) {
  return (
    <TraceCollapsible defaultOpen={defaultOpen}>
      <TraceCollapsibleTrigger>
        <TraceLine status={status}>
          <TraceIcon>{icon}</TraceIcon>
          <TraceTitle>{label}</TraceTitle>
          {count !== undefined ? <TraceDescription>{count}</TraceDescription> : null}
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent>{children}</TraceCollapsibleContent>
    </TraceCollapsible>
  );
}
