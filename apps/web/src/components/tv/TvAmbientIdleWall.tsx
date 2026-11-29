import { minuteTick } from "@t3tools/client-runtime/clock";
import { scopeProjectRef, scopedProjectKey } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { isListedThreadLineage } from "@t3tools/contracts";
import {
  enumerateDays,
  formatDayShort,
  formatTokens,
  makeWindow,
} from "@t3tools/shared/usageFormat";
import type { MergedUsage, ModelTotals } from "@t3tools/shared/usageMerge";
import { T, useGT, useLocale } from "gt-react";
import { BarChart3Icon, ChartPieIcon, TrendingUpIcon } from "lucide-react";
import { useId, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { useUsage } from "~/state/usage";
import { ProjectFavicon } from "../ProjectFavicon";
import { PROVIDER_PRESENTATION } from "../usage/usageProviders";
import {
  AMBIENT_KICKER,
  AMBIENT_MUTED,
  AMBIENT_PANEL,
  AmbientProviderIcon,
  AmbientQuotaPool,
} from "./TvAmbientShared";
import { useVisibility } from "./tvAmbientVisibility";

const COLORS = ["#f4a9cf", "#b79bff", "#82dfef", "#8f84ab"] as const;
const localDay = new Intl.DateTimeFormat("en-CA", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const readDay = () => localDay.format(new Date(`${minuteTick.getSnapshot()}Z`));
const noSubscription = () => () => {};

export function AmbientIdleWall({
  threads,
  projects,
}: {
  threads: readonly EnvironmentThreadShell[];
  projects: readonly EnvironmentProject[];
}) {
  const gt = useGT();
  const visible = useVisibility();
  const day = useSyncExternalStore(visible ? minuteTick.subscribe : noSubscription, readDay);
  const today = new Date(`${day}T12:00:00`);
  const week = makeWindow(7, today);
  const fortnight = makeWindow(14, today);
  const recent = useUsage(week).shown;
  const recentWindow = recent?.window ?? week;
  const weekDays = enumerateDays(recentWindow.sinceDay, recentWindow.untilDay);
  const activityDays = enumerateDays(fortnight.sinceDay, fortnight.untilDay);
  const dailyTokens = new Map(recent?.merged.daily.map((entry) => [entry.day, entry.totalTokens]));
  const trend = weekDays.map((day) => ({ day, value: dailyTokens.get(day) ?? 0 }));
  const projectCounts = new Map<string, number>();
  const dailyActivity = new Map(activityDays.map((day) => [day, 0]));
  const dateFormat = new Intl.DateTimeFormat("en-CA", {
    timeZone: fortnight.timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  for (const thread of threads) {
    if (!isListedThreadLineage(thread.lineage) || thread.deletedAt || !thread.latestRun) continue;
    const updatedDay = dateFormat.format(new Date(thread.updatedAt));
    const dailyCount = dailyActivity.get(updatedDay);
    if (dailyCount === undefined) continue;
    dailyActivity.set(updatedDay, dailyCount + 1);
    const key = scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId));
    projectCounts.set(key, (projectCounts.get(key) ?? 0) + 1);
  }
  const activity = [...dailyActivity].map(([day, value]) => ({ day, value }));
  const projectActivity = projects
    .flatMap((project) => {
      const key = scopedProjectKey(scopeProjectRef(project.environmentId, project.id));
      const count = projectCounts.get(key);
      return count ? [{ project, key, count }] : [];
    })
    .sort((a, b) => b.count - a.count)
    .slice(0, 3);
  return (
    <section
      data-tv-ambient-view="idle"
      aria-label={gt("Standby data wall")}
      data-tv-ambient-motion="enter"
      className="grid min-h-0 min-w-0 grid-rows-[minmax(0,1.05fr)_minmax(0,1fr)] gap-3 2xl:gap-5"
    >
      <div className="grid min-h-0 min-w-0 grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)] gap-3 2xl:gap-5">
        <TrendChart points={trend} total={recent?.merged.totalTokens} />
        <ModelChart usage={recent?.merged} />
      </div>
      <div className="grid min-h-0 min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-3 2xl:gap-5">
        <ActivityChart points={activity} projects={projectActivity} />
        <AmbientQuotaPool wall />
      </div>
    </section>
  );
}

type Point = { day: string; value: number };
const chartPanel = `${AMBIENT_PANEL} grid gap-2 p-3.5 2xl:gap-3 2xl:p-5`;

function ChartHeader({
  title,
  period,
  icon,
}: {
  title: ReactNode;
  period: ReactNode;
  icon: ReactNode;
}) {
  return (
    <div className="flex min-w-0 items-center justify-between gap-2">
      <h2 className="flex min-w-0 items-center gap-2 font-semibold">
        {icon}
        <span className="truncate">{title}</span>
      </h2>
      <span className={`${AMBIENT_KICKER} shrink-0`}>{period}</span>
    </div>
  );
}

function TrendChart({ points, total }: { points: readonly Point[]; total: number | undefined }) {
  const gt = useGT();
  const locale = useLocale();
  const id = useId();
  const max = Math.max(1, ...points.map(({ value }) => value));
  const coordinates = points.map(({ value }, index) => ({
    x: 10 + (580 * index) / Math.max(1, points.length - 1),
    y: 97 - (value / max) * 77,
  }));
  const first = coordinates[0];
  const last = coordinates.at(-1);
  const peak = coordinates[points.findIndex(({ value }) => value === max)];
  const curve = coordinates.reduce((path, point, index) => {
    const previous = coordinates[index - 1];
    if (!previous) return `M${point.x} ${point.y}`;
    const mid = (previous.x + point.x) / 2;
    return `${path} C${mid} ${previous.y} ${mid} ${point.y} ${point.x} ${point.y}`;
  }, "");
  return (
    <figure
      aria-label={gt("Token usage trend")}
      className={`${chartPanel} grid-rows-[auto_auto_minmax(0,1fr)_auto]`}
    >
      <ChartHeader
        title={<T>Token usage trend</T>}
        period={<T>Last 7 days</T>}
        icon={<TrendingUpIcon className="size-4 shrink-0 text-(--silk-rose)" aria-hidden="true" />}
      />
      <div className="flex items-baseline gap-2">
        <strong className="text-4xl 2xl:text-6xl leading-none font-medium tracking-tight tabular-nums">
          {total === undefined ? "–" : formatTokens(total)}
        </strong>
        <span className={`${AMBIENT_MUTED} text-sm`}>
          <T>Total tokens</T>
        </span>
      </div>
      <svg
        role="img"
        aria-label={gt("Daily total tokens")}
        className="block size-full min-h-0"
        viewBox="0 0 600 106"
        preserveAspectRatio="none"
      >
        <defs>
          <linearGradient id={`${id}-stroke`}>
            <stop stopColor="var(--silk-rose)" />
            <stop offset=".58" stopColor="var(--silk-violet)" />
            <stop offset="1" stopColor="var(--silk-cyan)" />
          </linearGradient>
          <linearGradient id={`${id}-fill`} x2="0" y2="1">
            <stop stopColor="var(--silk-violet)" stopOpacity=".34" />
            <stop offset="1" stopColor="var(--silk-violet)" stopOpacity=".03" />
          </linearGradient>
        </defs>
        {[20, 46, 72, 98].map((y) => (
          <path key={y} d={`M10 ${y}H590`} stroke="var(--silk-soft-edge)" strokeDasharray="3 5" />
        ))}
        {total !== undefined && first && last ? (
          <g key={curve}>
            <path
              data-tv-ambient-motion="enter"
              d={`${curve} L${last.x} 98 H${first.x} Z`}
              fill={`url(#${id}-fill)`}
            />
            <path
              data-tv-ambient-motion="draw"
              className="drop-shadow-(--silk-violet-glyph-glow)"
              d={curve}
              pathLength="100"
              strokeDasharray="100"
              strokeDashoffset="0"
              stroke={`url(#${id}-stroke)`}
              strokeWidth="2.5"
              fill="none"
              vectorEffect="non-scaling-stroke"
            />
            {peak ? (
              <>
                <path
                  d={`M${peak.x} ${peak.y}V98`}
                  stroke="var(--silk-glass-border)"
                  strokeDasharray="3 4"
                />
                <circle
                  data-tv-ambient-motion="peak"
                  cx={peak.x}
                  cy={peak.y}
                  r="7"
                  fill="var(--silk-violet)"
                  fillOpacity=".35"
                />
                <circle cx={peak.x} cy={peak.y} r="3" fill="var(--color-tv-ink)" />
              </>
            ) : null}
          </g>
        ) : null}
      </svg>
      <figcaption className={`${AMBIENT_MUTED} grid grid-cols-7 text-center text-xs 2xl:text-sm`}>
        {points.map(({ day }) => (
          <span key={day}>{formatDayShort(day, locale)}</span>
        ))}
      </figcaption>
    </figure>
  );
}

function ModelChart({ usage }: { usage: MergedUsage | undefined }) {
  const gt = useGT();
  const locale = useLocale();
  const models =
    usage?.models
      .filter((model) => model.totalTokens > 0)
      .toSorted((a, b) => b.totalTokens - a.totalTokens) ?? [];
  const shown: { key: string; name: string; share: number; model?: ModelTotals }[] = models
    .slice(0, models.length > 4 ? 3 : 4)
    .map((model) => ({
      key: `${model.provider}:${model.model}`,
      name: model.model,
      share: model.tokenShare,
      model,
    }));
  if (models.length > 4)
    shown.push({
      key: "others",
      name: gt("Other models"),
      share: models.slice(3).reduce((sum, model) => sum + model.tokenShare, 0),
    });
  const arcs = shown.map((segment, index) => ({
    ...segment,
    start: shown.slice(0, index).reduce((sum, item) => sum + item.share * 100, 0),
    color: COLORS[index],
  }));
  return (
    <section
      aria-label={gt("Model usage distribution")}
      className={`${chartPanel} grid-rows-[auto_minmax(0,1fr)] bg-(image:--tv-ambient-model-bg)`}
    >
      <ChartHeader
        title={<T>Model usage distribution</T>}
        period={<T>Token share</T>}
        icon={<ChartPieIcon className="size-4 shrink-0 text-(--silk-violet)" aria-hidden="true" />}
      />
      <div className="grid min-h-0 grid-cols-[minmax(0,.85fr)_minmax(0,1fr)] items-center gap-3 2xl:gap-5">
        <div className="relative grid h-full min-h-0 min-w-0 place-items-center">
          <svg
            className="absolute inset-0 size-full"
            viewBox="0 0 188 176"
            role="img"
            aria-label={gt("Token share by model")}
          >
            <circle
              cx="94"
              cy="88"
              r="83"
              fill="none"
              stroke="var(--silk-glass-border)"
              strokeDasharray="1 4"
            />
            <circle
              cx="94"
              cy="88"
              r="67"
              fill="none"
              stroke="var(--silk-surface-selected)"
              strokeWidth="19"
            />
            <circle cx="94" cy="88" r="51" fill="none" stroke="var(--silk-soft-edge)" />
            {arcs.map(({ key, start, share, color }) => {
              const dash = Math.max(0.2, share * 100 - (arcs.length > 1 ? 1 : 0));
              return (
                <circle
                  key={`${key}-${start}-${dash}`}
                  cx="94"
                  cy="88"
                  r="67"
                  pathLength="100"
                  fill="none"
                  transform={`rotate(${start * 3.6 - 90} 94 88)`}
                  stroke={color}
                  strokeWidth="19"
                  strokeDasharray={`${dash} 100`}
                  data-tv-ambient-motion="arc"
                  className="drop-shadow-(--silk-violet-glyph-glow)"
                />
              );
            })}
          </svg>
          <div className="relative text-center">
            <p className="text-3xl 2xl:text-5xl leading-none font-medium tracking-tight tabular-nums">
              {usage?.sessions.toLocaleString(locale) ?? "–"}
            </p>
            <p className={`${AMBIENT_MUTED} text-xs 2xl:text-sm`}>
              <T>Sessions</T>
            </p>
          </div>
        </div>
        {arcs.length ? (
          <ul className="grid min-w-0 gap-1.5 2xl:gap-2.5">
            {arcs.map(({ key, name, share, color, model }) => {
              const provider = model ? PROVIDER_PRESENTATION[model.provider] : undefined;
              return (
                <li
                  key={key}
                  className="flex min-w-0 items-center gap-2 border-b border-(--silk-soft-edge) pb-1.5 text-sm 2xl:text-base"
                >
                  <span
                    className="size-2 shrink-0 rounded-full"
                    style={{ background: color }}
                    aria-hidden="true"
                  />
                  {provider ? (
                    <AmbientProviderIcon driver={provider.driverKind} name={provider.label} />
                  ) : null}
                  <span className="min-w-0 flex-1 truncate">{name}</span>
                  <span className={`${AMBIENT_MUTED} shrink-0 font-mono text-xs 2xl:text-sm`}>
                    {Math.round(share * 100)}%
                  </span>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className={`${AMBIENT_MUTED} text-sm`}>
            <T>No model usage reported.</T>
          </p>
        )}
      </div>
    </section>
  );
}

function ActivityChart({
  points,
  projects,
}: {
  points: readonly Point[];
  projects: readonly { project: EnvironmentProject; key: string; count: number }[];
}) {
  const gt = useGT();
  const locale = useLocale();
  const max = Math.max(1, ...points.map(({ value }) => value));
  return (
    <figure
      aria-label={gt("Daily coding activity")}
      className={`${chartPanel} grid-rows-[auto_auto_minmax(0,1fr)_auto]`}
    >
      <ChartHeader
        title={<T>Daily coding activity</T>}
        period={<T>Last 14 days</T>}
        icon={<BarChart3Icon className="size-4 shrink-0 text-(--silk-cyan)" aria-hidden="true" />}
      />
      <p className={`${AMBIENT_MUTED} text-sm`}>
        <strong className="me-2 text-lg text-tv-ink tabular-nums 2xl:text-2xl">
          {points.reduce((sum, point) => sum + point.value, 0).toLocaleString(locale)}
        </strong>
        <T>Updated agent threads</T>
      </p>
      <div
        aria-label={gt("Daily updated agent threads")}
        role="img"
        className="grid min-h-0 grid-cols-[repeat(14,minmax(0,1fr))] items-stretch gap-1.5 2xl:gap-2.5"
      >
        {points.map(({ day, value }, index) => (
          <div
            key={day}
            className="grid min-h-0 grid-rows-[minmax(0,1fr)_auto] gap-1"
            aria-label={`${formatDayShort(day, locale)} · ${value.toLocaleString(locale)}`}
          >
            <div className="relative min-h-0 rounded-t-md border-b border-(--silk-glass-border) bg-(--silk-surface-glass)">
              {value > 0 ? (
                <span
                  key={value}
                  data-tv-ambient-motion="bar"
                  className="absolute inset-0 origin-bottom rounded-t-md bg-linear-to-t from-(--tv-ambient-bar-base) to-(--silk-cyan)"
                  style={
                    {
                      "--tv-ambient-bar-height": value / max,
                      animationDelay: `${index * 22}ms`,
                    } as CSSProperties
                  }
                />
              ) : null}
            </div>
            <span
              className={`${AMBIENT_MUTED} truncate text-center text-3xs tabular-nums 2xl:text-xs`}
            >
              {Number(day.slice(-2))}
            </span>
          </div>
        ))}
      </div>
      <figcaption className="flex min-w-0 gap-2">
        {projects.length ? (
          projects.map(({ project, key, count }) => (
            <span
              key={key}
              className="inline-flex min-w-0 items-center gap-1.5 rounded-full border border-(--silk-soft-edge) bg-(--silk-surface-glass) px-2 py-1 text-xs 2xl:text-sm"
              aria-label={gt("{project}: {count} updated threads", {
                project: project.title,
                count,
              })}
            >
              <ProjectFavicon project={project} className="size-4" />
              <span className="truncate">{project.title}</span>
              <span className={`${AMBIENT_MUTED} shrink-0 tabular-nums`}>{count}</span>
            </span>
          ))
        ) : (
          <span className={`${AMBIENT_MUTED} text-xs`}>
            <T>No project activity in this period.</T>
          </span>
        )}
      </figcaption>
    </figure>
  );
}
