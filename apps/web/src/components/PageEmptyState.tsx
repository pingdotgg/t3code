import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import { EmptyMedia } from "./ui/empty";

/** A page's empty state: icon, title and line, with hint tiles or actions under them. */
export function PageEmptyState({
  icon,
  media,
  title,
  description,
  children,
  className,
}: {
  icon?: ReactNode;
  /** Replaces the icon tile. */
  media?: ReactNode;
  title: ReactNode;
  description: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "mx-auto flex w-full max-w-150 flex-col items-center gap-7 text-center [&_[data-slot=empty-media]]:mb-0",
        className,
      )}
    >
      {media ?? <EmptyMedia variant="icon">{icon}</EmptyMedia>}
      <div className="flex max-w-120 flex-col gap-1.5">
        <h2 className="text-sm font-semibold text-foreground">{title}</h2>
        <p className="text-balance text-sm text-muted-foreground">{description}</p>
      </div>
      {children}
    </div>
  );
}

/** Equal hint tiles in a row under an empty state, as wide as its text unless `wide`. */
export function PageEmptyTiles({
  title,
  wide = false,
  children,
}: {
  title?: string;
  wide?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={cn("flex w-full flex-col gap-2 text-left", !wide && "max-w-105")}>
      {title ? (
        <h3 className="flex min-h-7 items-center text-sm text-muted-foreground">{title}</h3>
      ) : null}
      <div className="grid gap-3 sm:auto-cols-fr sm:grid-flow-col">{children}</div>
    </div>
  );
}

/** `aside` sits at the tile's top right; children pin to its bottom. */
export function PageEmptyTile({
  icon,
  title,
  description,
  aside,
  children,
}: {
  icon: ReactNode;
  title: ReactNode;
  description: ReactNode;
  aside?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1 rounded-xl border border-border/60 bg-card/40 p-3 shadow-xs/5">
      {aside ? (
        <span className="mb-1 flex items-center justify-between gap-2 text-muted-foreground [&>svg]:size-3.5 [&>svg]:shrink-0">
          {icon}
          {aside}
        </span>
      ) : null}
      <span className="flex items-center gap-2 text-sm text-foreground [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:text-muted-foreground">
        {aside ? null : icon}
        {title}
      </span>
      <span className="text-xs text-muted-foreground">{description}</span>
      {/* A ghost button inside starts on the text edge. */}
      {children ? <div className="mt-auto -ml-2 flex pt-2">{children}</div> : null}
    </div>
  );
}
