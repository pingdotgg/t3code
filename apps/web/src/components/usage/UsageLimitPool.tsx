// Adapted from Better T3 by Paolo Auletta (https://github.com/paolo-auletta/better-t3), MIT.
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  forecastWindow,
  evenPaceMark,
  mainWindow,
  blockedUntil,
  type historyReader,
} from "@t3tools/client-runtime/state/limitHistory";
import type { LimitForecast, UsageSpan } from "@t3tools/shared/limitForecast";
import {
  limitPageWindows,
  type LimitPool,
  type LimitPoolWindow,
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
import { UsageMeter } from "../chat/UsageMeter";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { providerClients } from "../settings/providerDriverMeta";
import { useFutureUsageLabels } from "./UsageLimitControls";
import { AccountName, CreditCount, LimitTrigger } from "./UsageLimitAccount";
import { formatRate, UsageLimitChart, useMomentFormat } from "./UsageLimitChart";
import { barColor } from "./UsageLimits";
import { USAGE_GRID } from "./usageLayout";
import { DEFAULT_LIMITS_VIEW, type UsageLimitsView } from "./usagePagePreferences";

const DAY = 86_400_000;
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
  showOtherModels = false,
  plain = false,
}: {
  readonly pool: LimitPool;
  readonly row: number;
  readonly now: number;
  readonly showOtherModels?: boolean;
  /** Says what each figure is, for readers who do not know the page. */
  readonly plain?: boolean;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const gt = useGT();
  const m = useMessages();
  const { windows } = limitPageWindows(pool, showOtherModels);
  const labelFor = (window: LimitPoolWindow) =>
    pool.driver === "cursor"
      ? (cursorUsageWindowDetails(window.id, pool, m)?.label ?? window.label)
      : window.label;
  const account = pool.accounts[row]!;
  const color = normalizeProviderAccentColor(account.accentColor) ?? barColor(pool.driver);
  return (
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
        const description =
          pool.driver === "cursor"
            ? cursorUsageWindowDetails(window.id, pool, m)?.description
            : undefined;
        const remaining = remainingPercent(column.window);
        const reset = window.resets.find((entry) => entry.member === column);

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
                mark={evenPaceMark(column.window, now, showUsed)}
                track
              />
            </span>
            {description ? <span className="text-muted-foreground">{description}</span> : null}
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
  showOtherModels = false,
}: {
  readonly pool: LimitPool;
  readonly name: string;
  readonly now: number;
  readonly showOtherModels?: boolean;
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
          <AccountMeters pool={pool} row={row} now={now} showOtherModels={showOtherModels} />
        </div>
      ))}
    </div>
  );
}

/** The one thing worth knowing about a provider's limits, in a sentence. */
function LimitVerdict({
  pool,
  usage,
  historyOf,
  now,
}: {
  readonly pool: LimitPool;
  readonly usage: readonly UsageSpan[];
  readonly historyOf: ReturnType<typeof historyReader>;
  readonly now: number;
}) {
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
  historyOf,
  now,
  showOtherModels = false,
  aside,
}: {
  readonly pool: LimitPool;
  readonly usage: readonly UsageSpan[];
  readonly historyOf: ReturnType<typeof historyReader>;
  readonly now: number;
  readonly showOtherModels?: boolean;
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
            <LimitVerdict historyOf={historyOf} pool={pool} usage={usage} now={now} />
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
            <AccountMeters
              pool={pool}
              row={row}
              now={now}
              showOtherModels={showOtherModels}
              plain
            />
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
  historyOf,
  now,
  showOtherModels = false,
  aside,
}: {
  readonly pool: LimitPool;
  readonly view: UsageLimitsView;
  /** What this provider spent lately, to fill in the time before the first reading. */
  readonly usage: readonly UsageSpan[];
  readonly historyOf: ReturnType<typeof historyReader>;
  readonly now: number;
  readonly showOtherModels?: boolean;
  readonly aside?: ReactNode;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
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
  return (
    <section
      aria-label={name}
      className={cn(USAGE_GRID, "gap-y-5 not-first:border-t not-first:pt-6")}
    >
      <div className="flex min-w-0 flex-col gap-4">
        {/* Raised by its line's empty top, as on the other tabs. */}
        <div className="-mt-1 flex flex-col gap-1">
          <p className="text-4xl leading-none font-semibold text-foreground tabular-nums">
            {headline}%
            {count > 1 ? (
              <span className="ms-2 text-lg font-normal text-muted-foreground">{gt`of ${{ capacity }}%`}</span>
            ) : null}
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
            <span>{showUsed ? used[main.kind] : left[main.kind]}</span>
            {aside}
          </div>
        </div>
        {count > 1 ? (
          <span className="text-xs text-muted-foreground">
            {showUsed
              ? gt`${{ percent: main.usedPercent }}% of pooled quota used`
              : gt`${{ percent: main.remainingPercent }}% of pooled quota left`}
          </span>
        ) : null}
        <Figures forecast={forecast} until={until} now={now} view={view} />
      </div>
      {/* Moved into the gap so the plot, not its axis labels, starts on the shared line. */}
      <div className="min-w-0 @4xl/usage-page:-ms-14">
        {/* As tall as the row above the other tabs' chart, so the plot starts where theirs does. */}
        <p className="ms-14 mb-3 flex min-h-6 items-center text-xs text-muted-foreground">
          {view.chart === "rate"
            ? gt`${{ limit: main.label }} limit, how fast it drains`
            : showUsed
              ? gt`${{ limit: main.label }} limit, used over time`
              : gt`${{ limit: main.label }} limit, left over time`}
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
        />
      </div>
      <AccountRows pool={pool} name={name} now={now} showOtherModels={showOtherModels} />
    </section>
  );
}
