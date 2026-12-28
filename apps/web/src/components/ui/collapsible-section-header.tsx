import type { ComponentProps, ReactNode } from "react";
import { ChevronDownIcon } from "lucide-react";
import { cn } from "../../lib/utils";

const tones = {
  muted: { label: "text-sidebar-muted-foreground", line: "bg-sidebar-border/50" },
  emphasized: { label: "text-sidebar-foreground/80", line: "bg-sidebar-foreground/25" },
  accent: { label: "text-sidebar-foreground", line: "bg-sidebar-foreground/60" },
} as const;

export function CollapsibleSectionHeader({
  children,
  expanded,
  tone = "muted",
  variant = "default",
  accessory,
  ...buttonProps
}: Omit<ComponentProps<"button">, "className" | "style" | "aria-expanded"> & {
  expanded?: boolean | undefined;
  tone?: keyof typeof tones;
  /** `plain` is a bare label with its count beside it, no rule and no chevron. */
  variant?: "default" | "panel" | "plain";
  accessory?: ReactNode;
}) {
  const className = cn(
    "flex w-full items-center rounded-md text-start text-xs font-medium",
    expanded !== undefined
      ? "cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
      : "select-none",
    variant === "panel" ? "ps-2 pe-2.5" : "px-2",
    variant === "plain" ? "h-6 gap-1.5" : "h-8 gap-2",
    tones[tone].label,
    variant === "plain" && expanded !== undefined && "hover:text-sidebar-foreground",
  );
  const content =
    variant === "plain" ? (
      <>
        <span className="min-w-0 truncate">{children}</span>
        {accessory}
      </>
    ) : (
      <>
        <span className="min-w-0 truncate">{children}</span>
        <span
          aria-hidden
          // A header with a trailing count drops its rule so it doesn't read as a leader.
          className={cn("h-px min-w-2 flex-1", tones[tone].line, accessory && "invisible")}
        />
        {accessory}
        {expanded !== undefined ? (
          <ChevronDownIcon
            aria-hidden
            className={cn("size-3 shrink-0 transition-transform", !expanded && "-rotate-90")}
          />
        ) : null}
      </>
    );
  if (expanded === undefined) {
    return <div className={className}>{content}</div>;
  }
  return (
    <button {...buttonProps} type="button" aria-expanded={expanded} className={className}>
      {content}
    </button>
  );
}

export function SectionHeaderStatus({ children }: { children: ReactNode }) {
  return (
    <span className="shrink-0 text-3xs leading-none text-destructive-foreground">{children}</span>
  );
}
