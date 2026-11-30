import { quotaProviderBrand } from "@t3tools/client-runtime/provider-clients";
import { isListedThreadLineage } from "@t3tools/contracts";
import { refreshUsageLimits } from "@t3tools/client-runtime/state/usage";
import {
  enumerateDays,
  enumerateHourStarts,
  formatDayShort,
  formatHourShort,
  formatTokens,
  makeWindow,
} from "@t3tools/shared/usageFormat";
import {
  collectDashboardLimitPools,
  displayLimitWindows,
  paceRemainingPercent,
} from "@t3tools/shared/usageLimits";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { msg, T, useGT, useLocale, useMessages } from "gt-react";
import { ActivityIcon, LayersIcon, MessageSquareIcon, RefreshCwIcon, BotIcon } from "lucide-react";
import { useId, useState } from "react";
import { providerClients } from "~/components/settings/providerDriverMeta";
import { useNowMinute } from "~/hooks/useNowMinute";
import { useProjects, useQuietThreadShells } from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useUsage } from "~/state/usage";
import { useAtomCommand } from "~/state/use-atom-command";
import { AmbientProviderIcon } from "./TvAmbientShared";
import { TV_MUTED, TvButton, TvQuotaMeter } from "./TvControls";
import { TvCard, TvEmpty, TvNoHost, TvPage } from "./TvPage";
import { useConnectedTvProviderPresentations } from "./tvUsageData";

const RANGES = [
  { days: 1, label: msg("Today", { $context: "usage date range" }) },
  { days: 7, label: msg("Last 7 days") },
  { days: 30, label: msg("Last 30 days") },
] as const;

function usageWindow(days: number, now = new Date()) {
  if (days !== 1) return makeWindow(days, now);
  const window = makeWindow(1, now, "hour");
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return { ...window, sinceDay: window.untilDay, sinceTime: midnight.toISOString() };
}

export function TvUsagePage() {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const { environments, isReady } = useEnvironments();
  const [selection, setSelection] = useState(() => ({ days: 7, window: usageWindow(7) }));
  const [refreshing, setRefreshing] = useState(false);
  const [failed, setFailed] = useState(false);
  const usage = useUsage(selection.window);
  const available = useConnectedTvProviderPresentations();
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const minute = useNowMinute();
  const now = Date.parse(`${minute}Z`);
  const pools = collectDashboardLimitPools(available, now);
  const quotaWindows = pools.flatMap((pool) => pool.windows);
  const quotaMinimum = quotaWindows.length
    ? Math.min(...quotaWindows.map((entry) => entry.remainingPercent))
    : null;
  const answered = usage.shown?.merged;
  const shown = usage.shown?.window ?? selection.window;
  const top = answered?.models.reduce<NonNullable<typeof answered>["models"][number] | undefined>(
    (current, entry) => (!current || entry.totalTokens > current.totalTokens ? entry : current),
    undefined,
  );
  const hourly = shown.resolution === "hour" && shown.sinceTime && shown.untilTime;
  const totalsByKey = new Map(
    hourly
      ? answered?.hourly.map((entry) => [entry.hourStart, entry.totalTokens])
      : answered?.daily.map((entry) => [entry.day, entry.totalTokens]),
  );
  const keys =
    hourly && shown.sinceTime && shown.untilTime
      ? enumerateHourStarts(shown.sinceTime, shown.untilTime)
      : enumerateDays(shown.sinceDay, shown.untilDay);
  const points = keys.map((key) => ({
    name: hourly
      ? formatHourShort(key, shown.timeZone, undefined, locale)
      : formatDayShort(key, locale),
    value: totalsByKey.get(key) ?? 0,
  }));

  async function refresh() {
    if (refreshing) return;
    const window = usageWindow(selection.days);
    setSelection({ days: selection.days, window });
    setRefreshing(true);
    setFailed(false);
    const results = await Promise.allSettled([
      usage.refresh(window),
      ...[...available].flatMap(([environmentId, host]) =>
        host.serverConfig
          ? [
              refreshUsageLimits(
                environmentId,
                () => refreshProviders({ environmentId, input: {} }),
                false,
              ),
            ]
          : [],
      ),
    ]);
    setFailed(
      results.some(
        (result) =>
          result.status === "rejected" ||
          (typeof result.value === "object" &&
            result.value !== null &&
            "_tag" in result.value &&
            result.value._tag === "Failure"),
      ),
    );
    setRefreshing(false);
  }

  return (
    <TvPage
      path="/tv/usage"
      title={gt("Model usage and live quotas")}
      description={gt("Usage history and quota windows reported by your hosts.")}
      actions={
        <div className="flex flex-wrap gap-2">
          <div role="group" aria-label={gt("Usage date range")} className="flex flex-wrap gap-2">
            {RANGES.map((range) => (
              <TvButton
                key={range.days}
                compact
                aria-pressed={selection.days === range.days}
                disabled={refreshing}
                onClick={() => setSelection({ days: range.days, window: usageWindow(range.days) })}
              >
                {m(range.label)}
              </TvButton>
            ))}
          </div>
          <TvButton
            silk
            compact
            onClick={() => void refresh()}
            disabled={refreshing || available.size === 0}
          >
            <RefreshCwIcon className="size-5" aria-hidden="true" />
            {refreshing ? <T>Refreshing…</T> : <T>Refresh usage and quotas</T>}
          </TvButton>
        </div>
      }
    >
      {isReady && !environments.some((environment) => environment.entry.enabled) ? (
        <TvNoHost />
      ) : (
        <>
          {failed ? (
            <p role="alert" className="text-(--silk-rose)">
              <T>Some hosts could not be refreshed.</T>
            </p>
          ) : null}
          {usage.isPartial || (usage.shown !== null && usage.shown.window !== selection.window) ? (
            <p role="status" className={TV_MUTED}>
              <T>
                Some usage is still loading or unavailable. The last available figures are shown.
              </T>
            </p>
          ) : null}
          <div className="grid shrink-0 grid-cols-2 gap-3 xl:grid-cols-4">
            <TvUsageKpi
              label={gt("Total tokens")}
              value={answered ? formatTokens(answered.totalTokens) : "–"}
              icon={LayersIcon}
              note={
                answered
                  ? gt("{input} input · {output} output", {
                      input: formatTokens(
                        answered.uncachedInputTokens +
                          answered.cachedInputTokens +
                          answered.cacheCreationTokens,
                      ),
                      output: formatTokens(answered.outputTokens),
                    })
                  : undefined
              }
            />
            <TvUsageKpi
              label={gt("Recorded sessions")}
              value={answered ? answered.sessions.toLocaleString(locale) : "–"}
              icon={MessageSquareIcon}
            />
            <TvUsageKpi
              label={gt("Top model by tokens")}
              value={top?.model ?? "–"}
              icon={BotIcon}
              compactValue
              note={
                top
                  ? gt("{percent}% of tokens", { percent: Math.round(top.tokenShare * 100) })
                  : undefined
              }
            />
            <TvUsageKpi
              label={gt("Lowest remaining quota")}
              value={quotaMinimum === null ? "–" : `${quotaMinimum}%`}
              icon={ActivityIcon}
              note={
                pools.length
                  ? gt(
                      "{count, plural, one {{count} provider reporting} other {{count} providers reporting}}",
                      { count: pools.length },
                    )
                  : undefined
              }
            />
          </div>
          <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-[minmax(0,1.55fr)_minmax(17rem,1fr)] lg:grid-rows-[minmax(0,1fr)]">
            <div className="flex min-h-0 min-w-0 flex-col gap-3">
              <TvCard className="shrink-0 space-y-2 py-3">
                <h2 className="text-tv-title font-semibold">
                  <T>Token usage trend</T>
                </h2>
                {answered ? (
                  <TvUsageTrend points={points} />
                ) : (
                  <TvEmpty pending={!isReady || usage.isPending}>
                    <T>No usage data is available for this connection.</T>
                  </TvEmpty>
                )}
              </TvCard>
              <TvProjectActivity
                since={shown.sinceDay}
                until={shown.untilDay}
                timeZone={shown.timeZone}
              />
            </div>
            <TvCard className="min-h-0 space-y-2.5 overflow-y-auto overscroll-contain py-3">
              <h2 className="text-tv-title font-semibold">
                <T>Live model quota pool</T>
              </h2>
              {pools.length ? (
                pools.map((pool) => (
                  <TvCard key={pool.key} className="space-y-2 p-3">
                    <h3 className="flex items-center gap-2 font-semibold text-(--silk-violet)">
                      {pool.brand || pool.displayName ? (
                        <AmbientProviderIcon
                          driver={pool.driver}
                          name={
                            pool.displayName ?? quotaProviderBrand(pool.brand)?.label ?? pool.driver
                          }
                          quotaBrand={pool.brand}
                        />
                      ) : null}
                      {pool.displayName ??
                        quotaProviderBrand(pool.brand)?.label ??
                        providerClients.get(pool.driver)?.label ??
                        pool.driver}
                    </h3>
                    {displayLimitWindows(pool).map((entry) => {
                      const reset = entry.resets.find(({ at }) => at > now);
                      const singleWindow =
                        entry.members.length === 1 ? entry.members[0]?.window : undefined;
                      return (
                        <div className="space-y-1.5" key={entry.id}>
                          <div className="flex flex-wrap items-center justify-between gap-x-2 text-tv-small">
                            <span>{entry.label}</span>
                            <strong>
                              {gt("{remaining}% left", { remaining: entry.remainingPercent })}
                            </strong>
                          </div>
                          <TvQuotaMeter
                            remaining={entry.remainingPercent}
                            label={entry.label}
                            pace={singleWindow ? paceRemainingPercent(singleWindow, now) : null}
                          />
                          {reset ? (
                            <p className="text-tv-small text-tv-muted">
                              {gt("Next reset in {duration}", {
                                duration: formatDuration(reset.at - now, m),
                              })}
                            </p>
                          ) : null}
                        </div>
                      );
                    })}
                  </TvCard>
                ))
              ) : (
                <TvEmpty
                  pending={
                    !isReady || environments.some((host) => host.connection.phase === "connecting")
                  }
                >
                  <T>No connected provider is reporting quotas.</T>
                </TvEmpty>
              )}
            </TvCard>
          </div>
        </>
      )}
    </TvPage>
  );
}

function TvUsageKpi({
  label,
  value,
  note,
  icon: Icon,
  compactValue = false,
}: {
  label: string;
  value: string;
  note?: string | undefined;
  icon: typeof LayersIcon;
  compactValue?: boolean;
}) {
  return (
    <TvCard className="min-w-0 space-y-1.5 py-2.5">
      <h2 className="flex items-center gap-2 text-tv-small text-(--silk-violet)">
        <Icon className="size-5 shrink-0" aria-hidden="true" />
        {label}
      </h2>
      <p
        className={
          compactValue
            ? "truncate text-tv-heading font-bold"
            : "wrap-anywhere text-tv-title font-bold tabular-nums"
        }
      >
        {value}
      </p>
      {note ? <p className="text-tv-small text-tv-muted">{note}</p> : null}
    </TvCard>
  );
}

function TvUsageTrend({ points }: { points: readonly { name: string; value: number }[] }) {
  const gt = useGT();
  const id = useId();
  const peak = Math.max(1, ...points.map((point) => point.value));
  const coordinates = points.map(
    (point, index) =>
      [
        16 + (608 * index) / Math.max(1, points.length - 1),
        154 - (point.value / peak) * 134,
      ] as const,
  );
  const line = coordinates.map(([x, y]) => `${x},${y}`).join(" ");
  const last = coordinates.at(-1);
  const summary = gt("Peak: {tokens} tokens · {period}", {
    tokens: formatTokens(peak === 1 && !points.some((point) => point.value) ? 0 : peak),
    period: points.find((point) => point.value === peak)?.name ?? points[0]?.name ?? "",
  });
  return (
    <figure className="space-y-1">
      <svg
        className="h-[clamp(92px,19vh,180px)] w-full overflow-visible"
        viewBox="0 0 640 166"
        preserveAspectRatio="none"
        role="img"
        aria-label={summary}
      >
        <defs>
          <linearGradient id={`${id}-line`}>
            <stop stopColor="var(--silk-rose)" />
            <stop offset=".52" stopColor="var(--silk-violet)" />
            <stop offset="1" stopColor="var(--silk-cyan)" />
          </linearGradient>
          <linearGradient id={`${id}-fill`} x2="0" y2="1">
            <stop stopColor="var(--silk-violet)" stopOpacity=".30" />
            <stop offset="1" stopColor="var(--silk-violet)" stopOpacity="0" />
          </linearGradient>
        </defs>
        {[20, 64, 109, 154].map((y) => (
          <path key={y} d={`M16 ${y}H624`} stroke="currentColor" opacity=".12" />
        ))}
        {last && coordinates.length > 1 ? (
          <polygon points={`16,154 ${line} ${last[0]},154`} fill={`url(#${id}-fill)`} />
        ) : null}
        <polyline
          points={line}
          fill="none"
          stroke={`url(#${id}-line)`}
          strokeWidth="3"
          strokeLinecap="round"
          className="drop-shadow-(--silk-violet-glyph-glow)"
        />
        {last ? <circle cx={last[0]} cy={last[1]} r="4" fill="var(--silk-cyan)" /> : null}
      </svg>
      <figcaption className="flex justify-between gap-2 text-tv-small text-tv-muted">
        <span>{points[0]?.name}</span>
        <span>{summary}</span>
        <span>{points.at(-1)?.name}</span>
      </figcaption>
    </figure>
  );
}

function TvProjectActivity({
  since,
  until,
  timeZone,
}: {
  since: string;
  until: string;
  timeZone: string;
}) {
  const gt = useGT();
  const projects = useProjects();
  const threads = useQuietThreadShells();
  const format = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const counts = new Map<string, number>();
  for (const thread of threads) {
    if (!isListedThreadLineage(thread.lineage) || !thread.latestRun || thread.deletedAt) continue;
    const day = format.format(new Date(thread.updatedAt));
    if (day < since || day > until) continue;
    const key = JSON.stringify([thread.environmentId, thread.projectId]);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const rows = projects
    .flatMap((project) => {
      const key = JSON.stringify([project.environmentId, project.id]);
      const count = counts.get(key) ?? 0;
      return count ? [{ key, name: project.title, count }] : [];
    })
    .sort((left, right) => right.count - left.count);
  const total = rows.reduce((sum, entry) => sum + entry.count, 0);
  return (
    <TvCard className="flex min-h-0 flex-1 flex-col gap-1.5 py-3">
      <h2 className="text-tv-title font-semibold">
        <T>Project activity</T>
      </h2>
      <p className="text-tv-small text-tv-muted">
        <T>Updated agent threads by project. Hosts do not report token totals by project.</T>
      </p>
      {rows.length ? (
        <div className="min-h-0 space-y-1.5 overflow-y-auto overscroll-contain">
          {rows.slice(0, 8).map(({ key, name, count }) => (
            <div
              key={key}
              className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_auto] items-center gap-3"
            >
              <span className="truncate">{name}</span>
              <div className="h-2 rounded-full bg-(--silk-surface-selected)" aria-hidden="true">
                <div
                  className="h-full rounded-full bg-(image:--silk-accent)"
                  style={{ width: `${(100 * count) / total}%` }}
                />
              </div>
              <span className="text-tv-small tabular-nums">
                {gt("{count, plural, one {{count} thread} other {{count} threads}}", { count })}
              </span>
            </div>
          ))}
        </div>
      ) : (
        <p className={TV_MUTED}>
          <T>No project activity in this period.</T>
        </p>
      )}
    </TvCard>
  );
}
