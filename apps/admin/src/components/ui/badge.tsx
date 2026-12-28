import type { ReactNode } from "react";

import { cn } from "../../lib/utils";

const TONES = {
  neutral: "border-border text-muted-foreground",
  success: "border-success/30 bg-success/10 text-success",
  warning: "border-warning/30 bg-warning/10 text-warning",
  danger: "border-danger/30 bg-danger/10 text-danger",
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
        "inline-flex h-5 items-center gap-1.5 rounded-full border px-2 text-xs whitespace-nowrap",
        mono && "rounded-sm px-1.5 font-mono",
        TONES[tone],
      )}
    >
      {dot && <span aria-hidden className="size-1.5 rounded-full bg-current" />}
      {children}
    </span>
  );
}
