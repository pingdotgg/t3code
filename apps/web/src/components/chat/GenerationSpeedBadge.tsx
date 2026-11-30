import { useAtomValue } from "@effect/atom-react";
import type { RunId, ScopedThreadRef } from "@t3tools/contracts";
import { useGT, useLocale } from "gt-react";
import { cn } from "~/lib/utils";
import { environmentThreadDetails } from "~/state/threads";

export type GenerationSpeedTarget = { thread: ScopedThreadRef; runId: RunId };

export function GenerationSpeedBadge({
  thread,
  runId,
  size = "default",
}: GenerationSpeedTarget & { size?: "default" | "tv" }) {
  const speed = useAtomValue(environmentThreadDetails.generationSpeedAtom(thread, runId));
  const gt = useGT();
  const locale = useLocale();
  if (speed === null) return null;
  const label = gt("Estimated output tokens per second");
  const value = speed.toLocaleString(locale, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full border border-border/70 bg-muted px-1.5 py-0.5 font-mono leading-none text-foreground whitespace-nowrap tabular-nums",
        size === "tv"
          ? "border-(--silk-glass-border) bg-(--silk-surface-well) px-2 text-tv-small text-(--silk-violet)"
          : "text-2xs stock-dark:border-(--silk-glass-border) stock-dark:bg-(--silk-surface-well) stock-dark:text-(--silk-violet)",
      )}
    >
      <span className="sr-only">
        {label}: {value}
      </span>
      <span
        aria-hidden="true"
        className="size-1 rounded-full bg-current stock-dark:bg-(--silk-cyan)"
      />
      <span aria-hidden="true">
        ≈{value} <span className="opacity-80">tok/s</span>
      </span>
    </span>
  );
}
