import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import { forecastLimits, type LimitForecast, type UsageSpan } from "@t3tools/shared/limitForecast";
import {
  displayLimitWindows,
  type LimitPool,
  type LimitPoolWindow,
  paceRemainingPercent,
  remainingPercent,
  usageLimitDisplayPercent,
} from "@t3tools/shared/usageLimits";
import {
  cursorUsageWindowDetails,
  formatDuration,
  formatResetsIn,
} from "@t3tools/shared/usageLimitsCopy";
import { useGT, useLocale, useMessages } from "gt-react";
import type { ReactNode } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { useLimitHistory } from "../../state/limitHistory";
import { UsageMeter } from "../chat/UsageMeter";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { providerClients } from "../settings/providerDriverMeta";
import { useFutureUsageLabels } from "./UsageLimitControls";
import { AccountName, CreditCount, LimitTrigger } from "./UsageLimitAccount";
import { formatRate, UsageLimitChart, useMomentFormat } from "./UsageLimitChart";
import { barColor } from "./UsageLimits";
import { USAGE_CHART_PULL, USAGE_GRID, USAGE_PLOT_INSET } from "./usageLayout";
import { DEFAULT_LIMITS_VIEW, type UsageLimitsView } from "./usagePagePreferences";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** How much of the past and the future a window of each kind is worth looking at. */
const RANGE: Record<LimitPoolWindow["kind"], { readonly back: number; readonly ahead: number }> = {
  session: { back: 12 * HOUR, ahead: 18 * HOUR },
  weekly: { back: 3 * DAY, ahead: 7 * DAY },
  monthly: { back: 14 * DAY, ahead: 30 * DAY },
  other: { back: 4 * DAY, ahead: 7 * DAY },
};
export const LIMIT_HISTORY_DAYS = 16;
export const LIMIT_VIEW_BACK_MS = RANGE.weekly.back;
const FACTOR: Record<UsageLimitsView["future"], number> = {
  same: 1,
  double: 2,
  half: 0.5,
  none: 0,
};
/** A limit on some models only; the provider's own limit speaks for it. */
const isScoped = ({ id }: LimitPoolWindow) => id.startsWith("seven_day_");

/** The provider's limit of the wanted length, or the closest it has. */
function mainWindow(pool: LimitPool, wanted: UsageLimitsView["window"]) {
  const windows = displayLimitWindows(pool);
  const order =
    wanted === "session"
      ? (["session", "weekly", "monthly", "other"] as const)
      : (["weekly", "monthly", "other", "session"] as const);
  for (const kind of order) {
    const ofKind = windows.filter((window) => window.kind === kind);
    const found = ofKind.find((window) => !isScoped(window)) ?? ofKind[0];
    if (found) return found;
  }
  return undefined;
}

function forecastWindow(
  { kind, members }: LimitPoolWindow,
  usage: readonly UsageSpan[],
  historyOf: ReturnType<typeof useLimitHistory>,
  now: number,
  view: UsageLimitsView,
) {
  const since = now - RANGE[kind].back;
  const until = now + RANGE[kind].ahead;
  const forecast = forecastLimits({
    accounts: members.map(({ account, window }) => ({
      key: account.key,
      now: {
        at: now,
        remaining: 100 - window.usedPercent,
        resetsAt: window.resetsAt ? Date.parse(window.resetsAt) : null,
      },
      periodMs: window.windowDurationMins ? window.windowDurationMins * MINUTE : null,
      samples: historyOf(account.key, window.id),
    })),
    usage,
    now,
    since,
    until,
    burnHours: view.burnHours,
    factor: FACTOR[view.future],
  });
  return { since, until, forecast };
}

function Figure({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-2">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-end text-sm font-medium text-foreground tabular-nums">{children}</dd>
    </div>
  );
}

function Figures({
  forecast,
  until,
  now,
  view,
}: {
  readonly forecast: LimitForecast;
  readonly until: number;
  readonly now: number;
  readonly view: UsageLimitsView;
}) {
  const gt = useGT();
  const locale = useLocale();
  const formatMoment = useMomentFormat(now);
  const futures = useFutureUsageLabels();
  const { emptyAt, nextReset, burnPerHour } = forecast;
  const isIdle = burnPerHour === 0 || view.future === "none";
  return (
    <dl className="flex flex-col divide-y divide-border/60 @4xl/usage-page:mt-auto @4xl/usage-page:mb-3">
      <Figure label={gt`Runs out`}>
        {emptyAt === null ? (
          isIdle ? (
            gt`Not at this rate`
          ) : (
            gt`Not by ${{ moment: formatMoment(until, until - now > DAY) }}`
          )
        ) : (
          <span className="text-warning-foreground">
            {emptyAt <= now ? gt`Now` : formatMoment(emptyAt)}
          </span>
        )}
      </Figure>
      {nextReset ? (
        <Figure label={gt`Next reset`}>
          {nextReset.restores >= 1 ? `+${Math.round(nextReset.restores)}% ` : null}
          <span className="font-normal">{formatMoment(nextReset.at)}</span>
        </Figure>
      ) : null}
      <Figure label={gt`Burn rate, last ${{ hours: view.burnHours }}h`}>
        {gt`${{ rate: formatRate(burnPerHour, locale) }}%/h`}
      </Figure>
      {view.future === "same" ? null : (
        <Figure label={gt`Future usage`}>{futures[view.future]}</Figure>
      )}
    </dl>
  );
}

/** One account's limits beside each other, each opening its details. */
function AccountMeters({
  pool,
  row,
  now,
  plain = false,
}: {
  readonly pool: LimitPool;
  readonly row: number;
  readonly now: number;
  /** Says what each figure is, for readers who do not know the page. */
  readonly plain?: boolean;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const gt = useGT();
  const m = useMessages();
  const windows = displayLimitWindows(pool);
  const labelFor = (window: LimitPoolWindow) =>
    pool.driver === "cursor"
      ? (cursorUsageWindowDetails(window.id, pool, m)?.label ?? window.label)
      : window.label;
  const account = pool.accounts[row]!;
  const color = normalizeProviderAccentColor(account.accentColor) ?? barColor(pool.driver);
  return (
    // A lone limit leaves room beside it for its popover.
    <div
      className={cn(
        "-mx-2 grid gap-x-4",
        plain
          ? "grid-cols-[repeat(auto-fit,minmax(14rem,1fr))]"
          : "grid-cols-[repeat(auto-fit,minmax(10rem,1fr))]",
        windows.length === 1 && "max-w-md",
      )}
    >
      {windows.map((window) => {
        const column = window.columns[row];
        if (!column?.window) {
          return (
            <span key={window.id} className="px-2 py-1.5 text-xs text-muted-foreground">
              {window.kind === "monthly" && account.limits.zeroSpendCap
                ? `${labelFor(window)} · ${gt`$0 cap`}`
                : null}
            </span>
          );
        }
        const remaining = remainingPercent(column.window);
        const reset = window.resets.find((entry) => entry.member === column);
        const evenPace = paceRemainingPercent(column.window, now);
        return (
          <LimitTrigger
            key={`${window.kind}:${window.id}`}
            account={account}
            window={column.window}
            reset={reset}
            now={now}
            className="flex flex-col gap-2 px-2 py-2 text-xs tabular-nums"
          >
            <span className="flex items-baseline justify-between gap-2 text-muted-foreground">
              <span className="min-w-0 truncate">
                {labelFor(window)}{" "}
                <span
                  className={cn(
                    "font-medium",
                    remaining === 0 ? "text-destructive-foreground" : "text-foreground",
                  )}
                >
                  {usageLimitDisplayPercent(remaining, showUsed)}%
                </span>
                {plain ? ` ${showUsed ? gt`used` : gt`left`}` : null}
              </span>
              <span className="shrink-0">
                {plain
                  ? formatResetsIn(column.window, now, m)
                  : reset
                    ? reset.at > now
                      ? formatDuration(reset.at - now, m)
                      : gt`resets now`
                    : null}
              </span>
            </span>
            <span className="relative h-2.5 rounded-xs" style={{ color }}>
              <UsageMeter
                fill={usageLimitDisplayPercent(remaining, showUsed)}
                mark={evenPace === null ? null : usageLimitDisplayPercent(evenPace, showUsed)}
                track
              />
            </span>
          </LimitTrigger>
        );
      })}
    </div>
  );
}

function AccountRows({
  pool,
  name,
  now,
}: {
  readonly pool: LimitPool;
  readonly name: string;
  readonly now: number;
}) {
  const gt = useGT();
  return (
    <div className="col-span-full flex flex-col gap-2">
      {pool.accounts.map((account, row) => (
        <div key={account.key} className={cn(USAGE_GRID, "items-center gap-y-0")}>
          <span className="flex min-w-0 items-center gap-2 text-sm text-foreground">
            {/* A lone account often has its provider's name, which already stands above. */}
            {pool.accounts.length === 1 &&
            (account.displayName === null || account.displayName === name) ? (
              gt`Limits`
            ) : (
              <AccountName account={account} className="min-w-0 truncate" />
            )}
            <CreditCount account={account} />
          </span>
          <AccountMeters pool={pool} row={row} now={now} />
        </div>
      ))}
    </div>
  );
}

/** When a pool with nothing usable comes back, or null while any account can still work. */
function blockedUntil(pool: LimitPool, now: number) {
  const mains = (["session", "weekly", "monthly"] as const).flatMap((kind) => {
    const found = displayLimitWindows(pool).find(
      (window) => window.kind === kind && !isScoped(window),
    );
    return found ? [found] : [];
  });
  const returns = pool.accounts.map((_, row) => {
    const spent = mains.flatMap(({ columns }) => {
      const window = columns[row]?.window;
      return window && remainingPercent(window) === 0 ? [window] : [];
    });
    if (spent.length === 0) return now;
    return Math.max(
      ...spent.map(({ resetsAt }) => (resetsAt ? Date.parse(resetsAt) : Number.POSITIVE_INFINITY)),
    );
  });
  const first = Math.min(...returns);
  return first > now ? first : null;
}

/** The one thing worth knowing about a provider's limits, in a sentence. */
function LimitVerdict({
  pool,
  usage,
  now,
}: {
  readonly pool: LimitPool;
  readonly usage: readonly UsageSpan[];
  readonly now: number;
}) {
  const historyOf = useLimitHistory();
  const gt = useGT();
  const formatMoment = useMomentFormat(now);
  const blocked = blockedUntil(pool, now);
  if (blocked !== null) {
    return (
      <span className="text-destructive-foreground">
        {Number.isFinite(blocked)
          ? gt`Used up, back ${{ moment: formatMoment(blocked) }}`
          : gt`Used up`}
      </span>
    );
  }
  const main = mainWindow(pool, DEFAULT_LIMITS_VIEW.window);
  if (!main) return null;
  const { emptyAt, burnPerHour } = forecastWindow(
    main,
    usage,
    historyOf,
    now,
    DEFAULT_LIMITS_VIEW,
  ).forecast;
  if (emptyAt !== null) {
    return (
      <span className="text-warning-foreground">
        {gt`At this pace, runs out ${{ moment: formatMoment(emptyAt) }}`}
      </span>
    );
  }
  return burnPerHour > 0 ? gt`Enough at this pace` : null;
}

/** A provider's limits without its chart: whether they last, and what each account has left. */
export function SimpleLimitPool({
  pool,
  usage,
  now,
  aside,
}: {
  readonly pool: LimitPool;
  readonly usage: readonly UsageSpan[];
  readonly now: number;
  readonly aside?: ReactNode;
}) {
  const name = providerClients.get(pool.driver)?.label ?? String(pool.driver);
  const isLone = pool.accounts.length === 1;
  return (
    <section
      aria-label={name}
      className={cn(USAGE_GRID, "py-5 not-first:border-t not-first:border-border/60 first:pt-0")}
    >
      <div className="flex min-w-0 items-start gap-2 py-1">
        <ProviderInstanceIcon
          driverKind={pool.driver}
          displayName={name}
          iconClassName="mt-0.5 size-4"
        />
        <div className="flex min-w-0 flex-col gap-0.5">
          <h3 className="flex min-w-0 items-center gap-2 text-sm font-medium text-foreground">
            <span className="truncate">{name}</span>
            {isLone ? <CreditCount account={pool.accounts[0]!} /> : null}
            {aside}
          </h3>
          <p className="min-h-4 text-xs text-muted-foreground tabular-nums">
            <LimitVerdict pool={pool} usage={usage} now={now} />
          </p>
        </div>
      </div>
      <div className={cn("flex min-w-0 flex-col gap-3", !isLone && "pt-1")}>
        {pool.accounts.map((account, row) => (
          <div key={account.key} className="flex min-w-0 flex-col">
            {isLone ? null : (
              <span className="flex min-w-0 items-center gap-2 text-sm text-foreground">
                <AccountName account={account} className="min-w-0 truncate" />
                <CreditCount account={account} />
              </span>
            )}
            <AccountMeters pool={pool} row={row} now={now} plain />
          </div>
        ))}
      </div>
    </section>
  );
}

export function UsageLimitPool({
  pool,
  view,
  usage,
  now,
  aside,
}: {
  readonly pool: LimitPool;
  readonly view: UsageLimitsView;
  /** What this provider spent lately, to fill in the time before the first reading. */
  readonly usage: readonly UsageSpan[];
  readonly now: number;
  readonly aside?: ReactNode;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const historyOf = useLimitHistory();
  const gt = useGT();
  const name = providerClients.get(pool.driver)?.label ?? String(pool.driver);
  const main = mainWindow(pool, view.window);
  if (!main) return null;
  const { since, until, forecast } = forecastWindow(main, usage, historyOf, now, view);
  const { capacity, current } = forecast;
  const left: Record<LimitPoolWindow["kind"], string> = {
    session: gt`left this session`,
    weekly: gt`left this week`,
    monthly: gt`left this month`,
    other: gt`left`,
  };
  const used: Record<LimitPoolWindow["kind"], string> = {
    session: gt`used this session`,
    weekly: gt`used this week`,
    monthly: gt`used this month`,
    other: gt`used`,
  };
  const headline = Math.round(showUsed ? capacity - current : current);
  const count = main.members.length;
  const chartLabel =
    view.chart === "rate"
      ? gt`${{ limit: main.label }} limit, how fast it drains`
      : showUsed
        ? gt`${{ limit: main.label }} limit, used over time`
        : gt`${{ limit: main.label }} limit, left over time`;
  return (
    <section
      aria-label={name}
      className={cn(USAGE_GRID, "gap-y-8 not-first:border-t not-first:pt-8")}
    >
      <div className="flex min-w-0 flex-col gap-4">
        {/* Raised by its line's empty top, as on the other tabs. */}
        <div className="-mt-1 flex flex-col gap-1">
          <p className="text-4xl leading-none font-semibold text-foreground tabular-nums">
            {headline}%
          </p>
          <div className="flex min-h-5 items-center gap-2 text-xs text-muted-foreground tabular-nums">
            <h2 className="flex items-center gap-1.5 text-sm font-medium text-foreground">
              <ProviderInstanceIcon
                driverKind={pool.driver}
                displayName={name}
                iconClassName="size-4"
              />
              {name}
            </h2>
            <span>
              {count > 1 ? `${gt`of ${{ capacity }}%`} ` : null}
              {showUsed ? used[main.kind] : left[main.kind]}
            </span>
            {aside}
          </div>
        </div>
        <Figures forecast={forecast} until={until} now={now} view={view} />
      </div>
      <div className={cn("min-w-0", USAGE_CHART_PULL)}>
        {/* As tall as the row above the other tabs' chart, so the plot starts where theirs does. */}
        <p
          className={cn(
            "mb-4 flex min-h-8 items-center text-xs text-muted-foreground",
            USAGE_PLOT_INSET,
          )}
        >
          {chartLabel}
        </p>
        <UsageLimitChart
          forecast={forecast}
          accounts={main.members.map(({ account }) => account)}
          chart={view.chart}
          showUsed={showUsed}
          color={barColor(pool.driver)}
          now={now}
          since={since}
          until={until}
          label={chartLabel}
        />
      </div>
      <AccountRows pool={pool} name={name} now={now} />
    </section>
  );
}
