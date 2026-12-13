import { CheckIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "../../../lib/utils";

/** Pieces shared by the Explore tabs: a titled section, a two-column grid and an item row. */

export function ExploreSection({
  title,
  count,
  action,
  children,
}: {
  title: ReactNode;
  count?: number;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2">
      <div className="flex h-8 items-center justify-between">
        <h2 className="flex items-center gap-2 text-ui font-medium text-foreground">
          {title}
          {count !== undefined ? (
            <span className="text-muted-foreground tabular-nums">{count}</span>
          ) : null}
        </h2>
        {action}
      </div>
      {children}
    </section>
  );
}

export function ExploreGrid({ children }: { children: ReactNode }) {
  return <div className="grid grid-cols-1 gap-x-6 gap-y-1 sm:grid-cols-2">{children}</div>;
}

/** A 40px rounded tile with a letter, an image or an icon, and a check when installed. */
export function ExploreTile({
  children,
  color,
  installed = false,
}: {
  children: ReactNode;
  color?: string;
  installed?: boolean;
}) {
  return (
    <span className="relative flex size-10 shrink-0">
      <span
        className={cn(
          "flex size-10 items-center justify-center overflow-hidden rounded-lg border border-border text-base font-semibold",
          color ? "text-white" : "bg-secondary text-muted-foreground",
        )}
        style={color ? { backgroundColor: color } : undefined}
      >
        {children}
      </span>
      {installed ? (
        <span className="absolute -right-1 -bottom-1 flex size-4 items-center justify-center rounded-full border-2 border-background bg-primary text-primary-foreground">
          <CheckIcon className="size-2.5" strokeWidth={3} />
        </span>
      ) : null}
    </span>
  );
}

export function ExploreItem({
  tile,
  title,
  description,
  trailing,
  onClick,
}: {
  tile: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  trailing?: ReactNode;
  onClick?: () => void;
}) {
  const Tag = onClick ? "button" : "div";
  return (
    <Tag
      type={onClick ? "button" : undefined}
      onClick={onClick}
      className={cn(
        "-mx-2 flex min-w-0 items-center gap-3 rounded-lg px-2 py-2.5 text-left outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset",
        onClick && "cursor-pointer hover:bg-accent",
      )}
    >
      {tile}
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-ui font-medium text-foreground">{title}</span>
        {description ? (
          <span className="truncate text-ui text-muted-foreground">{description}</span>
        ) : null}
      </span>
      {trailing ? (
        <span className="flex shrink-0 items-center text-xs text-muted-foreground">{trailing}</span>
      ) : null}
    </Tag>
  );
}

export function ExploreNotice({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-24 items-center justify-center rounded-lg border border-dashed border-border px-4 text-center text-ui text-muted-foreground">
      {children}
    </div>
  );
}
