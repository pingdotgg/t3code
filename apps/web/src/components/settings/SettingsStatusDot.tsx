import { cn } from "../../lib/utils";

const TONE_CLASS_NAMES = {
  success: "bg-success",
  warning: "bg-warning",
  danger: "bg-destructive",
  muted: "bg-muted-foreground/50",
} as const;

export type SettingsStatusTone = keyof typeof TONE_CLASS_NAMES;

/** The dot before a status. The words beside it say the same, so it is hidden from readers. */
export function SettingsStatusDot({ tone }: { readonly tone: SettingsStatusTone }) {
  return (
    <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", TONE_CLASS_NAMES[tone])} />
  );
}
