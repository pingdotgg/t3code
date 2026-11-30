import { cn } from "../../lib/utils";

const SEGMENTS = 20;
type MeterSize = "sm" | "md" | "tv";

function clampPercent(value: number) {
  return Number.isNaN(value) ? 0 : Math.max(0, Math.min(100, value));
}

export function LedQuotaMeter({
  remainingPercent,
  paceRemainingPercent,
  tone = "default",
  size = "sm",
  ariaLabel,
  ariaDescription,
}: {
  readonly remainingPercent: number;
  readonly paceRemainingPercent?: number | null;
  readonly tone?: "default" | "warning" | "error";
  readonly size?: MeterSize;
  readonly ariaLabel: string;
  readonly ariaDescription?: string | undefined;
}) {
  const remaining = clampPercent(remainingPercent);
  const critical = tone === "error" || remaining <= 10;
  const low = tone === "warning" || remaining <= 20;
  const litColor =
    size === "tv"
      ? critical
        ? "[--tv-led-color:var(--silk-rose)]"
        : low
          ? "[--tv-led-color:var(--silk-amber)]"
          : "[--tv-led-color:var(--silk-green)]"
      : critical
        ? "bg-destructive stock-dark:bg-(--silk-rose)"
        : low
          ? "bg-warning stock-dark:bg-(--silk-amber)"
          : remaining <= 50
            ? "bg-primary stock-dark:bg-(--silk-violet)"
            : "bg-primary stock-dark:bg-linear-to-b stock-dark:from-(--silk-cyan) stock-dark:to-(--silk-green)";
  return (
    <LedMeter
      value={remaining}
      litColor={litColor}
      size={size}
      ariaLabel={ariaLabel}
      ariaDescription={ariaDescription}
      pace={paceRemainingPercent}
    />
  );
}

export function TvLedContextMeter({
  usedPercent,
  ariaLabel,
}: {
  usedPercent: number;
  ariaLabel: string;
}) {
  return (
    <LedMeter
      value={clampPercent(usedPercent)}
      litColor="[--tv-led-color:var(--silk-cyan)]"
      size="tv"
      ariaLabel={ariaLabel}
    />
  );
}

function LedMeter({
  value,
  litColor,
  size,
  ariaLabel,
  ariaDescription,
  pace,
}: {
  value: number;
  litColor: string;
  size: MeterSize;
  ariaLabel: string;
  ariaDescription?: string | undefined;
  pace?: number | null | undefined;
}) {
  const litSegments = Math.round((value / 100) * SEGMENTS);
  const tv = size === "tv";
  const litSegment = tv
    ? "bg-(--tv-led-color) shadow-tv-led"
    : cn(litColor, "stock-dark:shadow-(--silk-led-glow)");
  const unlitSegment = tv
    ? "bg-(--silk-surface-well)"
    : "bg-muted stock-dark:bg-(--silk-surface-well)";
  return (
    <div
      role="meter"
      aria-label={ariaLabel}
      aria-description={ariaDescription}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={value}
      className={cn(
        "relative grid grid-cols-[repeat(20,minmax(0,1fr))]",
        size === "tv"
          ? cn("h-3.5 w-full max-w-64 gap-0.75", litColor)
          : size === "md"
            ? "h-3 gap-px stock-dark:gap-0.5"
            : "h-1.5 gap-px",
      )}
    >
      {Array.from({ length: SEGMENTS }, (_, index) => (
        <span
          key={index}
          aria-hidden
          data-lit={index < litSegments || undefined}
          className={cn(
            tv ? "rounded-tv-led" : "rounded-xs",
            index < litSegments ? litSegment : unlitSegment,
          )}
        />
      ))}
      {pace != null && Number.isFinite(pace) ? (
        <span
          aria-hidden
          className="absolute -inset-y-0.5 w-0.5 -translate-x-1/2 rounded-full bg-foreground ring-1 ring-background"
          style={{ left: `clamp(1px, ${clampPercent(pace)}%, calc(100% - 1px))` }}
        />
      ) : null}
    </div>
  );
}
