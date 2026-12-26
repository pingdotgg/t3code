import type { ComponentProps } from "react";

import { cn } from "../../lib/utils";

export const SETTINGS_ROW_DIVIDERS =
  "*:not-first:border-t *:not-first:border-border/50 [&>[data-slot=settings-row]]:rounded-none";

export function SettingsGroup({
  variant = "grouped",
  divided = true,
  className,
  ...props
}: ComponentProps<"div"> & {
  variant?: "grouped" | "plain";
  divided?: boolean;
}) {
  return (
    <div
      data-slot="settings-group"
      {...props}
      className={cn(
        "relative overflow-visible text-foreground",
        variant === "grouped"
          ? "rounded-xl border border-border/60 bg-card/40 shadow-xs/5"
          : "space-y-1",
        variant === "grouped" && divided && SETTINGS_ROW_DIVIDERS,
        className,
      )}
    />
  );
}
