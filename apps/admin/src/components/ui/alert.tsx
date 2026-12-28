import type { ComponentProps } from "react";

import { cn } from "../../lib/utils";

const TONES = {
  neutral: "bg-card text-foreground dark:bg-input/32",
  warning: "border-warning/32 bg-warning-surface text-warning-foreground",
  error: "border-error/32 bg-error-surface text-error-foreground",
};

/** Says whether it interrupts: `alert` for what just happened, `note` for what was there. */
export function Alert({
  tone = "neutral",
  className,
  ...props
}: ComponentProps<"div"> & {
  readonly tone?: keyof typeof TONES;
  readonly role: "alert" | "note";
}) {
  return (
    <div
      className={cn(
        "rounded-xl border px-3.5 py-3 text-pretty wrap-break-word",
        TONES[tone],
        className,
      )}
      {...props}
    />
  );
}
