import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { UsageOutputSpeed, UsageOutputSpeedPoint } from "@t3tools/contracts/usage";
import { formatCount, formatTokens, usageProviderForDriver } from "@t3tools/shared/usageFormat";
import { useGT, useLocale } from "gt-react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CalendarDaysIcon,
  CalendarIcon,
  ClockIcon,
  InfoIcon,
  MinusIcon,
  ZapIcon,
} from "lucide-react";
import { useId, useState } from "react";

import { Button } from "~/components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { Skeleton } from "~/components/ui/skeleton";
import { cn } from "~/lib/utils";
import { useUsageOutputSpeed } from "~/state/usage";

type SpeedWindowId = "24h" | "7d" | "30d";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const SPEED_WINDOWS: readonly {
  readonly id: SpeedWindowId;
  readonly spanMs: number;
  readonly buckets: number;
  readonly icon: typeof ClockIcon;
}[] = [
  { id: "24h", spanMs: DAY_MS, buckets: 28, icon: ClockIcon },
  { id: "7d", spanMs: 7 * DAY_MS, buckets: 28, icon: CalendarIcon },
  { id: "30d", spanMs: 30 * DAY_MS, buckets: 30, icon: CalendarDaysIcon },
];

interface SparkCoordinate {
  readonly x: number;
  readonly y: number;
  readonly point: UsageOutputSpeedPoint;
}

const SPARK_WIDTH = 320;
const SPARK_HEIGHT = 68;
const SPARK_PAD_X = 4;
const SPARK_PAD_TOP = 6;
const SPARK_PAD_BOTTOM = 6;

function buildSmoothPath(coords: readonly SparkCoordinate[]): string {
  if (coords.length === 0) return "";
  if (coords.length === 1) {
    const p = coords[0]!;
    return `M ${p.x.toFixed(1)} ${p.y.toFixed(1)}`;
  }
  if (coords.length === 2) {
    const [a, b] = coords;
    return `M ${a!.x.toFixed(1)} ${a!.y.toFixed(1)} L ${b!.x.toFixed(1)} ${b!.y.toFixed(1)}`;
  }
  const tension = 0.25;
  let d = `M ${coords[0]!.x.toFixed(1)} ${coords[0]!.y.toFixed(1)}`;
  for (let i = 0; i < coords.length - 1; i++) {
    const p0 = coords[Math.max(0, i - 1)]!;
    const p1 = coords[i]!;
    const p2 = coords[i + 1]!;
    const p3 = coords[Math.min(coords.length - 1, i + 2)]!;
    const cp1x = p1.x + (p2.x - p0.x) * tension;
    const cp1y = Math.max(
      SPARK_PAD_TOP,
      Math.min(SPARK_HEIGHT - SPARK_PAD_BOTTOM, p1.y + (p2.y - p0.y) * tension),
    );
    const cp2x = p2.x - (p3.x - p1.x) * tension;
    const cp2y = Math.max(
      SPARK_PAD_TOP,
      Math.min(SPARK_HEIGHT - SPARK_PAD_BOTTOM, p2.y - (p3.y - p1.y) * tension),
    );
    d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
  }
  return d;
}

function buildAreaPath(linePath: string, coords: readonly SparkCoordinate[]): string {
  if (!linePath || coords.length < 2) return "";
  const first = coords[0]!;
  const last = coords[coords.length - 1]!;
  return `${linePath} L ${last.x.toFixed(1)} ${SPARK_HEIGHT} L ${first.x.toFixed(1)} ${SPARK_HEIGHT} Z`;
}

function formatDurationShort(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  if (mins < 60) return `${mins}m ${sec % 60}s`;
  const hours = Math.floor(mins / 60);
  return `${hours}h ${mins % 60}m`;
}

function SpeedSparkline({
  points,
  bucketCount,
  locale,
  ariaLabel,
}: {
  readonly points: readonly UsageOutputSpeedPoint[];
  readonly bucketCount: number;
  readonly locale: string;
  readonly ariaLabel: string;
}) {
  const gradientId = useId();
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const gt = useGT();

  if (points.length === 0) {
    return (
      <div
        data-slot="output-speed-sparkline-empty"
        className="flex h-16 items-center justify-center rounded-md border border-dashed border-border/50 text-2xs text-muted-foreground"
      >
        {gt`No speed samples in this window yet`}
      </div>
    );
  }

  const values = points.map((p) => p.tokPerSec);
  const minVal = Math.min(...values);
  const maxVal = Math.max(...values);
  const range = Math.max(maxVal - minVal, Math.max(maxVal * 0.2, 5));
  const floorVal = Math.max(0, minVal - range * 0.15);
  const ceilVal = maxVal + range * 0.1;
  const denom = Math.max(1, ceilVal - floorVal);
  const usableW = SPARK_WIDTH - SPARK_PAD_X * 2;
  const usableH = SPARK_HEIGHT - SPARK_PAD_TOP - SPARK_PAD_BOTTOM;
  const maxBucket = Math.max(1, bucketCount - 1);

  const coords: SparkCoordinate[] = points.map((point, index) => {
    const xRatio =
      points.length === 1
        ? 0.5
        : bucketCount > 1
          ? Math.max(0, Math.min(1, point.bucketIndex / maxBucket))
          : index / (points.length - 1);
    const yRatio = Math.max(0, Math.min(1, (point.tokPerSec - floorVal) / denom));
    return {
      x: SPARK_PAD_X + xRatio * usableW,
      y: SPARK_PAD_TOP + (1 - yRatio) * usableH,
      point,
    };
  });

  const linePath = buildSmoothPath(coords);
  const areaPath = buildAreaPath(linePath, coords);
  const active = hoveredIdx !== null ? (coords[hoveredIdx] ?? null) : null;
  const timeFmt = new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  const numFmt = new Intl.NumberFormat(locale, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });

  return (
    <div className="flex flex-col gap-1.5">
      <div className="relative h-[68px] w-full">
        <svg
          data-slot="output-speed-sparkline"
          viewBox={`0 0 ${SPARK_WIDTH} ${SPARK_HEIGHT}`}
          preserveAspectRatio="none"
          role="img"
          aria-label={ariaLabel}
          className="h-full w-full overflow-visible"
          style={{ color: "#8b7cf6" }}
          onMouseLeave={() => setHoveredIdx(null)}
        >
          <defs>
            <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="currentColor" stopOpacity="0.28" />
              <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
            </linearGradient>
          </defs>
          {areaPath ? <path d={areaPath} fill={`url(#${gradientId})`} /> : null}
          {linePath && coords.length >= 2 ? (
            <path
              d={linePath}
              fill="none"
              stroke="currentColor"
              strokeWidth="2.25"
              strokeLinecap="round"
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
          ) : null}
          {coords.map((coord, idx) => {
            const isHovered = hoveredIdx === idx;
            const showDot = coords.length <= 4 || isHovered;
            return (
              <g key={coord.point.bucketIndex}>
                {showDot ? (
                  <circle
                    cx={coord.x}
                    cy={coord.y}
                    r={isHovered ? 4 : 3}
                    fill="currentColor"
                    stroke="var(--background)"
                    strokeWidth="1.5"
                  />
                ) : null}
                <rect
                  x={Math.max(0, coord.x - 10)}
                  y={0}
                  width={20}
                  height={SPARK_HEIGHT}
                  fill="transparent"
                  className="cursor-crosshair"
                  onMouseEnter={() => setHoveredIdx(idx)}
                />
              </g>
            );
          })}
        </svg>
      </div>
      <div className="flex min-h-4 items-center justify-between gap-2 text-2xs text-muted-foreground tabular-nums">
        {active ? (
          <>
            <span className="font-medium text-foreground">
              {gt`${{ speed: numFmt.format(active.point.tokPerSec) }} tok/s`}
            </span>
            <span className="truncate">
              {gt`${{ tokens: formatTokens(active.point.outputTokens, locale) }} out · ${{ turns: formatCount(active.point.samples, locale) }} · ${{ at: timeFmt.format(new Date(active.point.startMs)) }}`}
            </span>
          </>
        ) : (
          <>
            <span>{gt`${{ min: numFmt.format(minVal) }}–${{ max: numFmt.format(maxVal) }} tok/s`}</span>
            <span>{gt`${{ count: formatCount(points.length, locale) }} active intervals`}</span>
          </>
        )}
      </div>
    </div>
  );
}

export function UsageOutputSpeedCard({
  selectedEnvironmentIds,
  provider = null,
  now,
}: {
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly provider?: ServerProvider["driver"] | null;
  readonly now: number;
}) {
  const [windowId, setWindowId] = useState<SpeedWindowId>("24h");
  const activeWindow = SPEED_WINDOWS.find((item) => item.id === windowId) ?? SPEED_WINDOWS[0]!;
  // Snap to the nearest minute so the query key stays stable across renders until Refresh.
  const untilMs = Math.floor(now / 60_000) * 60_000;
  const sinceMs = untilMs - activeWindow.spanMs;

  const { merged, isPending, hasError } = useUsageOutputSpeed(
    selectedEnvironmentIds,
    {
      sinceTime: new Date(sinceMs).toISOString(),
      untilTime: new Date(untilMs).toISOString(),
      buckets: activeWindow.buckets,
    },
    true,
  );

  return (
    <UsageOutputSpeedCardView
      merged={merged}
      isPending={isPending}
      hasError={hasError}
      provider={provider}
      windowId={windowId}
      onWindowChange={setWindowId}
    />
  );
}

export function UsageOutputSpeedCardView({
  merged,
  isPending,
  hasError,
  provider = null,
  windowId,
  onWindowChange,
}: {
  readonly merged: UsageOutputSpeed | null;
  readonly isPending: boolean;
  readonly hasError: boolean;
  readonly provider?: ServerProvider["driver"] | null;
  readonly windowId: SpeedWindowId;
  readonly onWindowChange: (next: SpeedWindowId) => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const activeWindow = SPEED_WINDOWS.find((item) => item.id === windowId) ?? SPEED_WINDOWS[0]!;

  const normalizedFilter = provider ? (usageProviderForDriver(provider) ?? String(provider)) : null;
  const series =
    merged === null
      ? null
      : normalizedFilter === null
        ? merged
        : (merged.byProvider.find((entry) => entry.provider === normalizedFilter) ?? {
            tokPerSec: null,
            previousTokPerSec: null,
            percentChange: null,
            sampleCount: 0,
            previousSampleCount: 0,
            totalOutputTokens: 0,
            totalDurationMs: 0,
            points: [],
          });

  const numFmt = new Intl.NumberFormat(locale, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const pctFmt = new Intl.NumberFormat(locale, {
    maximumFractionDigits: 0,
  });

  const tokPerSec = series?.tokPerSec ?? null;
  const percentChange = series?.percentChange ?? null;
  const isPositive = percentChange !== null && percentChange > 0;
  const isNegative = percentChange !== null && percentChange < 0;

  const windowLabels: Record<SpeedWindowId, string> = {
    "24h": gt`24h`,
    "7d": gt`7d`,
    "30d": gt`30d`,
  };

  const sparkSummary =
    tokPerSec !== null
      ? gt`Output speed: ${{ speed: numFmt.format(tokPerSec) }} tok/s over the last ${{ window: windowLabels[windowId] }}`
      : gt`Output speed sparkline: no data`;

  return (
    <section
      data-slot="usage-output-speed"
      aria-label={gt`Output speed`}
      className="@container/speed flex min-w-0 flex-col gap-3 rounded-xl border border-border/60 bg-muted/25 px-4 py-3.5 tabular-nums"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <ZapIcon className="size-4 shrink-0" style={{ color: "#8b7cf6" }} aria-hidden />
          <h2 className="text-sm font-medium text-foreground">{gt`Output speed`}</h2>
          <Popover>
            <PopoverTrigger
              openOnHover
              render={<Button size="icon-micro" variant="ghost-muted" />}
              aria-label={gt`About output speed`}
            >
              <InfoIcon aria-hidden />
            </PopoverTrigger>
            <PopoverPopup side="top" padding="compact" tooltipStyle>
              <div className="max-w-xs space-y-1 text-xs">
                <p className="text-foreground">
                  {gt`Weighted output tokens per second across completed turns and OMP sessions, compared with the immediately preceding window.`}
                </p>
                {series && series.sampleCount > 0 ? (
                  <p className="text-muted-foreground tabular-nums">
                    {gt`${{ tokens: formatTokens(series.totalOutputTokens, locale) }} output tokens · ${{ turns: formatCount(series.sampleCount, locale) }} turns · ${{ duration: formatDurationShort(series.totalDurationMs) }}`}
                  </p>
                ) : null}
                {merged ? (
                  <p className="text-muted-foreground">
                    {merged.engine === "blood"
                      ? gt`Engine: Blood native helper`
                      : gt`Engine: Server fallback`}
                  </p>
                ) : null}
              </div>
            </PopoverPopup>
          </Popover>
        </div>

        <div
          role="group"
          aria-label={gt`Output speed window`}
          className="flex items-center gap-0.5 rounded-lg bg-muted p-0.5"
        >
          {SPEED_WINDOWS.map(({ id, icon: Icon }) => (
            <Button
              key={id}
              size="compact"
              variant={windowId === id ? "outline" : "ghost-muted"}
              aria-pressed={windowId === id}
              onClick={() => onWindowChange(id)}
            >
              <Icon className="size-3.5" aria-hidden />
              {windowLabels[id]}
            </Button>
          ))}
        </div>
      </div>

      {isPending ? (
        <div
          data-slot="output-speed-loading"
          className="grid grid-cols-1 gap-3 @xl/speed:grid-cols-[15rem_minmax(0,1fr)] @xl/speed:items-center"
        >
          <div className="flex flex-col gap-2">
            <Skeleton className="h-8 w-36" />
            <Skeleton className="h-5 w-40" />
          </div>
          <Skeleton className="h-16 w-full" />
        </div>
      ) : hasError ? (
        <p className="text-xs text-muted-foreground">
          {gt`Could not read output speed for the selected environment.`}
        </p>
      ) : tokPerSec === null ? (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-baseline gap-1.5">
            <span className="text-3xl leading-none font-semibold text-muted-foreground">--</span>
            <span className="text-base text-muted-foreground">{gt`tok/s`}</span>
          </div>
          <p className="text-xs text-muted-foreground">
            {gt`No timed turns recorded in the last ${{ window: windowLabels[windowId] }}.`}
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 @xl/speed:grid-cols-[15rem_minmax(0,1fr)] @xl/speed:items-end">
          <div className="flex flex-col gap-2">
            <div className="flex items-baseline gap-1.5">
              <span
                data-slot="output-speed-value"
                className="text-3xl leading-none font-semibold tracking-tight text-foreground"
              >
                {numFmt.format(tokPerSec)}
              </span>
              <span className="text-base font-normal text-muted-foreground">{gt`tok/s`}</span>
            </div>

            <div className="flex flex-wrap items-center gap-2 text-xs">
              {percentChange !== null ? (
                <>
                  <span
                    data-slot="output-speed-delta"
                    dir="ltr"
                    className={cn(
                      "inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-medium",
                      isPositive && "bg-success/15 text-success-foreground",
                      isNegative && "bg-destructive/15 text-destructive-foreground",
                      !isPositive && !isNegative && "bg-muted text-muted-foreground",
                    )}
                  >
                    {isPositive ? (
                      <ArrowUpIcon className="size-3.5" aria-hidden />
                    ) : isNegative ? (
                      <ArrowDownIcon className="size-3.5" aria-hidden />
                    ) : (
                      <MinusIcon className="size-3.5" aria-hidden />
                    )}
                    {`${pctFmt.format(Math.abs(percentChange))}%`}
                  </span>
                  <span className="text-muted-foreground">{gt`vs previous`}</span>
                </>
              ) : (
                <span className="text-muted-foreground">{gt`No previous baseline`}</span>
              )}
            </div>
          </div>

          <SpeedSparkline
            points={series?.points ?? []}
            bucketCount={merged?.bucketCount ?? activeWindow.buckets}
            locale={locale}
            ariaLabel={sparkSummary}
          />
        </div>
      )}
    </section>
  );
}
