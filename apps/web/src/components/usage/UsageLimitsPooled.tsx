import {
  AuthOrchestrationReadScope,
  isProviderTextGenerationCapable,
  type EnvironmentId,
  type ServerProvider,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { resolveDefaultWarmUpModel } from "@t3tools/client-runtime/state/warm-up";
import {
  CHATGPT_USAGE_URL,
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  displayLimitWindows,
  sortUsageWindows,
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
import { T, Var, useGT, useMessages, plural, part, msg } from "gt-react";
import type { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  AlertTriangleIcon,
  ExternalLinkIcon,
  FlameIcon,
  InfoIcon,
  LayoutGridIcon,
  LayersIcon,
  TicketIcon,
} from "lucide-react";
import {
  createContext,
  Fragment,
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
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScopeDenied } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { warmUpEnvironment } from "../../state/warmUp";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { providerClients } from "../settings/providerDriverMeta";
import { RedactedSensitiveText } from "../settings/RedactedSensitiveText";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { OpenAI } from "../Icons";
import { Alert, AlertTitle } from "../ui/alert";
import { Popover, PopoverCreateHandle, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { isWarmUpEntryEligible } from "../warmUp/WarmUpPoolPanel";
import {
  PaceIcon,
  ResetCreditDialog,
  ResetCredits,
  WindowBar,
  barColor,
  usePaceMark,
  useResetCredit,
} from "./UsageLimits";
import {
  USAGE_LIMITS_LAYOUTS,
  USAGE_LIMITS_SORTS,
  type UsageLimitsLayout,
  type UsageLimitsSort,
} from "./usagePagePreferences";
import {
  collectExternalUsageLinks,
  collectLimitNotices,
  cursorUsageWindowDetails,
  formatDuration,
  formatResetsIn,
  resetCreditChoices,
} from "@t3tools/shared/usageLimitsCopy";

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

function AccountAvatar({
  account,
  className,
}: {
  readonly account: LimitAccount;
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
  window,
  reset,
  now,
  redeem,
  onRedeem,
}: {
  readonly account: LimitAccount;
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
          <AccountAvatar account={account} />
          <span className="truncate">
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
                  disabled={redeem.busy || !redeem.canManageProviders}
                  className="ms-auto"
                  onClick={() => onRedeem(choice)}
                >
                  {redeem.busy ? gt`Using…` : choice.actionLabel}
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
type SegmentPayload = Omit<Parameters<typeof SegmentPopover>[0], "now" | "onRedeem">;
const SegmentPopoverContext = createContext<ReturnType<
  typeof PopoverCreateHandle<SegmentPayload>
> | null>(null);

function ActiveSegmentPopover({
  handle,
  actions,
  payload,
  pools,
  now,
}: {
  readonly handle: ReturnType<typeof PopoverCreateHandle<SegmentPayload>>;
  readonly actions: RefObject<PopoverPrimitive.Root.Actions | null>;
  readonly payload: SegmentPayload;
  readonly pools: readonly LimitPool[];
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
      {redeem.busy || redeem.status ? (
        <span role="status" className="col-span-full text-xs text-muted-foreground">
          <AccountName account={props.account} className="font-medium text-foreground" />{" "}
          {redeem.busy ? gt`Using reset credit…` : redeem.status}
        </span>
      ) : null}
    </>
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
  const [segmentRef, paceMark] = usePaceMark(
    timeLeft === null ? null : usageLimitDisplayPercent(timeLeft, showUsed),
  );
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
  const showRefillHatch = remaining < 100 && Boolean(reset) && refillPercent > 0;
  const hatchWidth = Math.min(100 - remaining, refillPercent);
  // A bare 45° gradient repeats every 5√2px, so some stripes rasterize thinner; a whole-pixel tile doesn't.
  const hatchPattern = {
    backgroundImage: `repeating-linear-gradient(135deg, transparent 0 1px, ${color} 1px 2px, transparent 2px 50%)`,
    backgroundSize: "7px 7px",
  };
  return (
    <>
      <PopoverTrigger
        handle={popover}
        payload={payload}
        openOnHover
        render={
          <button
            ref={segmentRef}
            type="button"
            style={{ gridColumn: index, gridRow: 1, ...paceMark?.gappedTrack }}
            aria-label={segmentLabel}
            className="relative h-5 min-w-0 cursor-pointer rounded-md bg-muted text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background data-[popup-open]:ring-1 data-[popup-open]:ring-inset data-[popup-open]:ring-border @2xl/pool:h-8"
          />
        }
      >
        <div aria-hidden className="absolute inset-0 overflow-hidden rounded-md">
          {/* Clipped inside the rounded clip so the bar's own corners keep their antialiasing. */}
          <div className="absolute inset-0" style={paceMark?.gap}>
            <div
              aria-hidden
              className="absolute inset-y-0 left-0 overflow-hidden rounded-md"
              style={{ width: `${displayed}%` }}
            >
              <div className="absolute inset-0 opacity-35" style={{ backgroundColor: color }} />
              {showUsed && showRefillHatch && displayed > 0 ? (
                <div
                  aria-hidden
                  className="absolute inset-y-0 right-0 opacity-20"
                  style={{
                    width: `${(hatchWidth / displayed) * 100}%`,
                    ...hatchPattern,
                  }}
                />
              ) : null}
            </div>
            {!showUsed && showRefillHatch ? (
              <div
                aria-hidden
                className="absolute inset-y-0 right-0 opacity-20"
                style={{
                  width: `${hatchWidth}%`,
                  ...hatchPattern,
                }}
              />
            ) : null}
          </div>
        </div>
        {paceMark ? (
          <span
            aria-hidden
            className="absolute inset-y-0.5 w-0.5 -translate-x-1/2 rounded-full bg-foreground"
            style={paceMark.tick}
          />
        ) : null}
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
          {resetsIn || credits ? (
            <span className="ms-auto flex min-w-0 items-center gap-1.5 overflow-hidden rounded-sm bg-background/85 px-1.5 py-0.5 text-2xs whitespace-nowrap text-foreground tabular-nums">
              {refillIn ?? ""}
              {credits ? (
                <>
                  {resetsIn ? (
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
          ) : null}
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

function PoolWindowCard({
  pool,
  color,
  now,
  label,
  description,
}: {
  readonly pool: LimitPoolWindow;
  readonly color: string;
  readonly now: number;
  readonly label?: string | null | undefined;
  readonly description?: string | undefined;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const m = useMessages();
  const nextRefill = pool.resets.find((reset) => reset.at > now && reset.restoresPercent > 0);
  return (
    <div className="grid items-center gap-x-6 gap-y-3 rounded-lg border border-border/60 p-4 md:grid-cols-[11rem_minmax(0,1fr)]">
      <div className="flex flex-col gap-1">
        {label !== null ? (
          <span className="text-sm font-medium text-foreground">{label ?? pool.label}</span>
        ) : null}
        <span className="flex items-baseline gap-2">
          <span className="text-3xl font-semibold text-foreground tabular-nums">
            {usageLimitDisplayPercent(pool.remainingPercent, showUsed)}%
          </span>
          <span className="inline-flex items-center gap-2 text-sm text-muted-foreground">
            <span>
              {showUsed ? (
                <T context="consumed usage percentage">used</T>
              ) : (
                <T context="remaining usage percentage">left</T>
              )}
            </span>
            {pool.pace ? <PaceIcon pace={pool.pace} /> : null}
          </span>
        </span>
        {nextRefill && pool.columns.length > 1 ? (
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
      <PoolBar pool={pool} color={color} now={now} />
      {description ? (
        <p className="text-xs text-muted-foreground md:col-span-2">{description}</p>
      ) : null}
    </div>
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
}: {
  readonly pool: LimitPool;
  readonly now: number;
  readonly links: readonly ExternalUsageLink[];
}) {
  const color = barColor(pool.driver);
  const label = providerClients.get(pool.driver)?.label ?? String(pool.driver);
  const windows = displayLimitWindows(pool);
  const m = useMessages();
  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-center gap-1">
        <h2 className="flex items-center gap-2 text-sm font-medium text-foreground">
          <ProviderInstanceIcon
            driverKind={pool.driver}
            displayName={label}
            indicatorBackground="var(--background)"
            className="size-5"
            iconClassName="size-4 text-foreground/80"
          />
          {label}
        </h2>
        {links.map((link) => (
          <ExternalUsageInfo key={`${link.driver}:${link.url}`} link={link} />
        ))}
      </div>
      {windows.map((window) => {
        const details =
          pool.driver === "cursor" ? cursorUsageWindowDetails(window.id, pool, m) : undefined;
        return (
          <PoolWindowCard
            key={`${window.kind}:${window.id}`}
            pool={window}
            color={color}
            now={now}
            label={details?.label}
            description={details?.description}
          />
        );
      })}
    </section>
  );
}

const SORT_OPTIONS: ReadonlyArray<{
  readonly value: UsageLimitsSort;
  readonly label: string;
}> = [
  { value: "default", label: msg("Default order") },
  { value: "session_asc", label: msg("5h remaining: low to high") },
  { value: "session_desc", label: msg("5h remaining: high to low") },
  { value: "weekly_asc", label: msg("Weekly remaining: low to high") },
  { value: "weekly_desc", label: msg("Weekly remaining: high to low") },
];

function isUsageLimitsLayout(value: string | null | undefined): value is UsageLimitsLayout {
  return USAGE_LIMITS_LAYOUTS.some((option) => option === value);
}

function isUsageLimitsSort(value: string | null | undefined): value is UsageLimitsSort {
  return USAGE_LIMITS_SORTS.some((option) => option === value);
}

function accountDisplaySortName(account: LimitAccount): string {
  return (account.displayName ?? account.email ?? account.key).toLowerCase();
}

function buildEffectiveWindowsByAccount(
  accounts: readonly LimitAccount[],
  pools: readonly LimitPool[],
): ReadonlyMap<string, readonly ServerProviderUsageWindow[]> {
  const effectiveLookup = new Map<string, ServerProviderUsageWindow>();
  for (const pool of pools) {
    for (const poolWindow of pool.windows) {
      for (const member of poolWindow.members) {
        effectiveLookup.set(
          `${member.account.key}\0${member.window.kind}\0${member.window.id}`,
          member.window,
        );
      }
    }
  }
  const byAccount = new Map<string, readonly ServerProviderUsageWindow[]>();
  for (const account of accounts) {
    const ordered = sortUsageWindows(account.driver, account.limits.windows);
    byAccount.set(
      account.key,
      ordered.map(
        (window) => effectiveLookup.get(`${account.key}\0${window.kind}\0${window.id}`) ?? window,
      ),
    );
  }
  return byAccount;
}

export function accountRemainingForSort(
  account: LimitAccount,
  kind: "session" | "weekly",
  effectiveWindows: readonly ServerProviderUsageWindow[],
): number | null {
  const matching = effectiveWindows.filter((window) => window.kind === kind);
  if (matching.length === 0) return null;
  const preferred =
    account.driver === "claudeAgent" && kind === "weekly"
      ? (matching.find((window) => window.id === "seven_day") ?? matching[0])
      : matching[0];
  return preferred ? remainingPercent(preferred) : null;
}

export function sortLimitAccounts(
  accounts: readonly LimitAccount[],
  sort: UsageLimitsSort,
  effectiveWindowsByAccount: ReadonlyMap<string, readonly ServerProviderUsageWindow[]>,
): readonly LimitAccount[] {
  if (sort === "default") return accounts;
  const kind = sort.startsWith("session_") ? "session" : "weekly";
  const direction = sort.endsWith("_asc") ? 1 : -1;
  return [...accounts].sort((left, right) => {
    const leftRemaining = accountRemainingForSort(
      left,
      kind,
      effectiveWindowsByAccount.get(left.key) ?? left.limits.windows,
    );
    const rightRemaining = accountRemainingForSort(
      right,
      kind,
      effectiveWindowsByAccount.get(right.key) ?? right.limits.windows,
    );
    if (leftRemaining === null && rightRemaining !== null) return 1;
    if (leftRemaining !== null && rightRemaining === null) return -1;
    if (leftRemaining !== null && rightRemaining !== null && leftRemaining !== rightRemaining) {
      return (leftRemaining - rightRemaining) * direction;
    }
    return (
      accountDisplaySortName(left).localeCompare(accountDisplaySortName(right)) ||
      left.key.localeCompare(right.key)
    );
  });
}

function sortPoolForDisplay(
  pool: LimitPool,
  sort: UsageLimitsSort,
  effectiveWindowsByAccount: ReadonlyMap<string, readonly ServerProviderUsageWindow[]>,
): LimitPool {
  if (sort === "default") return pool;
  const sortedAccounts = sortLimitAccounts(pool.accounts, sort, effectiveWindowsByAccount);
  const rank = new Map(sortedAccounts.map((account, index) => [account.key, index]));
  return {
    ...pool,
    accounts: sortedAccounts,
    windows: pool.windows.map((window) => ({
      ...window,
      columns: [...window.columns].sort(
        (left, right) => (rank.get(left.account.key) ?? 0) - (rank.get(right.account.key) ?? 0),
      ),
    })),
  };
}

interface NativeWarmUpTarget {
  readonly environmentId: EnvironmentId;
  readonly provider: ServerProvider;
}

function resolveNativeWarmUpTargets(
  presentations: Parameters<typeof collectLimitAccounts>[0],
): ReadonlyMap<string, NativeWarmUpTarget> {
  const targets = new Map<string, NativeWarmUpTarget>();
  for (const [environmentId, presentation] of presentations) {
    for (const provider of presentation.serverConfig?.providers ?? []) {
      targets.set(`${environmentId}:${provider.instanceId}`, { environmentId, provider });
    }
  }
  return targets;
}

function resolveProviderWarmUpBlockReason(
  provider: ServerProvider,
  gt: ReturnType<typeof useGT>,
): string | null {
  if (provider.enabled === false) {
    return gt`Provider account is disabled.`;
  }
  if (provider.driver === "fx" || provider.driver === "kiro") {
    return gt`This provider does not support one-shot warm-up requests.`;
  }
  if (provider.driver === "antigravity" && provider.supportsTextGeneration === false) {
    return provider.auth.status === "unauthenticated"
      ? gt`Sign in to this Antigravity account before warming it up.`
      : gt`Antigravity one-shot text generation is unavailable for this account.`;
  }
  if (!isProviderTextGenerationCapable(provider)) {
    return gt`This provider account does not support one-shot text generation.`;
  }
  return null;
}

function AccountWarmUpAction({ target }: { readonly target: NativeWarmUpTarget }) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId, provider } = target;
  const readDenied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationReadScope);
  const canOperate = useAtomValue(warmUpEnvironment.runNow.permissionAtom(environmentId));
  const warmUpQuery = useEnvironmentQuery(
    !readDenied ? warmUpEnvironment.live({ environmentId, input: {} }) : null,
    messages,
  );
  const upsertEntry = useAtomCommand(warmUpEnvironment.upsertEntry, { reportFailure: false });
  const runNow = useAtomCommand(warmUpEnvironment.runNow, { reportFailure: false });
  const [sending, setSending] = useState(false);

  const matchingEntries = (warmUpQuery.data?.entries ?? []).filter(
    (entry) => entry.instanceId === provider.instanceId,
  );
  const entry = matchingEntries.find(isWarmUpEntryEligible) ?? matchingEntries[0];
  const providerBlockReason = resolveProviderWarmUpBlockReason(provider, gt);
  const blockReason = !canOperate
    ? gt`Read-only session: sending warm-up requests is disabled.`
    : entry !== undefined
      ? (entry.unsupportedReason ??
        (entry.disabled ? gt`Provider account is disabled.` : null) ??
        (entry.missing ? gt`Provider account is no longer configured.` : null))
      : providerBlockReason;
  const isLoadingPool = !readDenied && warmUpQuery.data === null && warmUpQuery.isPending;
  const isRunning = sending || entry?.lastStatus === "running";
  const disabled = !canOperate || blockReason !== null || isRunning || isLoadingPool;

  const handleSend = async () => {
    if (disabled) return;
    setSending(true);
    let targetEntryId = entry?.entryId;
    if (targetEntryId === undefined) {
      const defaultModel = resolveDefaultWarmUpModel({
        driver: provider.driver,
        models: provider.models,
      });
      const upsertResult = await upsertEntry({
        environmentId,
        input: {
          instanceId: provider.instanceId,
          ...(defaultModel !== undefined ? { model: defaultModel } : {}),
        },
      });
      if (upsertResult._tag === "Failure") {
        setSending(false);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Failed to add warm-up account`,
            description: thrownErrorMessage(upsertResult.cause, messages) ?? gt`An error occurred.`,
          }),
        );
        return;
      }
      targetEntryId = upsertResult.value.entries.find(
        (candidate) => candidate.instanceId === provider.instanceId,
      )?.entryId;
      if (targetEntryId === undefined) {
        setSending(false);
        return;
      }
    }
    const runResult = await runNow({
      environmentId,
      input: { entryIds: [targetEntryId] },
    });
    setSending(false);
    if (runResult._tag === "Failure") {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Failed to send warm-up prompt`,
          description: thrownErrorMessage(runResult.cause, messages) ?? gt`An error occurred.`,
        }),
      );
    }
  };

  const button = (
    <Button
      size="xs"
      variant="outline"
      disabled={disabled}
      onClick={() => void handleSend()}
      aria-label={gt`Send warm-up to ${{ account: provider.displayName ?? provider.instanceId }}`}
    >
      <FlameIcon className="size-3.5" aria-hidden />
      {isRunning ? gt`Sending…` : gt`Warm up`}
    </Button>
  );

  const tooltipText =
    blockReason ??
    (entry?.lastStatus === "failed" && entry.lastError
      ? entry.lastError
      : entry?.lastStatus === "succeeded"
        ? gt`Last warm-up succeeded. Click to send again.`
        : null);

  return (
    <div className="flex shrink-0 items-center gap-1.5">
      {entry?.lastStatus === "failed" ? (
        <Badge size="sm" variant="error">
          <T context="warm-up entry status">Failed</T>
        </Badge>
      ) : entry?.lastStatus === "succeeded" ? (
        <Badge size="sm" variant="success">
          <T context="warm-up entry status">Warmed</T>
        </Badge>
      ) : null}
      {tooltipText ? (
        <Tooltip>
          <TooltipTrigger render={<span className="inline-flex">{button}</span>} />
          <TooltipPopup>{tooltipText}</TooltipPopup>
        </Tooltip>
      ) : (
        button
      )}
    </div>
  );
}

function AccountLimitCard({
  account,
  windows,
  now,
  showDriverLabel,
  warmUpTarget,
}: {
  readonly account: LimitAccount;
  readonly windows: readonly ServerProviderUsageWindow[];
  readonly now: number;
  readonly showDriverLabel: boolean;
  readonly warmUpTarget: NativeWarmUpTarget | undefined;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const gt = useGT();
  const m = useMessages();
  const driverLabel = providerClients.get(account.driver)?.label ?? String(account.driver);
  const color = normalizeProviderAccentColor(account.accentColor) ?? barColor(account.driver);
  const title = account.displayName ?? account.email ?? driverLabel;
  const meta = [
    showDriverLabel ? driverLabel : null,
    account.plan ?? null,
    account.environments.length > 0
      ? account.environments.map((environment) => environment.label).join(", ")
      : account.sourceLabel,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <article
      data-slot="usage-limit-account-card"
      className="flex min-w-0 flex-col gap-3 rounded-lg border border-border/60 bg-card/40 p-4"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <AccountAvatar account={account} />
          <div className="min-w-0">
            <h3 className="truncate text-sm font-medium text-foreground">{title}</h3>
            {meta ? <p className="truncate text-2xs text-muted-foreground">{meta}</p> : null}
          </div>
        </div>
        {warmUpTarget ? <AccountWarmUpAction target={warmUpTarget} /> : null}
      </div>

      {windows.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          <T>No limits reported.</T>
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          {windows.map((window) => {
            const pace = paceOf(window, now);
            const resetsIn = formatResetsIn(window, now, m);
            const remaining = remainingPercent(window);
            const displayed = usageLimitDisplayPercent(remaining, showUsed);
            return (
              <div key={`${window.kind}:${window.id}`} className="flex flex-col gap-0.5">
                <div className="flex items-center gap-2 text-xs">
                  <span className="truncate text-muted-foreground">{window.label}</span>
                  <span className="ms-auto shrink-0 font-semibold text-foreground tabular-nums">
                    {showUsed ? gt`${{ used: displayed }}% used` : gt`${{ remaining }}% left`}
                  </span>
                  {pace ? <PaceIcon pace={pace} /> : null}
                  {resetsIn ? (
                    <span className="shrink-0 text-2xs whitespace-nowrap text-muted-foreground tabular-nums">
                      {resetsIn}
                    </span>
                  ) : null}
                </div>
                <WindowBar color={color} window={window} now={now} />
              </div>
            );
          })}
        </div>
      )}

      {account.redeem && account.limits.resetCredits?.availableCount ? (
        <div className="border-t border-border/50 pt-2">
          <ResetCredits
            environmentId={account.redeem.environmentId}
            input={account.redeem.input}
            credits={account.limits.resetCredits}
            now={now}
          />
        </div>
      ) : null}
    </article>
  );
}

export function UsageLimitsPooled({
  presentations,
  now,
  layout = "pooled",
  onLayoutChange,
  sort = "default",
  onSortChange,
}: {
  readonly presentations: Parameters<typeof collectLimitAccounts>[0];
  readonly now: number;
  readonly layout?: UsageLimitsLayout | undefined;
  readonly onLayoutChange?: ((layout: UsageLimitsLayout) => void) | undefined;
  readonly sort?: UsageLimitsSort | undefined;
  readonly onSortChange?: ((sort: UsageLimitsSort) => void) | undefined;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const gt = useGT();
  const m = useMessages();
  const [segmentPopover] = useState(() => PopoverCreateHandle<SegmentPayload>());
  const segmentPopoverActions = useRef<PopoverPrimitive.Root.Actions | null>(null);
  const accounts = collectLimitAccounts(presentations);
  const pools = collectLimitPools(accounts, now);
  const effectiveWindowsByAccount = buildEffectiveWindowsByAccount(accounts, pools);
  const displayPools = pools.map((pool) =>
    sortPoolForDisplay(pool, sort, effectiveWindowsByAccount),
  );
  const sortedAccounts = sortLimitAccounts(accounts, sort, effectiveWindowsByAccount);
  const warmUpTargets = resolveNativeWarmUpTargets(presentations);
  const driverCount = new Set(accounts.map((account) => account.driver)).size;
  const quotaSources = collectHttpQuotaSources(presentations);
  const notices = collectLimitNotices(presentations, m);
  const externalLinks = collectExternalUsageLinks(presentations, m);
  const unplacedLinks = externalLinks.filter(
    (link) => !pools.some((pool) => pool.driver === link.driver),
  );
  const currentSortLabel = SORT_OPTIONS.find((option) => option.value === sort)?.label;
  const showControls = accounts.length > 0 && (onLayoutChange || onSortChange);

  return (
    <div className="flex flex-col gap-6">
      {showControls ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {onLayoutChange ? (
            <ToggleGroup
              aria-label={gt`Limits view`}
              variant="segmented"
              value={[layout]}
              onValueChange={(next) => {
                const value = next[0];
                if (isUsageLimitsLayout(value)) onLayoutChange(value);
              }}
            >
              <Toggle value="pooled">
                <LayersIcon className="size-3.5" aria-hidden />
                <T>By window</T>
              </Toggle>
              <Toggle value="accounts">
                <LayoutGridIcon className="size-3.5" aria-hidden />
                <T>By account</T>
              </Toggle>
            </ToggleGroup>
          ) : (
            <span />
          )}
          {onSortChange ? (
            <div className="w-56 max-w-full">
              <Select
                value={sort}
                onValueChange={(value) => {
                  if (isUsageLimitsSort(value)) onSortChange(value);
                }}
              >
                <SelectTrigger aria-label={gt`Sort accounts`} size="compact">
                  <SelectValue>{currentSortLabel && m(currentSortLabel)}</SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  {SORT_OPTIONS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {m(option.label)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          ) : null}
        </div>
      ) : null}

      {pools.length === 0 &&
      notices.length === 0 &&
      externalLinks.length === 0 &&
      quotaSources.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          <T>No provider on the selected environments reports subscription limits.</T>
        </p>
      ) : null}

      {layout === "accounts" && sortedAccounts.length > 0 ? (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {sortedAccounts.map((account) => (
            <AccountLimitCard
              key={account.key}
              account={account}
              windows={effectiveWindowsByAccount.get(account.key) ?? account.limits.windows}
              now={now}
              showDriverLabel={driverCount > 1}
              warmUpTarget={warmUpTargets.get(account.key)}
            />
          ))}
        </div>
      ) : (
        <>
          <SegmentPopoverContext value={segmentPopover}>
            {displayPools.map((pool) => (
              <Fragment key={pool.driver}>
                <PoolSection
                  pool={pool}
                  now={now}
                  links={externalLinks.filter((link) => link.driver === pool.driver)}
                />
              </Fragment>
            ))}
          </SegmentPopoverContext>
          <Popover handle={segmentPopover} actionsRef={segmentPopoverActions}>
            {({ payload }) =>
              payload ? (
                <ActiveSegmentPopover
                  handle={segmentPopover}
                  actions={segmentPopoverActions}
                  payload={payload}
                  pools={displayPools}
                  now={now}
                />
              ) : null
            }
          </Popover>
        </>
      )}
      {quotaSources.map((source) => (
        <section key={source.key} className="space-y-3 rounded-xl border p-4">
          <h2 className="text-sm font-medium">{source.label}</h2>
          {source.quotaAccounts?.map((account) => (
            <div key={account.id} className="space-y-1">
              <h3 className="text-sm font-medium">{account.label}</h3>
              {account.windows.map((window) => {
                const remaining = remainingPercent(window);
                const reset = formatResetsIn(window, now, m);
                return (
                  <div
                    key={window.id}
                    className="flex justify-between gap-3 text-sm text-muted-foreground"
                  >
                    <span>{window.label}</span>
                    <span>
                      {showUsed
                        ? gt`${{ used: usageLimitDisplayPercent(remaining, true) }}% used`
                        : gt`${{ remaining }}% left`}
                      {reset ? ` · ${reset}` : ""}
                    </span>
                  </div>
                );
              })}
            </div>
          ))}
        </section>
      ))}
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
