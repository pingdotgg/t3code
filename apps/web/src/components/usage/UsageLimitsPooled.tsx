import {
  CHATGPT_USAGE_URL,
  collectDisplayQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  displayLimitWindows,
  type LimitAccount,
  type LimitPool,
  type LimitPoolMember,
  type LimitPoolWindow,
  paceOf,
  paceRemainingPercent,
  remainingPercent,
  usageLimitDisplayPercent,
  type ResetCreditChoice,
} from "@t3tools/shared/usageLimits";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type {
  QuotaTokenEfficiency,
  QuotaTokenEfficiencyComparison,
  UsageDay,
  UsageQuotaCycle,
  UsageQuotaHistory,
  UsageQuotaWindowEfficiency,
} from "@t3tools/contracts/usage";
import { computeMetricDelta, formatUsageDayInTimeZone } from "@t3tools/shared/usageCompare";
import { formatDayShort } from "@t3tools/shared/usageFormat";
import { T, Var, useGT, useLocale, useMessages, plural, part } from "gt-react";
import type { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  AlertTriangleIcon,
  ArrowUpRightIcon,
  ChevronDownIcon,
  ExternalLinkIcon,
  HistoryIcon,
  InfoIcon,
  TicketIcon,
} from "lucide-react";
import {
  createContext,
  type ReactNode,
  type RefObject,
  use,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { ensureLocalApi } from "../../localApi";
import { useClientSettings, usePrimarySettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { useUsageQuotaHistory, type EnvironmentQuotaHistoryStatus } from "../../state/usage";
import {
  deriveProviderInstanceEntries,
  resolveProviderInstanceInitials,
  sortProviderInstanceEntries,
} from "../../providerInstances";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { providerClients } from "../settings/providerDriverMeta";
import { RedactedSensitiveText } from "../settings/RedactedSensitiveText";
import { Alert, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { OpenAI } from "../Icons";
import { Popover, PopoverCreateHandle, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { UsageDeltaBadge } from "~/fork/usage/UsageCompareBar";
import { QuotaYieldPanels, type QuotaScopeTarget } from "~/fork/usage/UsageQuotaYield";
import {
  CycleEfficiencySparkline,
  QuotaTokenEfficiencyComparisonReadout,
  QuotaTokenEfficiencyReadout,
  WindowTokenEfficiencyLoading,
  formatCompactPercent,
} from "~/fork/usage/UsageQuotaEfficiencyDisplay";
import { PaceIcon, ResetCreditDialog, barColor, usePaceMark, useResetCredit } from "./UsageLimits";
import { PROVIDER_PRESENTATION, REPORTING_PRESENTATION } from "./usageProviders";
import {
  collectExternalUsageLinks,
  collectLimitNotices,
  cursorUsageWindowDetails,
  formatDuration,
  formatResetsIn,
  resetCreditChoices,
} from "@t3tools/shared/usageLimitsCopy";
import {
  compareQuotaTokenEfficiency,
  selectWindowTokenEfficiencies,
} from "@t3tools/shared/usageQuotaEfficiency";

export function accountInitials(email: string): string {
  const [local = "", domain = ""] = email.split("@");
  return `${local[0] ?? ""}${domain[0] ?? ""}`.toUpperCase() || "?";
}

function accountHue(email: string): number {
  let hash = 0;
  for (let index = 0; index < email.length; index += 1) {
    hash = (hash * 31 + email.charCodeAt(index)) | 0;
  }
  return Math.abs(hash) % 360;
}

export function AccountChip({ email }: { readonly email: string }) {
  const hue = accountHue(email);
  const gt = useGT();
  return (
    <span
      role="img"
      aria-label={gt`Account ${{ initials: accountInitials(email) }}`}
      className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-3xs leading-none font-semibold"
      style={{ backgroundColor: `oklch(0.85 0.08 ${hue})`, color: `oklch(0.35 0.1 ${hue})` }}
    >
      {accountInitials(email)}
    </span>
  );
}

type LimitPresentations = Parameters<typeof collectLimitAccounts>[0];

/** The model picker's initials for the instance that names this account. */
function pickerInitials(account: LimitAccount, presentations: LimitPresentations) {
  if (!account.namedBy) return undefined;
  const { environmentId, instanceId } = account.namedBy;
  const entries = sortProviderInstanceEntries(
    deriveProviderInstanceEntries(presentations.get(environmentId)?.serverConfig?.providers ?? []),
  );
  const entry = entries.find((candidate) => candidate.instanceId === instanceId);
  return entry && resolveProviderInstanceInitials(entry, entries);
}

function AccountAvatar({
  account,
  badgeText,
  className,
}: {
  readonly account: LimitAccount;
  readonly badgeText: string | undefined;
  readonly className?: string;
}) {
  if (account.redeem) {
    return (
      <ProviderInstanceIcon
        driverKind={account.driver}
        displayName={
          account.displayName ??
          providerClients.get(account.driver)?.label ??
          String(account.driver)
        }
        accentColor={account.accentColor}
        showBadge={Boolean(account.displayName)}
        badgeText={badgeText}
        indicatorBackground="var(--popover)"
        className={cn("size-5", className)}
        iconClassName="size-4 text-foreground/80"
      />
    );
  }
  return account.email ? <AccountChip email={account.email} /> : null;
}

function AccountName({
  account,
  className,
}: {
  readonly account: LimitAccount;
  readonly className?: string;
}) {
  if (account.displayName) return <span className={className}>{account.displayName}</span>;
  if (account.email) {
    return (
      <span className={cn("inline-flex min-w-0 items-center", className)}>
        <AccountChip email={account.email} />
      </span>
    );
  }
  return (
    <span className={className}>
      {providerClients.get(account.driver)?.label ?? String(account.driver)}
    </span>
  );
}

function Row({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-foreground tabular-nums">{children}</dd>
    </div>
  );
}

function SegmentPopover({
  account,
  badgeText,
  window,
  reset,
  now,
  redeem,
  onRedeem,
}: {
  readonly account: LimitAccount;
  readonly badgeText: string | undefined;
  readonly window: LimitPoolMember["window"];
  readonly reset: LimitPoolWindow["resets"][number] | undefined;
  readonly now: number;
  readonly redeem: ReturnType<typeof useResetCredit> | null;
  readonly onRedeem: (choice: ResetCreditChoice) => void;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const gt = useGT();
  const m = useMessages();
  const remaining = remainingPercent(window);
  const displayed = usageLimitDisplayPercent(remaining, showUsed);
  const timeLeft = paceRemainingPercent(window, now);
  const resetsIn = formatResetsIn(window, now, m, "in");
  const where =
    account.environments.length > 0
      ? account.environments.map((environment) => environment.label).join(", ")
      : account.sourceLabel;
  const choices =
    redeem && account.redeem && account.limits.resetCredits?.availableCount
      ? resetCreditChoices(account.limits.resetCredits, account.redeem.input, now, true, m)
      : [];
  return (
    <div className="flex w-72 max-w-[calc(100vw-3rem)] flex-col gap-2.5 text-xs">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="flex items-center gap-2 text-sm font-medium text-foreground">
          <AccountAvatar account={account} badgeText={badgeText} />
          <span dir="auto" className="truncate">
            {account.displayName ?? providerClients.get(account.driver)?.label ?? account.driver}
          </span>
        </span>
        {account.email ? (
          <RedactedSensitiveText
            value={account.email}
            ariaLabel={gt`Toggle account email visibility`}
            revealTooltip={gt`Click to reveal email`}
            hideTooltip={gt`Click to hide email`}
            className="w-fit"
          />
        ) : null}
      </div>
      <dl className="flex flex-col gap-1 border-t border-border/60 pt-2.5">
        {account.plan ? (
          <Row label={gt({ context: "subscription plan" })`Plan`}>{account.plan}</Row>
        ) : null}
        {where ? (
          <Row
            label={
              account.environments.length > 0
                ? gt`Signed in`
                : gt({ context: "signed in through a source" })`Via`
            }
          >
            {where}
          </Row>
        ) : null}
      </dl>
      <dl className="flex flex-col gap-1 border-t border-border/60 pt-2.5">
        <Row
          label={
            showUsed
              ? gt({ context: "consumed usage" })`Used`
              : gt({ context: "remaining usage" })`Left`
          }
        >
          {displayed}%
        </Row>
        {window.resetsAt ? (
          <Row label={gt({ context: "when the usage window resets" })`Resets`}>
            {formatUpcomingTimestamp(window.resetsAt, timestampFormat, now, undefined, m)}
            {resetsIn ? ` · ${resetsIn}` : ""}
          </Row>
        ) : null}
        {timeLeft !== null ? (
          <Row label={gt`Even pace`}>
            {showUsed
              ? gt`${{ elapsed: usageLimitDisplayPercent(timeLeft, true) }}% used by now`
              : gt`${{ timeLeft }}% left by now`}
          </Row>
        ) : null}
        {reset && reset.restoresPercent > 0 ? (
          <Row label={gt({ context: "a reset credit restores part of the pool" })`Restores`}>
            {gt`+${{ percent: reset.restoresPercent }}% of pool`}
          </Row>
        ) : null}
      </dl>
      {choices.length > 0 && redeem ? (
        <div className="flex flex-col gap-1.5 border-t border-border/60 pt-2.5 text-muted-foreground">
          {choices.map((choice) => (
            <span key={choice.key} className="flex items-center gap-3">
              <span className="tabular-nums">{choice.summary}</span>
              {choice.availableCount > 0 ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={redeem.busyKey !== null || !redeem.canManageProviders}
                  className="ms-auto"
                  onClick={() => onRedeem(choice)}
                >
                  {redeem.busyKey === choice.key ? gt`Using…` : choice.actionLabel}
                </Button>
              ) : null}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Every segment on the page shares one popover, so hovering or clicking another
 * segment moves it instead of opening a second one. The payload is the segment
 * it currently describes.
 */
type SegmentPayload = Omit<Parameters<typeof SegmentPopover>[0], "now" | "onRedeem" | "badgeText">;
const SegmentPopoverContext = createContext<ReturnType<
  typeof PopoverCreateHandle<SegmentPayload>
> | null>(null);

function ActiveSegmentPopover({
  handle,
  actions,
  payload,
  pools,
  presentations,
  now,
}: {
  readonly handle: ReturnType<typeof PopoverCreateHandle<SegmentPayload>>;
  readonly actions: RefObject<PopoverPrimitive.Root.Actions | null>;
  readonly payload: SegmentPayload;
  readonly pools: readonly LimitPool[];
  readonly presentations: LimitPresentations;
  readonly now: number;
}) {
  const available = pools.some((pool) =>
    displayLimitWindows(pool).some((window) =>
      window.members.some(
        (member) =>
          member.account.key === payload.account.key &&
          member.window.id === payload.window.id &&
          member.window.kind === payload.window.kind &&
          Boolean(member.account.redeem) === Boolean(payload.redeem),
      ),
    ),
  );
  // The trigger is gone, so the popup has nothing to anchor to: an exit transition would
  // slide it to the viewport origin. Unmount it outright, which also clears Base UI's
  // active-trigger bookkeeping so the segment can open again when it comes back.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the popover handle and unmounts the Base UI popup before paint when its trigger is gone
  useLayoutEffect(() => {
    if (available) return;
    handle.close();
    actions.current?.unmount();
  }, [available, handle, actions]);
  return (
    <PopoverPopup side="top" sideOffset={6}>
      <SegmentPopover
        {...payload}
        badgeText={pickerInitials(payload.account, presentations)}
        now={now}
        onRedeem={(choice) => {
          handle.close();
          payload.redeem?.confirm(choice);
        }}
      />
    </PopoverPopup>
  );
}

/**
 * The confirm is a sibling of the popover, not a child: dialogs stack under
 * popovers, and the popover closes as the confirm opens.
 */
function PoolSegment({
  account,
  ...props
}: {
  readonly account: LimitAccount;
  readonly window: LimitPoolMember["window"];
  readonly reset: LimitPoolWindow["resets"][number] | undefined;
  readonly refillPercent: number;
  readonly color: string;
  readonly now: number;
  readonly index: number;
  readonly showAccountName: boolean;
}) {
  return account.redeem ? (
    <RedeemableSegment account={account} redeemAt={account.redeem} {...props} />
  ) : (
    <SegmentTriggers account={account} redeem={null} {...props} />
  );
}

function RedeemableSegment({
  redeemAt,
  ...props
}: Omit<Parameters<typeof SegmentTriggers>[0], "redeem"> & {
  readonly redeemAt: NonNullable<LimitAccount["redeem"]>;
}) {
  const redeem = useResetCredit(redeemAt.environmentId);
  const gt = useGT();
  return (
    <>
      <SegmentTriggers redeem={redeem} {...props} />
      <ResetCreditDialog
        open={redeem.confirming}
        onOpenChange={redeem.setConfirming}
        choice={redeem.choice}
        onConfirm={() => void redeem.redeem()}
        disabled={!redeem.canManageProviders}
      />
      {/* The popover closed before the confirm, so progress and the outcome need a home outside it. */}
      {redeem.busyKey !== null || redeem.status ? (
        <span role="status" className="col-span-full text-xs text-muted-foreground">
          <AccountName account={props.account} className="font-medium text-foreground" />{" "}
          {redeem.busyKey !== null ? gt`Using reset credit…` : redeem.status}
        </span>
      ) : null}
    </>
  );
}

function QuotaTrack({
  remaining,
  refill,
  timeLeft,
  color,
}: {
  readonly remaining: number;
  readonly refill: number;
  readonly timeLeft: number | null;
  readonly color: string;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const displayed = usageLimitDisplayPercent(remaining, showUsed);
  const [trackRef, paceMark] = usePaceMark(
    timeLeft === null ? null : usageLimitDisplayPercent(timeLeft, showUsed),
  );
  return (
    <div
      ref={trackRef}
      aria-hidden
      className="pointer-events-none absolute inset-0 overflow-hidden rounded-md bg-muted"
      style={paceMark?.gappedTrack}
    >
      <div className="absolute inset-0" style={paceMark?.gap}>
        <div
          className="absolute inset-y-0 left-0 rounded-md opacity-35"
          style={{ width: `${displayed}%`, backgroundColor: color }}
        />
        {remaining < 100 && refill > 0 ? (
          <div
            className="absolute inset-y-0 right-0 opacity-20"
            style={{
              right: showUsed ? `${100 - displayed}%` : 0,
              width: `${Math.min(100 - remaining, refill)}%`,
              backgroundImage: `repeating-linear-gradient(135deg, transparent 0 1px, ${color} 1px 2px, transparent 2px 50%)`,
              backgroundSize: "7px 7px",
            }}
          />
        ) : null}
      </div>
      {paceMark ? (
        <span
          className="absolute inset-y-0.5 w-0.5 -translate-x-1/2 rounded-full bg-foreground"
          style={paceMark.tick}
        />
      ) : null}
    </div>
  );
}

function ResetBadge({
  reset,
  credits = 0,
}: {
  readonly reset: string | null;
  readonly credits?: number;
}) {
  if (!reset && !credits) return null;
  return (
    <span className="ms-auto flex min-w-0 items-center gap-1.5 overflow-hidden rounded-sm bg-background/85 px-1.5 py-0.5 text-2xs whitespace-nowrap text-foreground tabular-nums">
      {reset}
      {credits ? (
        <>
          {reset ? (
            <span aria-hidden className="text-muted-foreground">
              ·
            </span>
          ) : null}
          <span aria-hidden className="inline-flex items-center gap-0.5 font-semibold">
            <TicketIcon className="size-3" aria-hidden />
            {credits}
          </span>
        </>
      ) : null}
    </span>
  );
}

function SegmentTriggers({
  account,
  window,
  reset,
  redeem,
  refillPercent,
  color,
  now,
  index,
  showAccountName,
}: SegmentPayload & {
  readonly refillPercent: number;
  readonly color: string;
  readonly now: number;
  readonly index: number;
  readonly showAccountName: boolean;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const popover = use(SegmentPopoverContext) ?? undefined;
  const payload: SegmentPayload = { account, window, reset, redeem };
  const remaining = remainingPercent(window);
  const displayed = usageLimitDisplayPercent(remaining, showUsed);
  const timeLeft = paceRemainingPercent(window, now);
  const m = useMessages();
  const resetsIn = formatResetsIn(window, now, m);
  const refillIn = formatResetsIn(window, now, m, "refill");
  const credits = account.limits.resetCredits?.availableCount ?? 0;
  const gt = useGT();
  const name =
    account.displayName ?? (account.email ? accountInitials(account.email) : account.driver);
  const segmentLabel = [
    showUsed
      ? gt`${{ name }}: ${{ used: displayed }}% used`
      : gt`${{ name }}: ${{ remaining }}% left`,
    resetsIn,
    timeLeft === null ? null : gt`${{ timeLeft }}% of the window left`,
    credits
      ? gt`${plural(
          { count: credits },
          {
            one: part`${{ count: credits }} reset credit banked`,
            other: part`${{ count: credits }} reset credits banked`,
          },
        )}`
      : null,
  ]
    .filter(Boolean)
    .join(", ");
  return (
    <>
      <PopoverTrigger
        handle={popover}
        payload={payload}
        openOnHover
        render={
          <button
            type="button"
            style={{ gridColumn: index, gridRow: 1 }}
            aria-label={segmentLabel}
            className="relative h-5 min-w-0 cursor-pointer rounded-md text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background data-[popup-open]:ring-1 data-[popup-open]:ring-inset data-[popup-open]:ring-border @2xl/pool:h-8"
          />
        }
      >
        <QuotaTrack
          remaining={remaining}
          refill={reset ? refillPercent : 0}
          timeLeft={timeLeft}
          color={color}
        />
        <span
          aria-hidden
          className="absolute inset-0 flex items-center justify-center overflow-hidden rounded-md text-3xs leading-none font-semibold text-foreground/80 tabular-nums @2xl/pool:hidden"
        >
          {index}
        </span>
        <div className="relative hidden h-full min-w-0 items-center gap-1.5 overflow-hidden rounded-md px-2 text-xs @2xl/pool:flex">
          {showAccountName ? (
            <AccountName
              account={account}
              className="min-w-0 truncate font-medium text-foreground"
            />
          ) : null}
          {/* A single-account bar repeats the headline percentage. */}
          {showAccountName ? (
            <span className="shrink-0 font-semibold text-foreground tabular-nums">
              {usageLimitDisplayPercent(remaining, showUsed)}%
            </span>
          ) : null}
          <ResetBadge reset={refillIn} credits={credits} />
        </div>
      </PopoverTrigger>
      <LegendRow payload={payload} color={color} now={now} index={index} />
    </>
  );
}

function LegendRow({
  payload,
  color,
  now,
  index,
}: {
  readonly payload: SegmentPayload;
  readonly color: string;
  readonly now: number;
  readonly index: number;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const popover = use(SegmentPopoverContext) ?? undefined;
  const { account, window } = payload;
  const remaining = remainingPercent(window);
  const m = useMessages();
  const resetsIn = formatResetsIn(window, now, m, "refill");
  const credits = account.limits.resetCredits?.availableCount ?? 0;
  const gt = useGT();
  return (
    <PopoverTrigger
      handle={popover}
      payload={payload}
      style={{ gridColumn: "1 / -1", gridRow: index + 1 }}
      render={<Button variant="ghost" size="compact" />}
      className="min-w-0 @2xl/pool:hidden"
    >
      <span className="relative inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-3xs leading-none font-semibold text-foreground/80 tabular-nums">
        <span
          aria-hidden
          className="absolute inset-0 rounded-sm opacity-35"
          style={{ backgroundColor: color }}
        />
        <span className="sr-only">{`${gt`Segment`} `}</span>
        <span className="relative">{index}</span>
      </span>
      <AccountName account={account} className="min-w-0 truncate font-medium text-foreground" />
      <span className="shrink-0 font-semibold text-foreground tabular-nums">
        {usageLimitDisplayPercent(remaining, showUsed)}%
      </span>
      <span className="ms-auto flex shrink-0 items-center gap-1.5 text-2xs text-muted-foreground tabular-nums">
        {resetsIn ?? ""}
        {credits ? (
          <>
            {resetsIn ? <span aria-hidden>·</span> : null}
            <span
              aria-hidden
              className="inline-flex items-center gap-0.5 font-semibold text-foreground"
            >
              <TicketIcon className="size-3" aria-hidden />
              {credits}
            </span>
            <span className="sr-only">
              {gt`${plural(
                { count: credits },
                {
                  one: part`${{ count: credits }} reset credit banked`,
                  other: part`${{ count: credits }} reset credits banked`,
                },
              )}`}
            </span>
          </>
        ) : null}
      </span>
    </PopoverTrigger>
  );
}

function PoolBar({
  pool,
  color,
  now,
}: {
  readonly pool: LimitPoolWindow;
  readonly color: string;
  readonly now: number;
}) {
  const restores = new Map(pool.resets.map((reset) => [reset.member.account.key, reset]));
  const gt = useGT();
  return (
    <div className="@container/pool min-w-0">
      <div
        className="grid gap-x-1 gap-y-1"
        style={{ gridTemplateColumns: `repeat(${pool.columns.length}, minmax(0, 1fr))` }}
      >
        {pool.columns.map((member, position) =>
          member.window ? (
            <PoolSegment
              key={member.account.key}
              account={member.account}
              window={member.window}
              reset={restores.get(member.account.key)}
              refillPercent={member.refillPercent}
              color={normalizeProviderAccentColor(member.account.accentColor) ?? color}
              now={now}
              index={position + 1}
              showAccountName={pool.columns.length > 1}
            />
          ) : pool.kind === "monthly" && member.account.limits.zeroSpendCap ? (
            <div
              key={member.account.key}
              style={{ gridColumn: position + 1, gridRow: 1 }}
              className="flex h-5 min-w-0 items-center justify-center gap-1.5 overflow-hidden rounded-md border border-dashed border-border text-3xs whitespace-nowrap text-muted-foreground @2xl/pool:h-8 @2xl/pool:justify-start @2xl/pool:px-2 @2xl/pool:text-xs"
            >
              <AccountName
                account={member.account}
                className="hidden min-w-0 truncate @2xl/pool:inline-flex"
              />
              {gt`$0 cap`}
            </div>
          ) : null,
        )}
      </div>
    </div>
  );
}

interface AccountCycleSeries {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly scopeTargetKey: string;
  readonly windowId: string;
  readonly accountLabel: string;
  readonly environmentLabel: string;
  readonly accountScopeKey: string | null;
  readonly trackingSince: string | null;
  readonly hasPriorEpochs: boolean;
  readonly cycles: readonly UsageQuotaCycle[];
  readonly liveWindowEfficiency: UsageQuotaWindowEfficiency | null;
}

function resolveMemberQuotaTargets({
  account,
  window,
}: LimitPoolMember): readonly QuotaScopeTarget[] {
  return (account.historySources ?? []).map((source) => ({
    ...source,
    driver: account.driver,
    accountKey: account.key,
    accountLabel: account.email ?? account.displayName ?? String(account.driver),
    windowId: window.id,
    windowLabel: window.label,
    windowKind: window.kind,
  }));
}

function resolveAccountCycleSeries(
  targets: readonly QuotaScopeTarget[],
  quotaHistoryByEnvironment: ReadonlyMap<EnvironmentId, EnvironmentQuotaHistoryStatus>,
): readonly AccountCycleSeries[] {
  const series: AccountCycleSeries[] = [];
  for (const target of targets) {
    const history = quotaHistoryByEnvironment.get(target.environmentId)?.history ?? null;
    if (history === null) continue;
    const scopeInfo = history.scopes.find(
      (candidate) => candidate.scopeTargetKey === target.scopeTargetKey,
    );
    const matchingCycles = history.cycles.filter(
      (cycle) =>
        cycle.scopeTargetKey === target.scopeTargetKey && cycle.windowId === target.windowId,
    );
    const activeEpoch = scopeInfo?.epochId ?? matchingCycles[0]?.accountScopeKey ?? null;
    const activeCycles =
      activeEpoch === null
        ? []
        : matchingCycles.filter((cycle) => cycle.accountScopeKey === activeEpoch);
    const hasPriorEpochs =
      activeEpoch !== null && matchingCycles.some((cycle) => cycle.accountScopeKey !== activeEpoch);
    const liveWindowEfficiency =
      history.windowEfficiencies?.find(
        (item) =>
          item.scopeTargetKey === target.scopeTargetKey &&
          item.windowId === target.windowId &&
          (activeEpoch === null ||
            item.accountScopeKey === null ||
            item.accountScopeKey === activeEpoch),
      ) ?? null;
    series.push({
      key: `${target.environmentId}:${target.scopeTargetKey}:${activeEpoch ?? "none"}:${target.windowId}`,
      environmentId: target.environmentId,
      scopeTargetKey: target.scopeTargetKey,
      windowId: target.windowId,
      accountLabel: target.accountLabel,
      environmentLabel: target.environmentLabel,
      accountScopeKey: activeEpoch,
      trackingSince: scopeInfo?.trackingSince ?? null,
      hasPriorEpochs,
      cycles: activeCycles,
      liveWindowEfficiency,
    });
  }
  return series;
}

function getClientTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function fallbackWindowEfficiency(
  window: LimitPoolWindow | ServerProviderUsageWindow,
): QuotaTokenEfficiency {
  const hasKnownBounds =
    "columns" in window
      ? window.members.some(
          (member) =>
            typeof member.window.resetsAt === "string" &&
            member.window.resetsAt.length > 0 &&
            typeof member.window.windowDurationMins === "number" &&
            member.window.windowDurationMins > 0,
        )
      : typeof window.resetsAt === "string" &&
        window.resetsAt.length > 0 &&
        typeof window.windowDurationMins === "number" &&
        window.windowDurationMins > 0;
  if (!hasKnownBounds) {
    return { kind: "unavailable", reason: "window_unknown" };
  }
  if (window.usedPercent < 1) {
    return { kind: "unavailable", reason: "below_min_percent" };
  }
  return { kind: "unavailable", reason: "tokens_missing" };
}

function resolveWindowCardComparison(
  match: ReturnType<typeof selectWindowTokenEfficiencies>[number],
  history: UsageQuotaHistory | null,
): QuotaTokenEfficiencyComparison | null {
  const rawComparison =
    match.entry.comparison ??
    (() => {
      const activeEpoch =
        history?.scopes.find((scope) => scope.scopeTargetKey === match.scopeTargetKey)?.epochId ??
        match.entry.accountScopeKey;
      const prevCycle = history?.cycles.find(
        (cycle) =>
          cycle.scopeTargetKey === match.scopeTargetKey &&
          cycle.windowId === match.windowId &&
          cycle.closedAt !== null &&
          (activeEpoch === null || cycle.accountScopeKey === activeEpoch),
      );
      if (prevCycle === undefined && match.entry.tokenEfficiency.kind === "unavailable") {
        return null;
      }
      return compareQuotaTokenEfficiency(
        match.entry.tokenEfficiency,
        prevCycle?.tokenEfficiency ?? null,
        {
          partial: true,
          currentContext: {
            scopeTargetKey: match.entry.scopeTargetKey,
            ...(activeEpoch == null ? {} : { accountScopeKey: activeEpoch }),
            driver: match.entry.driver,
            windowId: match.entry.windowId,
          },
          ...(prevCycle === undefined
            ? {}
            : {
                previousContext: prevCycle,
                previousClosed: prevCycle.closedAt !== null,
                previousCompleteness: prevCycle.completeness,
              }),
        },
      );
    })();
  if (rawComparison === null) return null;
  if (
    match.entry.tokenEfficiency.kind === "unavailable" &&
    rawComparison.kind === "not_comparable" &&
    (rawComparison.reason === match.entry.tokenEfficiency.reason ||
      rawComparison.reason === "no_previous_cycle")
  ) {
    return null;
  }
  return rawComparison;
}

function resolveCycleEfficiency(
  cycle: UsageQuotaCycle,
  liveWindowEfficiency: UsageQuotaWindowEfficiency | null,
): QuotaTokenEfficiency | null {
  if (cycle.closedAt === null) {
    const candidate = cycle.tokenEfficiency ?? liveWindowEfficiency?.tokenEfficiency ?? null;
    if (candidate === null) return null;
    if (candidate.kind === "unavailable" && candidate.reason === "incomplete_history") {
      return { kind: "unavailable", reason: "tokens_missing" };
    }
    return candidate;
  }
  return (
    cycle.tokenEfficiency ?? {
      kind: "unavailable",
      reason: cycle.completeness !== "complete" ? "incomplete_history" : "tokens_missing",
    }
  );
}

function resolveCycleComparison(
  cycle: UsageQuotaCycle,
  prevClosedCycle: UsageQuotaCycle | undefined,
  cycleEfficiency: QuotaTokenEfficiency | null,
): QuotaTokenEfficiencyComparison | null {
  if (cycle.comparison !== undefined) {
    return cycle.comparison;
  }
  if (cycleEfficiency === null) return null;
  if (cycleEfficiency.kind === "unavailable" && prevClosedCycle === undefined) {
    return null;
  }
  const prevEfficiency = prevClosedCycle ? resolveCycleEfficiency(prevClosedCycle, null) : null;
  return compareQuotaTokenEfficiency(cycleEfficiency, prevEfficiency, {
    partial: cycle.closedAt === null,
    currentContext: cycle,
    ...(prevClosedCycle === undefined
      ? {}
      : {
          previousContext: prevClosedCycle,
          previousClosed: prevClosedCycle.closedAt !== null,
          previousCompleteness: prevClosedCycle.completeness,
        }),
  });
}

function targetKey(
  target: Pick<QuotaScopeTarget, "environmentId" | "scopeTargetKey" | "windowId">,
) {
  return `${target.environmentId}\0${target.scopeTargetKey}\0${target.windowId}`;
}

function WindowTokenEfficiencySection({
  window,
  targets,
  quotaHistoryByEnvironment,
}: {
  readonly window: LimitPoolWindow | ServerProviderUsageWindow;
  readonly targets: readonly QuotaScopeTarget[];
  readonly quotaHistoryByEnvironment: ReadonlyMap<EnvironmentId, EnvironmentQuotaHistoryStatus>;
}) {
  const resolved = selectWindowTokenEfficiencies(targets, quotaHistoryByEnvironment);
  const isTrackedWindow = window.kind === "session" || window.kind === "weekly";
  if (targets.length === 0 || (!isTrackedWindow && resolved.length === 0)) {
    return null;
  }
  const resolvedByKey = new Map(resolved.map((item) => [targetKey(item), item]));
  const fallback = fallbackWindowEfficiency(window);
  const distinctEnvs = new Set(targets.map((target) => target.environmentId)).size > 1;
  return (
    <div
      data-slot="quota-efficiency"
      className="flex flex-col gap-1.5 border-t border-border/40 pt-2.5 md:col-span-2"
    >
      {targets.map((target) => {
        const key = targetKey(target);
        const match = resolvedByKey.get(key);
        const status = quotaHistoryByEnvironment.get(target.environmentId);
        const accountLabel = targets.length > 1 ? target.accountLabel : undefined;
        const environmentLabel = distinctEnvs ? target.environmentLabel : undefined;
        if (!match && !isTrackedWindow) return null;
        const cardComparison = match
          ? resolveWindowCardComparison(match, status?.history ?? null)
          : null;
        return match ? (
          <div key={key} className="flex flex-col gap-1">
            <QuotaTokenEfficiencyReadout
              efficiency={match.entry.tokenEfficiency}
              accountLabel={accountLabel}
              environmentLabel={environmentLabel}
              isSoFar={match.entry.tokenEfficiency.kind === "estimate"}
              provider={match.entry.driver}
              plan={match.entry.plan}
              windowKind={match.entry.windowKind}
              windowDurationMins={match.entry.windowDurationMins}
            />
            {cardComparison ? (
              <QuotaTokenEfficiencyComparisonReadout comparison={cardComparison} />
            ) : null}
          </div>
        ) : status?.isPending ? (
          <WindowTokenEfficiencyLoading
            key={key}
            accountLabel={accountLabel}
            environmentLabel={environmentLabel}
          />
        ) : (
          <QuotaTokenEfficiencyReadout
            key={key}
            efficiency={fallback}
            accountLabel={accountLabel}
            environmentLabel={environmentLabel}
          />
        );
      })}
    </div>
  );
}

function previousClosedCycles(cycles: readonly UsageQuotaCycle[]) {
  const result: (UsageQuotaCycle | undefined)[] = [];
  result.length = cycles.length;
  let previous: UsageQuotaCycle | undefined;
  for (let index = cycles.length - 1; index >= 0; index--) {
    result[index] = previous;
    const cycle = cycles[index]!;
    if (cycle.closedAt !== null) previous = cycle;
  }
  return result;
}

function CycleHistoryDisclosure({
  targets,
  quotaHistoryByEnvironment,
  now,
  onViewTokensForCycle,
}: {
  readonly targets: readonly QuotaScopeTarget[];
  readonly quotaHistoryByEnvironment: ReadonlyMap<EnvironmentId, EnvironmentQuotaHistoryStatus>;
  readonly now: number;
  readonly onViewTokensForCycle?:
    | ((range: { readonly sinceDay: UsageDay; readonly untilDay: UsageDay }) => void)
    | undefined;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const [open, setOpen] = useState(false);

  if (targets.length === 0) return null;

  const imported = targets[0]?.scopeTargetKey.startsWith("omp:");
  const series = resolveAccountCycleSeries(targets, quotaHistoryByEnvironment);
  const totalCycles = series.reduce((sum, entry) => sum + entry.cycles.length, 0);
  const anyPending = targets.some(
    (target) => quotaHistoryByEnvironment.get(target.environmentId)?.isPending === true,
  );
  const clientTimeZone = getClientTimeZone();

  return (
    <div className="border-t border-border/50 pt-2.5 md:col-span-2">
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger
          render={<Button variant="ghost-muted" size="xs" className="w-full justify-start" />}
        >
          <HistoryIcon className="size-3.5" aria-hidden />
          <span>
            {imported ? `${REPORTING_PRESENTATION.omp.label} · ` : null}
            {gt`Cycle history`}
          </span>
          {totalCycles > 0 ? (
            <Badge variant="secondary" size="sm">
              <span className="tabular-nums">{totalCycles}</span>
            </Badge>
          ) : null}
          <ChevronDownIcon
            aria-hidden
            className={cn("ms-auto size-3.5 transition-transform", !open && "-rotate-90")}
          />
        </CollapsibleTrigger>

        <CollapsiblePanel>
          <div className="flex flex-col gap-3 pt-2.5">
            {series.length > 1 ? (
              <p className="text-2xs text-muted-foreground">
                {gt`Tracked per account window; never pooled across changing pool membership.`}
              </p>
            ) : null}

            {anyPending && totalCycles === 0 ? (
              <p className="text-xs text-muted-foreground">{gt`Loading cycle history…`}</p>
            ) : totalCycles === 0 ? (
              <p className="text-xs text-muted-foreground">
                {gt`No cycle history recorded yet. Tracking starts forward from now and cannot reconstruct earlier resets.`}
              </p>
            ) : (
              series.map((entry) => {
                const previous = previousClosedCycles(entry.cycles);
                return (
                  <div key={entry.key} className="flex flex-col gap-2">
                    {imported ||
                    series.length > 1 ||
                    entry.trackingSince ||
                    entry.hasPriorEpochs ? (
                      <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-muted-foreground">
                        <span className="font-medium text-foreground">
                          {entry.accountLabel}
                          {imported || targets.length > 1 ? ` · ${entry.environmentLabel}` : ""}
                        </span>
                        <span className="flex flex-wrap items-center gap-2">
                          {entry.trackingSince ? (
                            <span>
                              {gt`Tracking since ${{ date: formatDayShort(formatUsageDayInTimeZone(Date.parse(entry.trackingSince), clientTimeZone), locale) }}`}
                            </span>
                          ) : null}
                          {entry.hasPriorEpochs ? (
                            <span>{gt`Prior account session cycles excluded`}</span>
                          ) : null}
                        </span>
                      </div>
                    ) : null}

                    {entry.cycles.length > 0 &&
                    entry.cycles.every((cycle) => cycle.closedAt === null) ? (
                      <p className="text-2xs text-muted-foreground">
                        {gt`0 completed cycles yet; current cycle is open.`}
                      </p>
                    ) : null}

                    {!imported ? <CycleEfficiencySparkline cycles={entry.cycles} /> : null}

                    <div className="flex flex-col gap-1.5">
                      {entry.cycles.map((cycle, index) => {
                        const prevClosedCycle = previous[index];
                        const ppDelta =
                          prevClosedCycle !== undefined &&
                          prevClosedCycle.completeness === "complete" &&
                          prevClosedCycle.lastUsedPercent >= 1
                            ? computeMetricDelta(
                                cycle.lastUsedPercent,
                                prevClosedCycle.lastUsedPercent,
                                "percent",
                              )
                            : null;
                        const startDay = formatUsageDayInTimeZone(
                          Date.parse(cycle.startedAt),
                          clientTimeZone,
                        );
                        const endMs =
                          cycle.closedAt !== null
                            ? Date.parse(cycle.closedAt)
                            : Math.min(
                                now,
                                cycle.resetsAt !== null ? Date.parse(cycle.resetsAt) : now,
                              );
                        const endDay = formatUsageDayInTimeZone(
                          Math.max(Date.parse(cycle.startedAt), endMs),
                          clientTimeZone,
                        );
                        const rangeLabel =
                          cycle.closedAt === null
                            ? `${formatDayShort(startDay, locale)} – ${gt`Current`}`
                            : startDay === endDay
                              ? formatDayShort(startDay, locale)
                              : `${formatDayShort(startDay, locale)} – ${formatDayShort(endDay, locale)}`;

                        const observedLabel =
                          cycle.observationBadgeKind === "atReset"
                            ? gt`At reset`
                            : cycle.closedAt !== null &&
                                cycle.msBeforeReset !== null &&
                                cycle.msBeforeReset > 0
                              ? gt`Last observed: ${{ percent: formatCompactPercent(cycle.lastUsedPercent) }}% (${{ age: formatDuration(cycle.msBeforeReset, m) }} before reset)`
                              : (() => {
                                  const ageMs = Math.max(0, now - Date.parse(cycle.lastObservedAt));
                                  const age =
                                    ageMs < 60_000
                                      ? gt`just now`
                                      : gt`${{ age: formatDuration(ageMs, m) }} ago`;
                                  return gt`Last observed: ${{ percent: formatCompactPercent(cycle.lastUsedPercent) }}% (${{ age }})`;
                                })();

                        const cycleEfficiency = imported
                          ? null
                          : resolveCycleEfficiency(cycle, entry.liveWindowEfficiency);
                        const cycleComparison = resolveCycleComparison(
                          cycle,
                          prevClosedCycle,
                          cycleEfficiency,
                        );
                        const showCycleComparison =
                          cycleComparison !== null &&
                          !(
                            cycleEfficiency?.kind === "unavailable" &&
                            cycleComparison.kind === "not_comparable" &&
                            (cycleComparison.reason === cycleEfficiency.reason ||
                              (cycleComparison.reason === "no_previous_cycle" &&
                                prevClosedCycle === undefined))
                          );
                        const isClosedIncomplete =
                          cycle.closedAt !== null &&
                          (cycle.completeness !== "complete" ||
                            (cycleEfficiency?.kind === "unavailable" &&
                              cycleEfficiency.reason === "incomplete_history"));

                        return (
                          <div
                            key={cycle.id}
                            className="flex flex-col gap-1.5 rounded-md border border-border/50 bg-background/60 px-2.5 py-2 text-xs"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
                              <div className="flex min-w-0 flex-wrap items-center gap-2">
                                <span className="font-medium text-foreground tabular-nums">
                                  {rangeLabel}
                                </span>
                                <Badge variant="outline" size="sm">
                                  {cycle.closedAt === null ? gt`Open` : gt`Closed`}
                                </Badge>
                                {cycle.closedAt === null ? (
                                  <Badge
                                    variant={
                                      cycle.completeness === "complete" ? "outline" : "warning"
                                    }
                                    size="sm"
                                  >
                                    {cycle.completeness === "complete" ? gt`So far` : gt`Partial`}
                                  </Badge>
                                ) : (
                                  <Badge
                                    variant={isClosedIncomplete ? "warning" : "secondary"}
                                    size="sm"
                                  >
                                    {isClosedIncomplete ? gt`Partial` : gt`Complete`}
                                  </Badge>
                                )}
                              </div>

                              <div className="flex flex-wrap items-center gap-2 tabular-nums">
                                <span className="font-medium text-foreground">
                                  {gt`${{ percent: formatCompactPercent(cycle.lastUsedPercent) }}% used`}
                                </span>
                                {ppDelta ? (
                                  <UsageDeltaBadge
                                    delta={ppDelta}
                                    metricLabel={cycle.windowLabel}
                                    compact
                                  />
                                ) : null}
                                <span className="text-2xs text-muted-foreground">
                                  {observedLabel}
                                </span>
                                {onViewTokensForCycle ? (
                                  <Button
                                    size="xs"
                                    variant="ghost-muted"
                                    onClick={() =>
                                      onViewTokensForCycle({
                                        sinceDay: startDay,
                                        untilDay: endDay,
                                      })
                                    }
                                  >
                                    <span>{gt`View tokens`}</span>
                                    <ArrowUpRightIcon className="size-3" aria-hidden />
                                  </Button>
                                ) : null}
                              </div>
                            </div>
                            {cycleEfficiency !== null ? (
                              <div className="flex flex-col gap-1 border-t border-border/40 pt-1.5">
                                <QuotaTokenEfficiencyReadout
                                  efficiency={cycleEfficiency}
                                  isSoFar={
                                    cycle.closedAt === null && cycleEfficiency.kind === "estimate"
                                  }
                                  provider={cycle.driver}
                                  plan={entry.liveWindowEfficiency?.plan}
                                  windowKind={cycle.windowKind}
                                  windowDurationMins={cycle.windowDurationMins}
                                />
                                {showCycleComparison ? (
                                  <QuotaTokenEfficiencyComparisonReadout
                                    comparison={cycleComparison}
                                  />
                                ) : null}
                              </div>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })
            )}

            <div className="flex flex-col gap-0.5 rounded-md bg-muted/40 px-2.5 py-2 text-2xs text-muted-foreground">
              <span className="font-medium text-foreground">{gt`Capacity: Unavailable`}</span>
              {!imported ? (
                <span>
                  {gt`T3-recorded usage only: external traffic is excluded, and provider capacity cannot be inferred from percentage or token changes.`}
                </span>
              ) : null}
            </div>
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
}

function LimitWindowCard({
  window,
  color,
  now,
  label,
  description,
  quotaTargets = [],
  quotaHistoryByEnvironment,
  onViewTokensForCycle,
}: {
  readonly window: LimitPoolWindow | ServerProviderUsageWindow;
  readonly color: string;
  readonly now: number;
  readonly label?: string | null | undefined;
  readonly description?: string | undefined;
  readonly quotaTargets?: readonly QuotaScopeTarget[];
  readonly quotaHistoryByEnvironment?: ReadonlyMap<EnvironmentId, EnvironmentQuotaHistoryStatus>;
  readonly onViewTokensForCycle?:
    | ((range: { readonly sinceDay: UsageDay; readonly untilDay: UsageDay }) => void)
    | undefined;
}) {
  const gt = useGT();
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const m = useMessages();
  const pool = "columns" in window ? window : null;
  const pace = "columns" in window ? window.pace : paceOf(window, now);
  const timeLeft = "columns" in window ? null : paceRemainingPercent(window, now);
  const remaining = "columns" in window ? window.remainingPercent : remainingPercent(window);
  const nextRefill = pool?.resets.find((reset) => reset.at > now && reset.restoresPercent > 0);
  return (
    <div className="grid items-center gap-x-6 gap-y-3 rounded-lg border border-border/60 p-4 md:grid-cols-[11rem_minmax(0,1fr)]">
      <div className="flex flex-col gap-1">
        {label !== null ? (
          <span className="text-sm font-medium text-foreground">{label ?? window.label}</span>
        ) : null}
        <span className="flex items-baseline gap-2">
          <span className="text-3xl font-semibold text-foreground tabular-nums">
            {usageLimitDisplayPercent(remaining, showUsed)}%
          </span>
          <span className="inline-flex items-center gap-2 text-sm text-muted-foreground">
            <span>
              {showUsed ? (
                <T context="consumed usage percentage">used</T>
              ) : (
                <T context="remaining usage percentage">left</T>
              )}
            </span>
            {pace ? <PaceIcon pace={pace} /> : null}
          </span>
        </span>
        {pool && nextRefill && pool.columns.length > 1 ? (
          <span className="text-xs text-muted-foreground tabular-nums">
            <T context="usage limit refill">
              <span className="font-medium text-foreground">
                ↻ +<Var>{nextRefill.restoresPercent}</Var>%
              </span>{" "}
              in <Var>{formatDuration(nextRefill.at - now, m)}</Var>
            </T>
          </span>
        ) : null}
      </div>
      {"columns" in window ? (
        <PoolBar pool={window} color={color} now={now} />
      ) : (
        <div className="@container/pool min-w-0">
          <div className="relative flex h-5 items-center rounded-md px-2 @2xl/pool:h-8">
            <div
              role="meter"
              aria-label={window.label}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={remaining}
              aria-valuetext={
                timeLeft === null
                  ? undefined
                  : gt`${{ remaining }}% left · ${{ timeLeft }}% of the window left`
              }
              className="absolute inset-0"
            >
              <QuotaTrack
                remaining={remaining}
                refill={
                  window.resetsAt && Date.parse(window.resetsAt) > now ? window.usedPercent : 0
                }
                timeLeft={timeLeft}
                color={color}
              />
            </div>
            <div
              className={cn("relative", timeLeft !== null && timeLeft > 50 ? "me-auto" : "ms-auto")}
            >
              <ResetBadge reset={formatResetsIn(window, now, m, "refill")} />
            </div>
          </div>
        </div>
      )}
      {description ? (
        <p className="text-xs text-muted-foreground md:col-span-2">{description}</p>
      ) : null}
      {quotaHistoryByEnvironment !== undefined ? (
        <WindowTokenEfficiencySection
          window={window}
          targets={quotaTargets}
          quotaHistoryByEnvironment={quotaHistoryByEnvironment}
        />
      ) : null}
      {quotaHistoryByEnvironment !== undefined ? (
        <CycleHistoryDisclosure
          targets={quotaTargets}
          quotaHistoryByEnvironment={quotaHistoryByEnvironment}
          now={now}
          onViewTokensForCycle={onViewTokensForCycle}
        />
      ) : null}
    </div>
  );
}

function ProviderHeading({
  driver,
  label,
}: {
  readonly driver: LimitPool["driver"];
  readonly label: string;
}) {
  return (
    <h2 className="flex items-center gap-2 text-sm font-medium text-foreground">
      <ProviderInstanceIcon
        driverKind={driver}
        displayName={label}
        indicatorBackground="var(--background)"
        className="size-5"
        iconClassName="size-4 text-foreground/80"
      />
      {label}
    </h2>
  );
}

type ExternalUsageLink = ReturnType<typeof collectExternalUsageLinks>[number];

function ExternalUsageMessage({ link }: { readonly link: ExternalUsageLink }) {
  return link.url === CHATGPT_USAGE_URL ? (
    <T>
      T3 Code cannot show limits for ChatGPT connections. View your usage in ChatGPT, or use a Codex
      CLI subscription login to see limits here.
    </T>
  ) : (
    (link.message ?? null)
  );
}

function ManageUsageButton({ link }: { readonly link: ExternalUsageLink }) {
  const gt = useGT();
  return (
    <Button
      variant="ghost-muted"
      size="xs"
      onClick={() => void ensureLocalApi().shell.openExternal(link.url)}
    >
      {gt`Manage usage`}
      <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
    </Button>
  );
}

/** A provider that already has limit bars keeps its external usage note behind an info button. */
function ExternalUsageInfo({ link }: { readonly link: ExternalUsageLink }) {
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        render={<Button size="icon-micro" variant="ghost-muted" aria-label={link.label} />}
      >
        <InfoIcon className="size-3.5" />
      </PopoverTrigger>
      <PopoverPopup
        side="bottom"
        align="start"
        width="md"
        padding="compact"
        aria-label={link.label}
      >
        <div className="flex flex-col items-start gap-1.5 text-xs">
          <p className="text-foreground">
            <ExternalUsageMessage link={link} />
          </p>
          <p className="break-words text-muted-foreground">{link.accounts.join(", ")}</p>
          <span className="-ms-2">
            <ManageUsageButton link={link} />
          </span>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function PoolSection({
  pool,
  now,
  links,
  quotaHistoryByEnvironment,
  onViewTokensForCycle,
}: {
  readonly links: readonly ExternalUsageLink[];
  readonly pool: LimitPool;
  readonly now: number;
  readonly quotaHistoryByEnvironment: ReadonlyMap<EnvironmentId, EnvironmentQuotaHistoryStatus>;
  readonly onViewTokensForCycle?:
    | ((range: { readonly sinceDay: UsageDay; readonly untilDay: UsageDay }) => void)
    | undefined;
}) {
  const color = barColor(pool.driver);
  const label = providerClients.get(pool.driver)?.label ?? String(pool.driver);
  const cards = displayLimitWindows(pool).map((window) => ({
    window,
    targets: window.members.flatMap(resolveMemberQuotaTargets),
  }));
  const m = useMessages();
  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-center gap-1">
        <ProviderHeading driver={pool.driver} label={label} />
        {links.map((link) => (
          <ExternalUsageInfo key={`${link.driver}:${link.url}`} link={link} />
        ))}
      </div>
      <QuotaYieldPanels
        targets={cards.flatMap((card) => card.targets)}
        quotaHistoryByEnvironment={quotaHistoryByEnvironment}
      />
      {cards.map(({ window, targets }) => {
        const details =
          pool.driver === "cursor" ? cursorUsageWindowDetails(window.id, pool, m) : undefined;
        return (
          <LimitWindowCard
            key={`${window.kind}:${window.id}`}
            window={window}
            color={color}
            now={now}
            label={details?.label}
            description={details?.description}
            quotaTargets={targets}
            quotaHistoryByEnvironment={quotaHistoryByEnvironment}
            onViewTokensForCycle={onViewTokensForCycle}
          />
        );
      })}
    </section>
  );
}

export function UsageLimitsPooled({
  presentations,
  showOmpHistory = true,
  now,
  quotaHistoryByEnvironment,
  onViewTokensForCycle,
}: {
  readonly presentations: LimitPresentations;
  readonly showOmpHistory?: boolean;
  readonly now: number;
  readonly quotaHistoryByEnvironment?:
    | ReadonlyMap<EnvironmentId, EnvironmentQuotaHistoryStatus>
    | undefined;
  readonly onViewTokensForCycle?:
    | ((range: { readonly sinceDay: UsageDay; readonly untilDay: UsageDay }) => void)
    | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const [segmentPopover] = useState(() => PopoverCreateHandle<SegmentPayload>());
  const segmentPopoverActions = useRef<PopoverPrimitive.Root.Actions | null>(null);
  const fallbackHistory = useUsageQuotaHistory(null, {
    includeSnapshots: false,
    comparisonTimeZone: quotaHistoryByEnvironment === undefined ? getClientTimeZone() : undefined,
    includeTokenEfficiency: true,
    enabled: quotaHistoryByEnvironment === undefined,
  });
  const resolvedQuotaHistory = quotaHistoryByEnvironment ?? fallbackHistory.byEnvironment;
  const pools = collectLimitPools(collectLimitAccounts(presentations), now);
  const quotaSources = collectDisplayQuotaSources(presentations);
  const notices = collectLimitNotices(presentations, m);
  const externalLinks = collectExternalUsageLinks(presentations, m);
  const importedTargets: QuotaScopeTarget[] = [];

  const sourceEnvironmentByKey = new Map<
    string,
    { readonly environmentId: EnvironmentId; readonly environmentLabel: string }
  >();
  for (const [environmentId, presentation] of presentations) {
    if (showOmpHistory) {
      const seen = new Set<string>();
      for (const cycle of resolvedQuotaHistory.get(environmentId)?.history?.cycles ?? []) {
        const { scopeTargetKey, windowId, driver, windowLabel } = cycle;
        if (!scopeTargetKey.startsWith(`omp:${driver}:`) || !windowId.startsWith("omp:")) continue;
        const key = `${scopeTargetKey}:${windowId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        importedTargets.push({
          environmentId,
          driver,
          windowKind: cycle.windowKind,
          windowLabel,
          accountKey: cycle.accountScopeKey,
          environmentLabel: presentation.entry.target.label,
          scopeTargetKey,
          windowId,
          accountLabel: `${driver} · ${scopeTargetKey.split(":")[2]?.slice(0, 8)} · ${windowLabel}`,
        });
      }
    }
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      if (source.kind === "codexCli") {
        sourceEnvironmentByKey.set(`${environmentId}:${source.id}`, {
          environmentId,
          environmentLabel: presentation.entry.target.label,
        });
      }
    }
  }

  const unplacedLinks = externalLinks.filter(
    (link) => !pools.some((pool) => pool.driver === link.driver),
  );
  return (
    <div className="flex flex-col gap-8">
      {pools.length === 0 &&
      notices.length === 0 &&
      externalLinks.length === 0 &&
      importedTargets.length === 0 &&
      quotaSources.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          <T>No provider on the selected environments reports subscription limits.</T>
        </p>
      ) : null}
      <SegmentPopoverContext value={segmentPopover}>
        {pools.map((pool) => (
          <PoolSection
            key={pool.driver}
            pool={pool}
            links={externalLinks.filter((link) => link.driver === pool.driver)}
            now={now}
            quotaHistoryByEnvironment={resolvedQuotaHistory}
            onViewTokensForCycle={onViewTokensForCycle}
          />
        ))}
      </SegmentPopoverContext>
      <CycleHistoryDisclosure
        targets={importedTargets}
        quotaHistoryByEnvironment={resolvedQuotaHistory}
        now={now}
      />
      <Popover handle={segmentPopover} actionsRef={segmentPopoverActions}>
        {({ payload }) =>
          payload ? (
            <ActiveSegmentPopover
              handle={segmentPopover}
              actions={segmentPopoverActions}
              payload={payload}
              pools={pools}
              presentations={presentations}
              now={now}
            />
          ) : null
        }
      </Popover>
      {quotaSources.map((source) =>
        source.kind === "codexCli" ? (
          <section key={source.key} className="flex flex-col gap-3">
            <ProviderHeading driver={PROVIDER_PRESENTATION.codex.driverKind} label={source.label} />
            {source.quotaAccounts?.map((account) => {
              const sourceEnv = sourceEnvironmentByKey.get(source.key);
              const scopeTargetKey =
                account.providerInstanceId !== undefined
                  ? `provider:${account.providerInstanceId}`
                  : `usageLimitSource:${source.id}:${account.id}`;
              const targets = sourceEnv
                ? account.windows.map((window) => ({
                    ...sourceEnv,
                    scopeTargetKey,
                    accountKey: account.id,
                    accountLabel: account.label,
                    driver: PROVIDER_PRESENTATION.codex.driverKind,
                    windowId: window.id,
                    windowKind: window.kind,
                    windowLabel: window.label,
                  }))
                : [];
              return (
                <div key={account.id} className="flex flex-col gap-3">
                  <h3 className="text-sm font-medium">{account.label}</h3>
                  <QuotaYieldPanels
                    targets={targets}
                    quotaHistoryByEnvironment={resolvedQuotaHistory}
                  />
                  {account.windows.map((window, index) => (
                    <LimitWindowCard
                      key={window.id}
                      window={window}
                      color={PROVIDER_PRESENTATION.codex.color}
                      now={now}
                      quotaTargets={targets[index] ? [targets[index]] : []}
                      quotaHistoryByEnvironment={resolvedQuotaHistory}
                      onViewTokensForCycle={onViewTokensForCycle}
                    />
                  ))}
                </div>
              );
            })}
          </section>
        ) : (
          <section key={source.key} className="space-y-3 rounded-xl border p-4">
            <h2 className="text-sm font-medium">{source.label}</h2>
            {source.quotaAccounts?.map((account) => (
              <div key={account.id} className="space-y-1">
                <h3 className="text-sm font-medium">{account.label}</h3>
                {account.windows.map((window) => {
                  const reset = formatResetsIn(window, now, m);
                  return (
                    <div
                      key={window.id}
                      className="flex justify-between gap-3 text-sm text-muted-foreground"
                    >
                      <span>{window.label}</span>
                      <span>
                        {gt`${{ remaining: remainingPercent(window) }}% left`}
                        {reset ? ` · ${reset}` : ""}
                      </span>
                    </div>
                  );
                })}
              </div>
            ))}
          </section>
        ),
      )}
      {unplacedLinks.map((link) => (
        <section
          key={`${link.driver}:${link.url}`}
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4"
        >
          <div className="flex min-w-0 flex-1 items-center gap-3">
            {link.url === CHATGPT_USAGE_URL ? (
              <OpenAI className="size-5 shrink-0" aria-hidden="true" />
            ) : null}
            <div className="min-w-0 space-y-1">
              <h2 className="text-sm font-medium">{link.label}</h2>
              <p className="text-xs break-words text-muted-foreground">
                {link.accounts.join(", ")}
              </p>
              <p className="max-w-xl text-xs text-muted-foreground empty:hidden">
                <ExternalUsageMessage link={link} />
              </p>
            </div>
          </div>
          <ManageUsageButton link={link} />
        </section>
      ))}
      <LimitNotices notices={notices} />
    </div>
  );
}

function LimitNotices({ notices }: { readonly notices: readonly string[] }) {
  if (notices.length === 0) return null;
  return (
    <Alert variant="warning" controlAlignment="first-line">
      <AlertTriangleIcon />
      {notices.map((notice) => (
        <AlertTitle key={notice} className="break-words">
          {notice}
        </AlertTitle>
      ))}
    </Alert>
  );
}
