import type { ComponentProps } from "react";

import { cn } from "../../lib/utils";

/** A list or small editor that belongs to the row above it. */
export function SettingsInset({
  divided = false,
  scroll = false,
  className,
  ...props
}: ComponentProps<"div"> & {
  /** Hairlines between children, which then bring their own padding. */
  readonly divided?: boolean;
  readonly scroll?: boolean;
}) {
  return (
    <div
      data-slot="settings-inset"
      {...props}
      className={cn(
        "rounded-lg border border-border/60",
        divided
          ? "overflow-hidden *:not-first:border-t *:not-first:border-border/50"
          : "space-y-3 p-3 sm:p-4",
        scroll && "max-h-80 overflow-y-auto",
        className,
      )}
    />
  );
}
