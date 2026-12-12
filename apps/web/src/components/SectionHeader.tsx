import type { ReactNode } from "react";

import { cn } from "../lib/utils";

type SectionHeaderLevel = 2 | 3 | 4;

/**
 * The title line of a page section: a rule above it, the title, an optional meta line and a
 * control beside them. The level is the caller's, because a section's place in the outline
 * depends on what encloses it, and a skipped level breaks screen reader navigation.
 */
export function SectionHeader({
  title,
  meta,
  aside,
  level = 2,
  id,
  tabIndex,
  className,
}: {
  readonly title: ReactNode;
  readonly meta?: ReactNode;
  readonly aside?: ReactNode;
  readonly level?: SectionHeaderLevel;
  readonly id?: string;
  /** -1 lets a page move focus here after an update, such as a retry that clears an error. */
  readonly tabIndex?: -1;
  readonly className?: string;
}) {
  const Heading = `h${level}` as const;
  return (
    <div
      className={cn(
        "flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-t border-border/70 pt-4",
        className,
      )}
    >
      <div className="min-w-0 grow">
        <Heading
          id={id}
          tabIndex={tabIndex}
          className="text-sm font-semibold tracking-tight text-foreground"
        >
          {title}
        </Heading>
        {meta ? <p className="mt-1 text-xs text-muted-foreground">{meta}</p> : null}
      </div>
      {aside}
    </div>
  );
}
