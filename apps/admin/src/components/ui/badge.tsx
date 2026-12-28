import type { ReactNode } from "react";

import { cn } from "../../lib/utils";

const TONES = {
  neutral: "border-input bg-background text-foreground dark:bg-input/32",
  success: "border-transparent bg-success/8 text-success-foreground dark:bg-success/16",
  warning: "border-transparent bg-warning/8 text-warning-foreground dark:bg-warning/16",
  danger: "border-transparent bg-destructive/8 text-destructive-foreground dark:bg-destructive/16",
};
export type Tone = keyof typeof TONES;

export function Badge({
  tone = "neutral",
  dot = false,
  mono = false,
  children,
}: {
  readonly tone?: Tone;
  readonly dot?: boolean;
  readonly mono?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <span
      className={cn(
        "inline-flex h-5 min-w-5 shrink-0 items-center justify-center gap-1.5 rounded-sm border px-[calc(--spacing(1.5)-1px)] text-xs font-medium whitespace-nowrap",
        mono && "font-mono font-normal",
        TONES[tone],
      )}
    >
      {dot && (
        <span
          aria-hidden
          className={cn(
            "size-1.5 rounded-full",
            tone === "neutral" ? "bg-muted-foreground" : "bg-current",
          )}
        />
      )}
      {children}
    </span>
  );
}
