import type * as React from "react";

import { cn } from "@/lib/utils";

/** Underlined section tabs matching Conn's API panel chrome. */
export function ApiTabs<T extends string>({
  value,
  tabs,
  onChange,
  trailing,
  className,
}: {
  className?: string;
  value: T;
  tabs: ReadonlyArray<{
    readonly id: T;
    readonly label: string;
    readonly count?: number;
    readonly dot?: boolean;
  }>;
  onChange: (tab: T) => void;
  trailing?: React.ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex h-9 shrink-0 items-stretch gap-4 border-b border-shell-divider px-3",
        className,
      )}
    >
      {tabs.map((tab) => {
        const active = value === tab.id;
        return (
          <button
            key={tab.id}
            type="button"
            onClick={() => onChange(tab.id)}
            className={cn(
              "relative flex cursor-pointer items-center gap-1.5 text-ui outline-none transition-colors focus-visible:text-foreground",
              active ? "text-foreground" : "text-muted-foreground hover:text-foreground",
            )}
          >
            <span>{tab.label}</span>
            {tab.count ? (
              <span className="text-xs text-muted-foreground tabular-nums">{tab.count}</span>
            ) : tab.dot ? (
              <span className="size-1.5 rounded-full bg-primary" />
            ) : null}
            {active ? (
              <span className="absolute inset-x-0 -bottom-px h-0.5 rounded-full bg-primary" />
            ) : null}
          </button>
        );
      })}
      {trailing ? <div className="ms-auto flex min-w-0 items-center gap-2">{trailing}</div> : null}
    </div>
  );
}
