import type {
  EnvironmentId,
  ProviderInstanceId,
  ServerProvider,
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import { refreshUsageLimits } from "@t3tools/client-runtime/state/usage";
import {
  collectProviderUsageLimits,
  formatDuration,
  type LimitPace,
  limitsNotice,
  paceOf,
  remainingPercent,
} from "@t3tools/shared/usageLimits";
import { useGT, useLocale } from "gt-react";
import { useId, useRef, useState, type JSX, type ReactNode } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { useNowMinute } from "../../hooks/useNowMinute";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { useEnvironment } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { providerClients } from "../settings/providerDriverMeta";
import { Button } from "../ui/button";
import { Popover, PopoverCreateHandle, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { PaceIcon } from "../usage/UsageLimits";
import { formatContextWindowCompactionMessage } from "./compaction.logic";
import { AccountSummary } from "./ComposerUsageLimits";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { usageMeterModel, type UsageMeterWindow } from "./usageMeter.logic";

const PACE_LABEL: Record<LimitPace, string> = {
  ahead: "Ahead of pace",
  on: "On pace",
  under: "Under pace",
};

export interface ThreadDetailsUsageInput {
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
  readonly contextWindow: ContextWindowSnapshot | null;
}

export type UsageTone = "error" | "warning" | null;

function threadUsageAccount(
  { providerInstanceId, providers, sources }: Omit<ThreadDetailsUsageInput, "contextWindow">,
  now: number,
) {
  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  const report =
    providerInstanceId === null
      ? null
      : collectProviderUsageLimits(providerInstanceId, providers, sources, now);
  // A deduplicated report may omit this instance. Its native snapshot still belongs to this thread.
  const account = report?.accounts.find((entry) => entry.instanceId === providerInstanceId);
  return { provider, account, limits: account?.limits ?? provider?.usageLimits };
}

function UsageMeterTrack({
  row,
  stale,
  compact = false,
}: {
  readonly row: UsageMeterWindow;
  readonly stale: boolean;
  readonly compact?: boolean;
}) {
  const tick =
    row.elapsedPercent === null ? null : `clamp(3px, ${row.elapsedPercent}%, calc(100% - 3px))`;
  const left = `calc(${tick} - 2.5px)`;
  const right = `calc(${tick} + 2.5px)`;
  const gap =
    tick === null
      ? undefined
      : {
          clipPath: `polygon(0 0, ${left} 0, ${left} 100%, ${right} 100%, ${right} 0, 100% 0, 100% 100%, 0 100%)`,
        };

  return (
    <span
      aria-hidden
      dir="ltr"
      className={cn("relative block shrink-0", compact ? "h-[12px] w-[32px]" : "h-[16px] w-full")}
    >
      <span
        className="absolute inset-x-0 top-1/2 h-[4px] -translate-y-1/2 rounded-full bg-muted"
        style={gap}
      >
        <span
          className={cn(
            "block h-full rounded-full transition-[width] duration-150 ease-out motion-reduce:transition-none",
            stale
              ? "bg-muted-foreground"
              : row.tone === "error"
                ? "bg-error"
                : row.tone === "warning"
                  ? "bg-warning"
                  : "bg-foreground",
          )}
          data-testid="usage-meter-fill"
          style={{ width: `${row.usedPercent}%` }}
        />
      </span>
      {tick === null ? null : (
        <span
          className={cn(
            "absolute w-[1.5px] -translate-x-1/2 rounded-full bg-muted-foreground",
            compact ? "inset-y-px" : "inset-y-[3px]",
          )}
          style={{ left: tick }}
        />
      )}
    </span>
  );
}

function meterPercentClass({ tone }: UsageMeterWindow, stale: boolean) {
  return cn(
    "font-medium tabular-nums",
    stale
      ? "text-muted-foreground"
      : tone === "error"
        ? "text-error-foreground"
        : tone === "warning" && "text-warning-foreground",
  );
}

export function ThreadDetailsUsageMeter({
  environmentId,
  ...usage
}: Omit<ThreadDetailsUsageInput, "contextWindow"> & {
  readonly environmentId: EnvironmentId;
}): JSX.Element | null {
  const gt = useGT();
  const locale = useLocale();
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const environment = useEnvironment(environmentId);
  const environmentLabel = environment?.label ?? gt("Unknown environment");
  const environmentConnected = environment?.connection.phase === "connected";
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const [handle] = useState(PopoverCreateHandle);
  const triggerId = useId();
  const popupRef = useRef<HTMLDivElement>(null);
  const { provider, account, limits } = threadUsageAccount(usage, now);
  const model = usageMeterModel({ limits, environmentConnected, now });
  if (model === null || provider === undefined) return null;

  const providerName = providerClients.get(provider.driver)?.label ?? String(provider.driver);
  const instanceName =
    account?.displayName?.trim() ||
    provider.displayName?.trim() ||
    (String(provider.instanceId) === String(provider.driver) ? providerName : provider.instanceId);
  const accountName = instanceName.includes("@") ? gt("Hidden account") : instanceName;
  const plan = account?.plan ?? provider.auth.label;
  const accountLabel = plan ? `${accountName} · ${plan}` : accountName;
  const title = gt("{provider} usage", { provider: providerName });
  const unavailable = gt("Usage unavailable");
  const stale = model.freshness === "stale";
  const staleNotice =
    model.staleReason === "disconnected"
      ? gt("Reconnecting to {environment}… Showing the last known usage.", {
          environment: environmentLabel,
        })
      : model.staleReason === "window-reset"
        ? gt("This window has reset. Waiting for the next reading.")
        : null;
  const notice =
    model.notice === "No limits reported."
      ? gt("No limits reported.")
      : model.notice === "This account has no subscription limits."
        ? gt("This account has no subscription limits.")
        : model.notice === "Could not read limits."
          ? gt("Could not read limits.")
          : model.notice;
  const paceLabels = {
    ahead: gt("Ahead of pace"),
    on: gt("On pace"),
    under: gt("Under pace"),
  } satisfies Record<LimitPace, string>;
  const weekday = new Intl.DateTimeFormat(locale, { weekday: "short" });
  const rows = model.rows.map((row) => {
    let reset = null;
    let resetHint = null;
    if (row.resetsAt !== null && row.window.resetsAt !== undefined) {
      const untilReset = row.resetsAt - now;
      const time = formatUpcomingTimestamp(row.window.resetsAt, timestampFormat, now);
      const duration = formatDuration(untilReset);
      reset =
        untilReset < 0
          ? gt("Reset {time}", { time })
          : gt("Resets {time} · in {duration}", { time, duration });
      resetHint =
        untilReset < 0
          ? gt("Reset")
          : untilReset < 24 * 60 * 60_000
            ? duration.split(" ")[0]
            : weekday.format(row.resetsAt);
    }
    const count = Number.parseInt(row.shortLabel, 10);
    const hours = row.shortLabel.endsWith("h");
    const shortLabel =
      row.lengthLabel === null
        ? row.shortLabel
        : hours
          ? gt("{count}h", { count })
          : gt("{count}d", { count });
    const length =
      row.lengthLabel === null
        ? null
        : hours
          ? gt("{count, plural, one {# hour} other {# hours}}", { count })
          : gt("{count, plural, one {# day} other {# days}}", { count });
    const label = length === null ? row.window.label : `${row.window.label} · ${length}`;
    const used = gt("{used}% used", { used: row.usedPercent });
    const pace = row.pace === null ? null : paceLabels[row.pace];
    return { row, shortLabel, label, used, pace, reset, resetHint };
  });
  const header = rows.filter(({ row }) => model.header.includes(row));
  const accessibleName = [
    title,
    accountLabel,
    notice === null ? staleNotice : unavailable,
    ...header.map(({ label, used, pace, reset }) =>
      [label, used, pace ?? gt("Pace unavailable"), reset ?? gt("Reset time unavailable")].join(
        ", ",
      ),
    ),
  ]
    .filter(Boolean)
    .join(". ");

  return (
    <div className="px-1.5 pt-0.5 pb-1">
      <Popover
        handle={handle}
        onOpenChange={(open) => {
          if (open && environmentConnected) {
            void refreshUsageLimits(
              environmentId,
              () => refreshProviders({ environmentId, input: {} }),
              true,
            );
          }
        }}
      >
        <PopoverTrigger
          id={triggerId}
          handle={handle}
          openOnHover
          render={<Button size="xs" variant="ghost" />}
          aria-label={accessibleName}
          onFocus={(event) => {
            if (
              !handle.isOpen &&
              event.currentTarget.matches(":focus-visible") &&
              !popupRef.current?.contains(event.relatedTarget)
            ) {
              handle.open(triggerId);
            }
          }}
        >
          {header.length === 0 ? (
            <span className="text-muted-foreground">{notice === null ? title : unavailable}</span>
          ) : (
            <span className="flex items-center gap-3 tabular-nums">
              {header.map(({ row, shortLabel, resetHint }) => (
                <span key={row.window.id} className="inline-flex items-center gap-1.25">
                  <span className="max-w-16 truncate text-muted-foreground">{shortLabel}</span>
                  <UsageMeterTrack row={row} stale={stale} compact />
                  <span className={meterPercentClass(row, stale)}>
                    {gt("{used}%", { used: row.usedPercent })}
                  </span>
                  {resetHint ? <span className="text-muted-foreground">{resetHint}</span> : null}
                </span>
              ))}
            </span>
          )}
        </PopoverTrigger>
        <PopoverPopup
          ref={popupRef}
          aria-label={title}
          initialFocus={false}
          width="md"
          align="end"
          padding="compact"
        >
          <div className="flex flex-col gap-3 text-xs">
            {staleNotice ? <p className="text-muted-foreground">{staleNotice}</p> : null}
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
              <span className="font-medium text-foreground">{title}</span>
              <span className="ms-auto min-w-0 text-end break-words text-muted-foreground">
                {environmentLabel} · {account ? <AccountSummary account={account} /> : accountLabel}
              </span>
            </div>
            {notice === null ? (
              <>
                {rows.map(({ row, label, used, pace, reset }) => (
                  <div key={row.window.id} className="flex flex-col gap-0.5">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="text-muted-foreground">{label}</span>
                      <span className={cn("shrink-0", meterPercentClass(row, stale))}>{used}</span>
                    </div>
                    <UsageMeterTrack row={row} stale={stale} />
                    <div className="flex flex-wrap items-center justify-between gap-x-2 text-muted-foreground tabular-nums">
                      {!stale && row.tone !== null ? (
                        <span>{gt("{left}% left", { left: 100 - row.usedPercent })}</span>
                      ) : row.pace !== null ? (
                        <span className="inline-flex items-center gap-1.5">
                          <PaceIcon pace={row.pace} />
                          {pace}
                        </span>
                      ) : null}
                      {reset ? <span className="ms-auto">{reset}</span> : null}
                    </div>
                  </div>
                ))}
                <p className="text-muted-foreground">
                  {gt("The line is where even spending would be.")}
                </p>
              </>
            ) : (
              <p className="text-muted-foreground">{notice}</p>
            )}
          </div>
        </PopoverPopup>
      </Popover>
    </div>
  );
}

/** The selected provider's limit windows. Each row reads as room left. */
export function ThreadDetailsUsage(usage: Omit<ThreadDetailsUsageInput, "contextWindow">) {
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);
  const { limits } = threadUsageAccount(usage, now);
  if (!limits) return null;
  const notice = limitsNotice(limits);

  return (
    <ThreadDetailsSection
      headingId="thread-details-usage-heading"
      title="Usage limits"
      showHeading={false}
    >
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        {notice ? (
          <UsageRow
            label="Limits"
            fill={null}
            tone={null}
            value="Unavailable"
            tooltip={<span className="text-foreground">{notice}</span>}
          />
        ) : (
          limits.windows.map((window) => <LimitRow key={window.id} window={window} now={now} />)
        )}
      </div>
    </ThreadDetailsSection>
  );
}

/** The thread's context window. The bar fills as context is used; the tick marks auto-compaction. */
export function ThreadDetailsContext({ usage }: { readonly usage: ContextWindowSnapshot }) {
  const maxTokens = usage.maxTokens != null && usage.maxTokens > 0 ? usage.maxTokens : null;
  const used =
    maxTokens !== null && usage.usedPercentage !== null
      ? Math.round(Math.max(0, Math.min(100, usage.usedPercentage)))
      : null;
  const threshold = usage.autoCompactThreshold ?? null;
  const tick =
    maxTokens !== null && threshold !== null && threshold > 0 && threshold < maxTokens
      ? (threshold / maxTokens) * 100
      : null;
  const usedTokens = formatContextWindowTokens(usage.usedTokens);
  return (
    <ThreadDetailsSection
      headingId="thread-details-context-heading"
      title="Context window"
      showHeading={false}
    >
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        <UsageRow
          label="Context"
          fill={used}
          tone={used === null ? null : used >= 90 ? "error" : used >= 80 ? "warning" : null}
          tick={tick}
          muted
          value={
            maxTokens !== null
              ? `${usedTokens} / ${formatContextWindowTokens(maxTokens)}`
              : usedTokens
          }
          ariaValue={used !== null ? `${used}% used` : `${usedTokens} tokens used`}
          tooltip={
            <>
              <span className="text-foreground">
                {used !== null ? `Context: ${used}% used` : `Context: ${usedTokens} tokens used`}
              </span>
              {maxTokens !== null ? (
                <span className="text-muted-foreground">
                  {usage.usedTokens.toLocaleString("en-US")} of {maxTokens.toLocaleString("en-US")}{" "}
                  tokens
                </span>
              ) : null}
              {threshold !== null && threshold > 0 ? (
                <span className="text-muted-foreground">
                  {formatContextWindowCompactionMessage(threshold)}
                </span>
              ) : null}
            </>
          }
        />
      </div>
    </ThreadDetailsSection>
  );
}

function LimitRow({
  window,
  now,
}: {
  readonly window: ServerProviderUsageWindow;
  readonly now: number;
}) {
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const left = remainingPercent(window);
  const pace = paceOf(window, now);
  const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
  return (
    <UsageRow
      label={window.label}
      fill={left}
      tone={left <= 10 ? "error" : left <= 20 ? "warning" : null}
      value={`${left}%`}
      ariaValue={`${left}% left`}
      tooltip={
        <>
          <span className="text-foreground">
            {window.label}: {left}% left
          </span>
          {window.resetsAt && resetsAt > now ? (
            <span className="text-muted-foreground">
              Resets in {formatDuration(resetsAt - now)} ·{" "}
              {formatUpcomingTimestamp(window.resetsAt, timestampFormat, now)}
            </span>
          ) : null}
          {pace ? <span className="text-muted-foreground">{PACE_LABEL[pace]}</span> : null}
        </>
      }
    />
  );
}

/** One label, hairline, and value row; the whole row opens the details tooltip. */
export function UsageRow({
  label,
  fill,
  tone,
  tick = null,
  value,
  ariaValue = value,
  tooltip,
  muted = false,
}: {
  readonly label: string;
  /** Bar fill from 0 to 100. Null hides the bar. */
  readonly fill: number | null;
  readonly tone: UsageTone;
  /** A marker on the bar, from 0 to 100. */
  readonly tick?: number | null;
  readonly value: string;
  readonly ariaValue?: string;
  readonly tooltip: ReactNode;
  readonly muted?: boolean;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <div
            tabIndex={0}
            aria-label={`${label}: ${ariaValue}`}
            className="col-span-3 grid h-6 cursor-default grid-cols-subgrid items-center rounded-lg px-2.5 outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-black/[0.035] dark:hover:bg-white/[0.08] dark:data-popup-open:bg-white/[0.08]"
          />
        }
      >
        <span className="max-w-28 truncate text-muted-foreground">{label}</span>
        {fill !== null ? (
          <span className="relative h-[3px] rounded-full bg-muted-foreground/30 dark:bg-muted-foreground/20">
            {fill > 0 ? (
              <span
                className={cn(
                  "absolute inset-y-0 left-0 rounded-full",
                  tone === "error"
                    ? "bg-error"
                    : tone === "warning"
                      ? "bg-warning"
                      : muted
                        ? "bg-muted-foreground"
                        : "bg-foreground/80",
                )}
                style={{ width: `max(${fill}%, 6px)` }}
              />
            ) : null}
            {tick !== null ? (
              <span
                aria-hidden
                className="absolute -top-[3px] h-[9px] w-px -translate-x-1/2 bg-foreground/60"
                style={{ left: `${tick}%` }}
              />
            ) : null}
          </span>
        ) : null}
        <span
          className={cn(
            // Text-only rows span the bar column so they never widen the shared value column.
            "text-end font-medium tabular-nums",
            fill === null && "col-span-2",
            tone === "error"
              ? "text-error-foreground"
              : tone === "warning"
                ? "text-warning-foreground"
                : fill === null
                  ? "text-muted-foreground"
                  : "text-foreground/80",
          )}
        >
          {value}
        </span>
      </TooltipTrigger>
      {/* Rows sit 8px inside the card; clear its edge instead of overlapping it. */}
      <TooltipPopup side="left" sideOffset={16}>
        <div className="flex flex-col gap-0.5">{tooltip}</div>
      </TooltipPopup>
    </Tooltip>
  );
}
