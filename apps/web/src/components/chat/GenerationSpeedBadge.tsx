import { useAtomValue } from "@effect/atom-react";
import type { RunId, ScopedThreadRef } from "@t3tools/contracts";
import { useGT, useLocale } from "gt-react";
import { useEffect, useEffectEvent, useRef } from "react";
import { cn } from "~/lib/utils";
import { environmentThreadDetails } from "~/state/threads";

export type GenerationSpeedTarget = { thread: ScopedThreadRef; runId: RunId };

const ANNOUNCEMENT_INTERVAL_MS = 10_000;

export function GenerationSpeedBadge({
  thread,
  runId,
  size = "default",
  className,
}: GenerationSpeedTarget & { size?: "default" | "tv"; className?: string }) {
  const speed = useAtomValue(environmentThreadDetails.generationSpeedAtom(thread, runId));
  const gt = useGT();
  const locale = useLocale();
  const value = speed?.toLocaleString(locale, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const announcementKey =
    value === undefined ? null : JSON.stringify([thread.environmentId, thread.threadId, runId]);
  const liveRegion = useRef<HTMLSpanElement>(null);
  const readAnnouncement = useEffectEvent(() =>
    value === undefined ? "" : `${gt("Estimated output tokens per second")}: ${value}`,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes sampled readings to the persistent live region without announcing each visual update
  useEffect(() => {
    const region = liveRegion.current;
    if (!region || announcementKey === null) return;
    const announce = () => {
      const message = readAnnouncement();
      if (region.textContent !== message) region.textContent = message;
    };
    announce();
    const timer = window.setInterval(announce, ANNOUNCEMENT_INTERVAL_MS);
    return () => {
      window.clearInterval(timer);
      region.textContent = "";
    };
  }, [announcementKey]);

  return (
    <>
      <span ref={liveRegion} aria-live="polite" aria-atomic="true" className="sr-only" />
      {value !== undefined ? (
        <span
          aria-hidden="true"
          className={cn(
            "inline-flex shrink-0 items-center gap-1 rounded-full border border-border/70 bg-muted px-1.5 py-0.5 font-mono leading-none text-foreground whitespace-nowrap tabular-nums",
            size === "tv"
              ? "border-(--silk-glass-border) bg-(--silk-surface-well) px-2 text-tv-small text-(--silk-violet)"
              : "text-2xs stock-dark:border-(--silk-glass-border) stock-dark:bg-(--silk-surface-well) stock-dark:text-(--silk-violet)",
            className,
          )}
        >
          <span className="size-1 rounded-full bg-current stock-dark:bg-(--silk-cyan)" />
          <span>
            ≈{value} <span className="opacity-80">tok/s</span>
          </span>
        </span>
      ) : null}
    </>
  );
}
