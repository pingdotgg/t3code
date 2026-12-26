import type { GroupModelMetric, QuotaPoolPace } from "@t3tools/contracts/usage";
import { part, plural, T, useGT, Var } from "gt-react";

import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { cn } from "../../lib/utils";
import {
  formatCompactNumber,
  formatPaceMultiplier,
  formatPoolPercent,
  modelChipColor,
  poolToneColor,
} from "./groupFormatting";
import type { GroupDailyRun } from "./groupMetricsViewModel";

export function PoolRunwayArc({
  remainingPercent,
  reservePercent,
  tone,
}: {
  readonly remainingPercent: number | null;
  readonly reservePercent: number;
  readonly tone: "ok" | "warn" | "over";
}) {
  const gt = useGT();
  const clamped =
    remainingPercent === null || !Number.isFinite(remainingPercent)
      ? 0
      : Math.max(0, Math.min(100, remainingPercent));
  const radius = 38;
  const cx = 50;
  const cy = 48;
  const arcLen = Math.PI * radius;
  const dashOffset = arcLen * (1 - clamped / 100);
  const strokeColor = tone === "over" ? "#ef4444" : tone === "warn" ? "#f59e0b" : "#00b4d8";
  const reserveAngle = Math.PI - (Math.max(0, Math.min(50, reservePercent)) / 100) * Math.PI;
  const rx1 = cx + (radius - 6) * Math.cos(reserveAngle);
  const ry1 = cy - (radius - 6) * Math.sin(reserveAngle);
  const rx2 = cx + (radius + 6) * Math.cos(reserveAngle);
  const ry2 = cy - (radius + 6) * Math.sin(reserveAngle);

  return (
    <svg
      viewBox="0 0 100 58"
      className="h-16 w-28 shrink-0 overflow-visible"
      role="img"
      aria-label={gt`Pool remaining ${{ percent: formatPoolPercent(remainingPercent) }}`}
    >
      <path
        d={`M ${cx - radius} ${cy} A ${radius} ${radius} 0 0 1 ${cx + radius} ${cy}`}
        fill="none"
        stroke="currentColor"
        strokeWidth="8"
        strokeLinecap="round"
        className="text-muted/60"
      />
      {remainingPercent !== null ? (
        <path
          d={`M ${cx - radius} ${cy} A ${radius} ${radius} 0 0 1 ${cx + radius} ${cy}`}
          fill="none"
          stroke={strokeColor}
          strokeWidth="8"
          strokeLinecap="round"
          strokeDasharray={`${arcLen} ${arcLen}`}
          strokeDashoffset={dashOffset}
          className="transition-[stroke-dashoffset] duration-300"
        />
      ) : null}
      {reservePercent > 0 ? (
        <line
          x1={rx1}
          y1={ry1}
          x2={rx2}
          y2={ry2}
          stroke="currentColor"
          strokeWidth="1.5"
          className="text-foreground/70"
        />
      ) : null}
      <text
        x={cx}
        y={cy - 10}
        textAnchor="middle"
        className="fill-foreground text-base font-semibold tabular-nums"
      >
        {formatPoolPercent(remainingPercent)}
      </text>
      <text
        x={cx}
        y={cy + 3}
        textAnchor="middle"
        className="fill-muted-foreground text-3xs font-medium uppercase tracking-wider"
      >
        <T>left</T>
      </text>
    </svg>
  );
}

export function FleetDonutRing({
  running,
  waiting,
  paused,
  settled,
  idle,
}: {
  readonly running: number;
  readonly waiting: number;
  readonly paused: number;
  readonly settled: number;
  readonly idle: number;
}) {
  const gt = useGT();
  const total = running + waiting + paused + settled + idle;
  const segments = [
    { key: "running", count: running, color: "#00b4d8" },
    { key: "waiting", count: waiting, color: "#f59e0b" },
    { key: "paused", count: paused, color: "#8b5cf6" },
    { key: "settled", count: settled, color: "#10b981" },
    { key: "idle", count: idle, color: "#64748b" },
  ].filter((s) => s.count > 0);
  const radius = 26;
  const circumference = 2 * Math.PI * radius;
  let offset = 0;

  return (
    <svg
      viewBox="0 0 68 68"
      className="size-16 shrink-0"
      role="img"
      aria-label={gt`${plural({ count: total }, { one: part`${{ count: total }} thread`, other: part`${{ count: total }} threads` })} across fleet states`}
    >
      <circle
        cx="34"
        cy="34"
        r={radius}
        fill="none"
        stroke="currentColor"
        strokeWidth="7"
        className="text-muted/45"
      />
      {total > 0
        ? segments.map((seg) => {
            const len = (seg.count / total) * circumference;
            const currentOffset = offset;
            offset += len;
            return (
              <circle
                key={seg.key}
                cx="34"
                cy="34"
                r={radius}
                fill="none"
                stroke={seg.color}
                strokeWidth="7"
                strokeDasharray={`${Math.max(len - 1, 0.5)} ${circumference}`}
                strokeDashoffset={-currentOffset}
                transform="rotate(-90 34 34)"
              />
            );
          })
        : null}
      <text
        x="34"
        y="37"
        textAnchor="middle"
        className="fill-foreground text-sm font-semibold tabular-nums"
      >
        {total}
      </text>
      <text
        x="34"
        y="46"
        textAnchor="middle"
        className="fill-muted-foreground text-4xs uppercase tracking-wider"
      >
        <T>threads</T>
      </text>
    </svg>
  );
}

export function MiniRunsSparkbars({
  runs,
  className,
  barColorClass = "bg-primary/70",
}: {
  readonly runs: ReadonlyArray<GroupDailyRun>;
  readonly className?: string;
  readonly barColorClass?: string;
}) {
  const gt = useGT();
  const padded = runs.slice(-7);
  const max = Math.max(1, ...padded.map((d) => d.count));
  const total = padded.reduce((s, d) => s + d.count, 0);
  const days = padded.length;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <div
            className={cn("flex h-7 items-end gap-0.75", className)}
            aria-label={gt`${plural({ count: total }, { one: part`${{ count: total }} completed run`, other: part`${{ count: total }} completed runs` })}`}
          />
        }
      >
        {padded.length === 0 ? (
          <span className="text-xs text-muted-foreground tabular-nums">
            <T>0 runs</T>
          </span>
        ) : (
          padded.map((d) => {
            const pct = d.count === 0 ? 10 : Math.max(18, Math.round((d.count / max) * 100));
            return (
              <span
                key={d.day}
                style={{ height: `${pct}%` }}
                className={cn(
                  "w-2 rounded-xs transition-all",
                  d.count === 0 ? "bg-muted/70" : barColorClass,
                )}
              />
            );
          })
        )}
      </TooltipTrigger>
      <TooltipPopup>
        {gt`${plural({ runs: total }, { one: part`${{ runs: total }} completed run`, other: part`${{ runs: total }} completed runs` })} over ${plural({ days }, { one: part`${{ days }} day`, other: part`${{ days }} days` })}`}
      </TooltipPopup>
    </Tooltip>
  );
}

export function ModelMixBar({
  models,
  className,
}: {
  readonly models: ReadonlyArray<GroupModelMetric>;
  readonly className?: string;
}) {
  const gt = useGT();
  const scored = models
    .map((m) => {
      const tokens = m.inputTokens + m.cachedTokens + m.outputTokens + m.reasoningTokens;
      return {
        model: m,
        weight: tokens > 0 ? tokens : Math.max(m.runs, m.agentTimeMs > 0 ? 1 : 0),
      };
    })
    .filter((x) => x.weight > 0);
  const total = scored.reduce((s, x) => s + x.weight, 0);
  if (total <= 0) {
    return (
      <div
        className={cn("h-2 w-full rounded-full bg-muted/60", className)}
        aria-label={gt`No model activity`}
      />
    );
  }
  const summary = scored
    .slice(0, 3)
    .map((x) => `${x.model.model} ${Math.round((x.weight / total) * 100)}%`)
    .join(", ");
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <div
            className={cn("flex h-2 w-full overflow-hidden rounded-full bg-muted/50", className)}
            role="img"
            aria-label={gt`Model mix: ${{ summary }}`}
          />
        }
      >
        {scored.map((entry) => (
          <span
            key={`${entry.model.provider}:${entry.model.instanceId ?? ""}:${entry.model.model}:${entry.model.poolKey}`}
            style={{
              width: `${Math.max(2, (entry.weight / total) * 100)}%`,
              backgroundColor: modelChipColor(entry.model.model, entry.model.poolKey),
            }}
          />
        ))}
      </TooltipTrigger>
      <TooltipPopup>
        {scored
          .slice(0, 4)
          .map(
            (entry) =>
              `${entry.model.model} (${formatCompactNumber(entry.model.inputTokens + entry.model.cachedTokens + entry.model.outputTokens + entry.model.reasoningTokens)} · ${entry.model.runs}r)`,
          )
          .join(" · ")}
      </TooltipPopup>
    </Tooltip>
  );
}

export function PoolBurn6hChart({
  poolKey,
  buckets,
  budgetPerHour,
  paceMultiplier,
}: {
  readonly poolKey: string;
  readonly buckets: QuotaPoolPace["hourlyBurn6h"];
  readonly budgetPerHour: number | null;
  readonly paceMultiplier: number | null;
}) {
  const gt = useGT();
  const values = buckets.map((b) => b.percentBurned);
  const peak = Math.max(budgetPerHour ?? 0, ...values, 0.5);
  const chartW = 240;
  const chartH = 74;
  const padB = 14;
  const plotH = chartH - padB - 6;
  const count = Math.max(buckets.length, 6);
  const gap = 6;
  const barW = (chartW - gap * (count - 1)) / count;
  const accent = poolToneColor(poolKey);
  const budgetY =
    budgetPerHour !== null && budgetPerHour >= 0
      ? 6 + plotH - Math.min(1, budgetPerHour / peak) * plotH
      : null;

  return (
    <div className="flex flex-col gap-1">
      {budgetPerHour !== null ? (
        <div className="flex items-center justify-end gap-1.5 text-3xs text-muted-foreground tabular-nums">
          <span
            aria-hidden
            className="inline-block h-0 w-3 border-t border-dashed border-foreground/55"
          />
          <span>
            <T>
              1.0× budget (<Var>{budgetPerHour.toFixed(2)}</Var>%/h)
            </T>
          </span>
        </div>
      ) : null}
      <svg
        viewBox={`0 0 ${chartW} ${chartH}`}
        className="h-20 w-full overflow-visible"
        role="img"
        aria-label={gt`6-hour burn chart, pace ${{ pace: formatPaceMultiplier(paceMultiplier) }}`}
      >
        {budgetY !== null ? (
          <line
            x1="0"
            x2={chartW}
            y1={budgetY}
            y2={budgetY}
            stroke="currentColor"
            strokeWidth="1"
            strokeDasharray="4 3"
            className="text-foreground/50"
          />
        ) : null}
        {Array.from({ length: count }).map((_, index) => {
          const bucket = buckets[buckets.length - count + index];
          const val = bucket?.percentBurned ?? 0;
          const h = Math.max(2, (val / peak) * plotH);
          const x = index * (barW + gap);
          const y = 6 + plotH - h;
          const overBudget = budgetPerHour !== null && budgetPerHour > 0 && val > budgetPerHour;
          const hourLabel = bucket
            ? new Date(Date.parse(bucket.bucketStart)).toLocaleTimeString(undefined, {
                hour: "2-digit",
                hour12: false,
              })
            : `-${count - index}h`;
          return (
            <g key={bucket?.bucketStart ?? `slot-${count - index}`}>
              <rect
                x={x}
                y={y}
                width={barW}
                height={h}
                rx="3"
                fill={overBudget ? "#ef4444" : val > 0 ? accent : "currentColor"}
                className={val > 0 ? "opacity-90" : "text-muted/50"}
              >
                <title>{gt`${{ hour: hourLabel }}: ${{ burned: val.toFixed(2) }}% burned`}</title>
              </rect>
              <text
                x={x + barW / 2}
                y={chartH - 1}
                textAnchor="middle"
                className="fill-muted-foreground text-3xs tabular-nums"
              >
                {hourLabel}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}
