import { useAtomValue } from "@effect/atom-react";
import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
  type ThreadId,
  type UsageLimitSourceSnapshots,
  type UsageSummary,
} from "@t3tools/contracts";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { refreshUsageLimits } from "@t3tools/client-runtime/state/usage";
import {
  collectProviderUsageLimits,
  type LimitPace,
  type LimitPoolWindow,
  paceOf,
  paceRemainingPercent,
  remainingPercent,
  usageLimitDisplayPercent,
} from "@t3tools/shared/usageLimits";
import { formatDuration, limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { makeWindow } from "@t3tools/shared/usageFormat";
import { Link } from "@tanstack/react-router";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg, useGT, useLocale, useMessages, plural, part } from "gt-react";
import { useId, useRef, useState, type JSX, type ReactNode } from "react";

import { useClientSettings, usePrimarySettings } from "../../hooks/useSettings";
import { useDeadlinePassed } from "../../hooks/useDeadline";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useEnvironmentScope } from "../../state/session";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { useThreadInitiative } from "../../pluginCards/live/liveAtoms";
import { useEnvironment } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { providerClients } from "../settings/providerDriverMeta";
import { Button } from "../ui/button";
import { Popover, PopoverCreateHandle, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { UsageAccessDialog } from "../usage/UsageAccessDialog";
import { PaceIcon } from "../usage/UsageLimits";
import { formatContextWindowCompactionMessage } from "./compaction.logic";
import { AccountSummary } from "./ComposerUsageLimits";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  nextPoolReset,
  poolSources,
  resolveThreadDetailsLimits,
  resolveThreadHttpQuotas,
  usageEstimateSplit,
  type UsageEstimateSegment,
  type UsageWindowSplit,
} from "./ThreadDetailsUsage.logic";
import { usageMeterModel, type UsageMeterWindow } from "./usageMeter.logic";

const PACE_LABEL: Record<LimitPace, string> = {
  ahead: msg("Ahead of pace"),
  on: msg("On pace"),
  under: msg("Under pace"),
};

// Segments shade the same colour the unsplit fill would use, so a stale, warning or error window
// still reads as one.
const SEGMENT_COLOR = {
  neutral: {
    thisInitiative: "bg-foreground",
    otherInitiatives: "bg-foreground/60",
    everythingElse: "bg-foreground/40",
  },
  stale: {
    thisInitiative: "bg-muted-foreground",
    otherInitiatives: "bg-muted-foreground/60",
    everythingElse: "bg-muted-foreground/40",
  },
  warning: {
    thisInitiative: "bg-warning",
    otherInitiatives: "bg-warning/60",
    everythingElse: "bg-warning/40",
  },
  error: {
    thisInitiative: "bg-error",
    otherInitiatives: "bg-error/60",
    everythingElse: "bg-error/40",
  },
} satisfies Record<string, Record<UsageEstimateSegment["kind"], string>>;

function segmentColors({ tone }: UsageMeterWindow, stale: boolean) {
  return SEGMENT_COLOR[stale ? "stale" : (tone ?? "neutral")];
}

const NO_USAGE_SUMMARY = Atom.make(AsyncResult.initial<UsageSummary>());
const ESTIMATE_FRESHNESS_MS = 15 * 60_000;

export interface ThreadDetailsUsageInput {
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly model: string | null;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
  readonly contextWindow: ContextWindowSnapshot | null;
}

export type UsageTone = "error" | "warning" | null;

function threadUsageAccount(
  { providerInstanceId, model, providers, sources }: Omit<ThreadDetailsUsageInput, "contextWindow">,
  now: number,
) {
  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  const report =
    providerInstanceId === null
      ? null
      : collectProviderUsageLimits(providerInstanceId, providers, sources, now, model);
  // A deduplicated report may omit this instance. Its native snapshot still belongs to this thread.
  const account = report?.accounts.find((entry) => entry.instanceId === providerInstanceId);
  return { provider, account, limits: account?.limits ?? provider?.usageLimits };
}

function UsageMeterTrack({
  row,
  stale,
  compact = false,
  segments,
}: {
  readonly row: UsageMeterWindow;
  readonly stale: boolean;
  readonly compact?: boolean;
  readonly segments?: readonly UsageEstimateSegment[] | undefined;
}) {
  const colors = segmentColors(row, stale);
  const segmentPercent = segments?.reduce((total, segment) => total + segment.percent, 0) ?? 0;
  // Flex factors that sum below one leave part of the used fill empty.
  const segmentDivisor = segmentPercent > 0 && segmentPercent < 1 ? segmentPercent : 1;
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
            segments
              ? "flex h-full gap-px overflow-hidden rounded-full"
              : [
                  "block h-full rounded-full transition-[width] duration-150 ease-out motion-reduce:transition-none",
                  stale
                    ? "bg-muted-foreground"
                    : row.tone === "error"
                      ? "bg-error"
                      : row.tone === "warning"
                        ? "bg-warning"
                        : "bg-foreground",
                ],
          )}
          data-testid="usage-meter-fill"
          style={{ width: `${row.usedPercent}%` }}
        >
          {segments?.map(({ kind, percent }) => (
            <span
              key={kind}
              className={cn(
                "h-full basis-0 first:rounded-s-full last:rounded-e-full",
                colors[kind],
              )}
              style={{ flexGrow: percent / segmentDivisor }}
            />
          ))}
        </span>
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

function UsageEstimateLegend({
  split,
  colors,
}: {
  readonly split: UsageWindowSplit;
  readonly colors: Record<UsageEstimateSegment["kind"], string>;
}) {
  const gt = useGT();
  const locale = useLocale();
  const dollars = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    trailingZeroDisplay: "stripIfInteger",
  });
  const showDollars = (usd: number) =>
    usd < 0.01 ? gt`<${{ amount: dollars.format(0.01) }}` : dollars.format(usd);
  if (split.segments === null) {
    return (
      <p className="mt-1 flex justify-between gap-2 text-muted-foreground tabular-nums">
        <span>{gt`At API prices`}</span>
        <span className="text-foreground/80">{showDollars(split.pricedUsd)}</span>
      </p>
    );
  }
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 2 });
  const labels = {
    thisInitiative: gt`This initiative`,
    otherInitiatives: gt`Other initiatives`,
    everythingElse: gt`Everything else`,
  };
  return (
    <ul className="mt-1 grid grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-x-2 gap-y-0.5 tabular-nums">
      {split.segments.map((segment) => (
        <li key={segment.kind} className="col-span-4 grid grid-cols-subgrid items-center">
          <span aria-hidden className={cn("size-2 rounded-xs", colors[segment.kind])} />
          <span className="text-muted-foreground">{labels[segment.kind]}</span>
          <span className="text-end text-foreground/80">
            {gt`≈${{ percent: percent.format(segment.percent / 100) }}`}
          </span>
          <span className="min-w-10 text-end text-muted-foreground">
            {showDollars(segment.usd)}
          </span>
        </li>
      ))}
    </ul>
  );
}

function visibleUsageEstimate(
  result: AsyncResult.AsyncResult<UsageSummary, unknown>,
  instanceId: ProviderInstanceId,
  initiativeSlug: string | null,
  rows: readonly UsageMeterWindow[],
) {
  if (!AsyncResult.isSuccess(result) || result.waiting) return null;
  const splits = usageEstimateSplit(result.value.limitEstimate, instanceId, initiativeSlug);
  if (splits === null) return null;
  for (const { window } of rows) {
    const split = splits.get(window.id);
    if (split !== undefined) {
      const sampledAt = Date.parse(split.lastSampleAt);
      if (Number.isFinite(sampledAt))
        return { splits, lastSampleAt: split.lastSampleAt, sampledAt };
    }
  }
  return null;
}

type UsageMeterProps = Omit<ThreadDetailsUsageInput, "contextWindow"> & {
  readonly environmentId: EnvironmentId;
};

export function ThreadDetailsUsageMeter({
  threadId,
  ...props
}: UsageMeterProps & { readonly threadId?: ThreadId }): JSX.Element | null {
  return threadId === undefined ? (
    <UsageMeter key={props.environmentId} {...props} initiativeSlug={null} />
  ) : (
    <ThreadUsageMeter key={props.environmentId} {...props} threadId={threadId} />
  );
}

function ThreadUsageMeter({
  threadId,
  ...props
}: UsageMeterProps & { readonly threadId: ThreadId }) {
  const initiative = useThreadInitiative(props.environmentId, threadId);
  return <UsageMeter {...props} initiativeSlug={initiative?.slug ?? null} />;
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

function UsageMeter({
  environmentId,
  initiativeSlug,
  ...usage
}: UsageMeterProps & { readonly initiativeSlug: string | null }): JSX.Element | null {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const environment = useEnvironment(environmentId);
  const environmentLabel = environment?.label ?? gt`Unknown environment`;
  const environmentConnected = environment?.connection.phase === "connected";
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const [handle] = useState(PopoverCreateHandle);
  const [summaryQuery, setSummaryQuery] = useState<ReturnType<
    typeof serverEnvironment.usageSummary
  > | null>(null);
  const summary = useAtomValue(summaryQuery ?? NO_USAGE_SUMMARY);
  const triggerId = useId();
  const popupRef = useRef<HTMLDivElement>(null);
  const { provider, account, limits } = threadUsageAccount(usage, now);
  const model = usageMeterModel({ limits, environmentConnected, now }, m);
  const estimate =
    model === null || provider === undefined
      ? null
      : visibleUsageEstimate(summary, provider.instanceId, initiativeSlug, model.rows);
  const estimateStale = useDeadlinePassed(
    estimate === null
      ? null
      : estimate.sampledAt - toServerClock(environmentId, 0) + ESTIMATE_FRESHNESS_MS + 1,
  );
  if (model === null || provider === undefined) return null;
  const estimateNote =
    estimate === null
      ? null
      : estimateStale
        ? gt`Last reading ${{
            time: formatUpcomingTimestamp(
              estimate.lastSampleAt,
              timestampFormat,
              now,
              undefined,
              m,
            ),
          }}`
        : initiativeSlug === null
          ? gt`Weekly counts your whole account`
          : gt`Estimated · weekly counts your whole account`;

  const providerName = providerClients.get(provider.driver)?.label ?? String(provider.driver);
  const instanceName =
    account?.displayName?.trim() ||
    provider.displayName?.trim() ||
    (String(provider.instanceId) === String(provider.driver) ? providerName : provider.instanceId);
  const accountName = instanceName.includes("@") ? gt`Hidden account` : instanceName;
  const plan = account?.plan ?? provider.auth.label;
  const accountLabel = plan ? `${accountName} · ${plan}` : accountName;
  const title = gt`${{ provider: providerName }} usage`;
  const unavailable = gt`Usage unavailable`;
  const stale = model.freshness === "stale";
  const staleNotice =
    model.staleReason === "disconnected"
      ? gt`Reconnecting to ${{ environment: environmentLabel }}… Showing the last known usage.`
      : model.staleReason === "window-reset"
        ? gt`This window has reset. Waiting for the next reading.`
        : null;
  const notice =
    model.notice === "No limits reported."
      ? gt`No limits reported.`
      : model.notice === "This account has no subscription limits."
        ? gt`This account has no subscription limits.`
        : model.notice === "Could not read limits."
          ? gt`Could not read limits.`
          : model.notice;
  const paceLabels = {
    ahead: gt`Ahead of pace`,
    on: gt`On pace`,
    under: gt`Under pace`,
  } satisfies Record<LimitPace, string>;
  const weekday = new Intl.DateTimeFormat(locale, { weekday: "short" });
  const rows = model.rows.map((row) => {
    let reset = null;
    let resetHint = null;
    if (row.resetsAt !== null && row.window.resetsAt !== undefined) {
      const untilReset = row.resetsAt - now;
      const time = formatUpcomingTimestamp(row.window.resetsAt, timestampFormat, now, undefined, m);
      const duration = formatDuration(untilReset, m);
      reset = untilReset < 0 ? gt`Reset ${{ time }}` : gt`Resets ${{ time }} · in ${{ duration }}`;
      resetHint =
        untilReset < 0
          ? gt`Reset`
          : untilReset < 24 * 60 * 60_000
            ? duration.split(" ")[0]
            : weekday.format(row.resetsAt);
    }
    const count = Number.parseInt(row.shortLabel, 10);
    const hours = row.shortLabel.endsWith("h");
    const shortLabel =
      row.lengthLabel === null ? row.shortLabel : hours ? gt`${{ count }}h` : gt`${{ count }}d`;
    const length =
      row.lengthLabel === null
        ? null
        : hours
          ? gt`${plural({ count }, { one: part`${{ count }} hour`, other: part`${{ count }} hours` })}`
          : gt`${plural({ count }, { one: part`${{ count }} day`, other: part`${{ count }} days` })}`;
    const label = length === null ? row.window.label : `${row.window.label} · ${length}`;
    const used = gt`${{ used: row.usedPercent }}% used`;
    const pace = row.pace === null ? null : paceLabels[row.pace];
    return { row, shortLabel, label, used, pace, reset, resetHint };
  });
  const header = rows.filter(({ row }) => model.header.includes(row));
  const accessibleName = [
    title,
    accountLabel,
    notice === null ? staleNotice : unavailable,
    ...header.map(({ label, used, pace, reset }) =>
      [label, used, pace ?? gt`Pace unavailable`, reset ?? gt`Reset time unavailable`].join(", "),
    ),
  ]
    .filter(Boolean)
    .join(". ");

  return (
    <div className="px-1.5 pt-0.5 pb-1">
      <Popover
        handle={handle}
        onOpenChange={(open) => {
          if (!open) {
            setSummaryQuery(null);
            return;
          }
          if (!environmentConnected) return;
          void refreshUsageLimits(
            environmentId,
            () => refreshProviders({ environmentId, input: {} }),
            true,
          );
          if (provider.driver === "claudeAgent" && model.rows.length > 0) {
            setSummaryQuery(
              serverEnvironment.usageSummary({
                environmentId,
                input: { ...makeWindow(8, new Date(now)), limitEstimate: true },
              }),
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
                    {gt`${{ used: row.usedPercent }}%`}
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
                {rows.map(({ row, label, used, pace, reset }) => {
                  const split = estimate?.splits.get(row.window.id);
                  return (
                    <div
                      key={row.window.id}
                      className={cn(
                        "flex flex-col gap-0.5",
                        estimate && "[&+&]:border-t [&+&]:border-border/60 [&+&]:pt-3",
                      )}
                    >
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="text-muted-foreground">{label}</span>
                        <span className={cn("shrink-0", meterPercentClass(row, stale))}>
                          {used}
                        </span>
                      </div>
                      <UsageMeterTrack
                        row={row}
                        stale={stale}
                        segments={split?.segments ?? undefined}
                      />
                      <div className="flex flex-wrap items-center justify-between gap-x-2 text-muted-foreground tabular-nums">
                        {!stale && row.tone !== null ? (
                          <span>{gt`${{ left: 100 - row.usedPercent }}% left`}</span>
                        ) : row.pace !== null ? (
                          <span className="inline-flex items-center gap-1.5">
                            <PaceIcon pace={row.pace} />
                            {pace}
                          </span>
                        ) : null}
                        {reset ? <span className="ms-auto">{reset}</span> : null}
                      </div>
                      {split ? (
                        <UsageEstimateLegend split={split} colors={segmentColors(row, stale)} />
                      ) : null}
                    </div>
                  );
                })}
                <p className="text-muted-foreground">
                  {gt`The line is where even spending would be.`}
                </p>
                {estimateNote ? (
                  <p className="-mt-2 text-muted-foreground">{estimateNote}</p>
                ) : null}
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

function limitTone(left: number): UsageTone {
  if (left <= 10) return "error";
  if (left <= 20) return "warning";
  return null;
}

/** The selected provider's limit windows. Each row reads as room left and opens the usage page. */
export function ThreadDetailsUsage({
  environmentId,
  providerInstanceId,
  model,
  providers,
  sources,
}: Omit<ThreadDetailsUsageInput, "contextWindow"> & { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);
  const resolved = resolveThreadDetailsLimits(providerInstanceId, model, providers, sources, now);
  const quotas = resolveThreadHttpQuotas(providerInstanceId, sources);
  if (!resolved && quotas.length === 0) return null;

  return (
    <ThreadDetailsSection
      headingId="thread-details-usage-heading"
      title={gt`Usage limits`}
      showHeading={false}
      data-thread-details-compact-rows
    >
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        {resolved?.kind === "pool" ? (
          resolved.windows.map((window) => <PoolRow key={window.id} window={window} now={now} />)
        ) : resolved?.limits.needsUsageAccess && providerInstanceId !== null ? (
          <UsageAccessRow
            environmentId={environmentId}
            instanceId={providerInstanceId}
            providers={providers}
          />
        ) : (
          resolved &&
          (quotas.length === 0 || limitsNotice(resolved.limits) === null) && (
            <InstanceRows limits={resolved.limits} now={now} />
          )
        )}
        {quotas.map(({ key, accountLabel, window }) => (
          <LimitRow key={key} window={window} now={now} accountLabel={accountLabel} />
        ))}
      </div>
    </ThreadDetailsSection>
  );
}

function InstanceRows({
  limits,
  now,
}: {
  readonly limits: ServerProviderUsageLimits;
  readonly now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const notice = limitsNotice(limits, m);
  if (notice) {
    return (
      <UsageRow
        label={gt({ context: "usage limits row label" })`Limits`}
        fill={null}
        tone={null}
        value={gt`Unavailable`}
        description={[notice]}
        tooltip={<span className="text-foreground">{notice}</span>}
        opensUsage
      />
    );
  }
  return limits.windows.map((window) => <LimitRow key={window.id} window={window} now={now} />);
}

/** Limits that need T3 to read the agent's sign-in, which the user has not allowed yet. */
function UsageAccessRow({
  environmentId,
  instanceId,
  providers,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly providers: readonly ServerProvider[];
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const canAnswer = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const provider = providers.find((entry) => entry.instanceId === instanceId);
  if (provider === undefined) return null;
  return (
    <>
      <div className="col-span-3 grid h-6 grid-cols-subgrid items-center px-2.5">
        <span className="text-muted-foreground">
          {gt({ context: "usage limits row label" })`Limits`}
        </span>
        <span className="col-span-2 text-end">
          {canAnswer ? (
            <Button size="micro" variant="outline" onClick={() => setOpen(true)}>
              {gt({ context: "allow reading an agent's usage limits" })`Set up`}
            </Button>
          ) : (
            <span className="text-muted-foreground">{gt`Unavailable`}</span>
          )}
        </span>
      </div>
      {open ? (
        <UsageAccessDialog
          prompts={[
            {
              environmentId,
              environmentLabel: "",
              instanceId,
              driver: provider.driver,
            },
          ]}
          onOpenChange={setOpen}
        />
      ) : null}
    </>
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
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const formattingLocale = useFormattingLocale();
  const usedTokens = formatContextWindowTokens(usage.usedTokens, formattingLocale);
  return (
    <ThreadDetailsSection
      headingId="thread-details-context-heading"
      title={gt`Context window`}
      showHeading={false}
      data-thread-details-compact-rows
    >
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        <UsageRow
          label={gt({ context: "context window row label" })`Context`}
          fill={used}
          tone={used === null ? null : used >= 90 ? "error" : used >= 80 ? "warning" : null}
          tick={tick}
          muted
          value={
            maxTokens !== null
              ? `${usedTokens} / ${formatContextWindowTokens(maxTokens, formattingLocale)}`
              : usedTokens
          }
          ariaValue={used !== null ? gt`${{ used }}% used` : gt`${{ usedTokens }} tokens used`}
          tooltip={
            <>
              <span className="text-foreground">
                {used !== null
                  ? gt`Context: ${{ used }}% used`
                  : gt`Context: ${{ usedTokens }} tokens used`}
              </span>
              {maxTokens !== null ? (
                <span className="text-muted-foreground">
                  {gt`${{ used: usage.usedTokens.toLocaleString(locale) }} of ${{ max: maxTokens.toLocaleString(locale) }} tokens`}
                </span>
              ) : null}
              {threshold !== null && threshold > 0 ? (
                <span className="text-muted-foreground">
                  {formatContextWindowCompactionMessage(threshold, m)}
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
  accountLabel,
}: {
  readonly window: ServerProviderUsageWindow;
  readonly now: number;
  readonly accountLabel?: string;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const left = remainingPercent(window);
  const displayed = usageLimitDisplayPercent(left, showUsed);
  const pace = paceOf(window, now);
  const timeLeft = paceRemainingPercent(window, now);
  const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
  const details = [
    accountLabel || null,
    pace && timeLeft !== null
      ? `${m(PACE_LABEL[pace])} · ${gt`${{ timeLeft }}% of the window left`}`
      : null,
    window.resetsAt && resetsAt > now
      ? gt`Resets in ${{ duration: formatDuration(resetsAt - now, m) }} · ${{ time: formatUpcomingTimestamp(window.resetsAt, timestampFormat, now, undefined, m) }}`
      : null,
  ].filter((detail) => detail !== null);
  return (
    <UsageRow
      label={window.label}
      fill={displayed}
      tone={limitTone(left)}
      tick={timeLeft === null ? null : usageLimitDisplayPercent(timeLeft, showUsed)}
      value={`${displayed}%`}
      ariaValue={showUsed ? gt`${{ used: displayed }}% used` : gt`${{ left }}% left`}
      description={details}
      opensUsage
      tooltip={
        <>
          <span className="text-foreground">
            {showUsed
              ? gt`${{ label: window.label }}: ${{ used: displayed }}% used`
              : gt`${{ label: window.label }}: ${{ left }}% left`}
          </span>
          {details.map((detail) => (
            <span key={detail} className="text-muted-foreground">
              {detail}
            </span>
          ))}
        </>
      }
    />
  );
}

function PoolRow({ window, now }: { readonly window: LimitPoolWindow; readonly now: number }) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const left = window.remainingPercent;
  const displayed = usageLimitDisplayPercent(left, showUsed);
  const accounts = window.members.length;
  const from = poolSources(window);
  const sourceLabels = [...from.hubs, ...(from.signedIn ? [gt`Signed-in accounts`] : [])];
  const next = nextPoolReset(window, now);
  const resetsAt = next?.member.window.resetsAt;
  const reset =
    next && resetsAt
      ? {
          duration: formatDuration(next.at - now, m),
          time: formatUpcomingTimestamp(resetsAt, timestampFormat, now, undefined, m),
        }
      : null;
  const details = [
    window.pace ? m(PACE_LABEL[window.pace]) : null,
    next && reset
      ? accounts > 1
        ? gt`+${{ percent: next.restoresPercent }}% in ${{ duration: reset.duration }} · ${{ time: reset.time }}`
        : gt`Resets in ${{ duration: reset.duration }} · ${{ time: reset.time }}`
      : null,
    sourceLabels.length > 0 ? gt`From ${{ sources: sourceLabels.join(", ") }}` : null,
  ].filter((detail) => detail !== null);
  return (
    <UsageRow
      label={window.label}
      fill={displayed}
      tone={limitTone(left)}
      tick={
        window.paceRemainingPercent === null
          ? null
          : usageLimitDisplayPercent(window.paceRemainingPercent, showUsed)
      }
      value={`${displayed}%`}
      ariaValue={showUsed ? gt`${{ used: displayed }}% used` : gt`${{ left }}% left`}
      description={details}
      opensUsage
      tooltip={
        <>
          <span className="text-foreground">
            {showUsed
              ? accounts > 1
                ? gt`${{ label: window.label }}: ${{ used: displayed }}% used across ${{ accounts }} accounts`
                : gt`${{ label: window.label }}: ${{ used: displayed }}% used`
              : accounts > 1
                ? gt`${{ label: window.label }}: ${{ left }}% left across ${{ accounts }} accounts`
                : gt`${{ label: window.label }}: ${{ left }}% left`}
          </span>
          {details.map((detail) => (
            <span key={detail} className="text-muted-foreground">
              {detail}
            </span>
          ))}
        </>
      }
    />
  );
}

/** One label, hairline, and value row; the whole row opens the details tooltip. With `opensUsage` it links to the usage page. */
export function UsageRow({
  label,
  fill,
  tone,
  tick = null,
  value,
  ariaValue = value,
  description = [],
  tooltip,
  muted = false,
  opensUsage = false,
}: {
  readonly label: string;
  /** Bar fill from 0 to 100. Null hides the bar. */
  readonly fill: number | null;
  readonly tone: UsageTone;
  /** A marker on the bar, from 0 to 100. */
  readonly tick?: number | null;
  readonly value: string;
  readonly ariaValue?: string;
  /** Tooltip details a screen reader announces after the row's name. */
  readonly description?: readonly string[];
  readonly tooltip: ReactNode;
  readonly muted?: boolean;
  readonly opensUsage?: boolean;
}) {
  const gt = useGT();
  const descriptionId = useId();
  const rowProps = {
    "aria-label": gt`${{ label }}: ${{ value: ariaValue }}`,
    "aria-describedby": description.length > 0 ? descriptionId : undefined,
    className: cn(
      "col-span-3 grid h-6 grid-cols-subgrid items-center rounded-lg px-2.5 outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-black/[0.035] dark:hover:bg-white/[0.08] dark:data-popup-open:bg-white/[0.08]",
      opensUsage
        ? "group cursor-pointer active:bg-black/[0.06] dark:active:bg-white/[0.12]"
        : "cursor-default",
    ),
  };
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          opensUsage ? <Link to="/usage" {...rowProps} /> : <div tabIndex={0} {...rowProps} />
        }
      >
        <span className="max-w-28 truncate text-muted-foreground group-hover:text-foreground">
          {label}
        </span>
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
                className="absolute -top-[3px] h-[9px] w-px -translate-x-1/2 bg-foreground/75"
                style={{ left: `clamp(0.5px, ${tick}%, calc(100% - 0.5px))` }}
              />
            ) : null}
          </span>
        ) : null}
        <span
          className={cn(
            // Text-only rows span the bar column so they never widen the shared value column.
            "text-end font-medium whitespace-nowrap tabular-nums",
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
        {description.length > 0 ? (
          <span id={descriptionId} hidden>
            {description.join(". ")}
          </span>
        ) : null}
      </TooltipTrigger>
      {/* Rows sit 8px inside the card; clear its edge instead of overlapping it. */}
      <TooltipPopup side="left" sideOffset={16}>
        <div className="flex flex-col gap-0.5">
          {tooltip}
          {opensUsage ? <span className="text-muted-foreground">{gt`Open usage`}</span> : null}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}
