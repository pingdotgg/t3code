import { useAtomValue } from "@effect/atom-react";
import type { ServerProvider } from "@t3tools/contracts";
import {
  collectLimitAccounts,
  collectLimitPools,
  type LimitPool,
  type LimitPoolWindow,
  paceRemainingPercent,
} from "@t3tools/shared/usageLimits";
import { formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { useNavigate } from "@tanstack/react-router";
import type { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import { plural, part, useGT, useMessages } from "gt-react";
import { TicketIcon } from "lucide-react";
import { memo, type CSSProperties, type RefObject, useLayoutEffect, useRef, useState } from "react";

import { useClientSettings, usePrimarySettings } from "../../hooks/useSettings";
import { environmentPresentations } from "../../state/presentation";
import { cn } from "../../lib/utils";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Popover, PopoverCreateHandle, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { providerClients } from "../settings/providerDriverMeta";
import { useSidebarMobile } from "../ui/sidebar";
import {
  usageMeterDisplayPercent,
  usageMeterTone,
  usageMeterWindows,
  type UsageMeterTone,
} from "./usageMeters";

const STROKE_BY_TONE: Record<UsageMeterTone, string> = {
  ok: "stroke-success",
  warn: "stroke-warning",
  critical: "stroke-destructive",
};

const BACKGROUND_BY_TONE: Record<UsageMeterTone, string> = {
  ok: "bg-success",
  warn: "bg-warning",
  critical: "bg-destructive",
};

const INNER_RING_RADIUS = 12.5;
const OUTER_RING_RADIUS = 17.5;
/** Hover intent: rings are dense, so a glide across the row must not flicker panels open. */
const OPEN_INTENT_MS = 120;
const CLOSE_DELAY_MS = 80;
const ROW_DELAY_MS = 60;
const ROW_STAGGER_MS = 50;

function providerLabel(driver: ServerProvider["driver"]): string {
  return providerClients.get(driver)?.label ?? String(driver);
}

/** One ring is one allowance, and its arc is what is left of it. */
function UsageRing({
  window: limitWindow,
  radius,
}: {
  readonly window: LimitPoolWindow;
  readonly radius: number;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const percent = usageMeterDisplayPercent(limitWindow, showUsed);
  return (
    <g fill="none" strokeWidth={3} transform="rotate(-90 20 20)">
      <circle cx={20} cy={20} r={radius} className="stroke-sidebar-foreground/12" />
      <circle
        cx={20}
        cy={20}
        r={radius}
        pathLength={100}
        strokeDasharray={100}
        strokeDashoffset={100 - percent}
        strokeLinecap="round"
        className={cn(
          "transition-[stroke-dashoffset] duration-700 ease-out motion-reduce:transition-none",
          STROKE_BY_TONE[usageMeterTone(limitWindow.remainingPercent)],
        )}
      />
    </g>
  );
}

function UsageMeterGlyph({
  pool,
  className,
  iconClassName,
}: {
  readonly pool: LimitPool;
  readonly className?: string | undefined;
  readonly iconClassName: string;
}) {
  const windows = usageMeterWindows(pool);
  return (
    <span className={cn("relative grid shrink-0 place-items-center", className)}>
      <svg viewBox="0 0 40 40" className="absolute inset-0 size-full" aria-hidden>
        {windows.map((window, index) => (
          <UsageRing
            key={window.id}
            window={window}
            radius={windows.length === 1 || index === 1 ? OUTER_RING_RADIUS : INNER_RING_RADIUS}
          />
        ))}
      </svg>
      <ProviderInstanceIcon
        driverKind={pool.driver}
        displayName={providerLabel(pool.driver)}
        iconClassName={iconClassName}
      />
    </span>
  );
}

/** One meter button: hovering opens the panel, clicking goes to the usage page. */
function UsageMeter({
  pool,
  handle,
  onOpenUsage,
}: {
  readonly pool: LimitPool;
  readonly handle: ReturnType<typeof PopoverCreateHandle<ServerProvider["driver"]>>;
  readonly onOpenUsage: () => void;
}) {
  const gt = useGT();
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const label = providerLabel(pool.driver);
  const description = usageMeterWindows(pool)
    .map((window) =>
      showUsed
        ? gt`${{ label: window.label }}: ${{ used: usageMeterDisplayPercent(window, true) }}% used`
        : gt`${{ label: window.label }}: ${{ remaining: window.remainingPercent }}% left`,
    )
    .join(", ");
  return (
    <PopoverTrigger
      handle={handle}
      payload={pool.driver}
      openOnHover
      delay={OPEN_INTENT_MS}
      closeDelay={CLOSE_DELAY_MS}
      render={
        <button
          type="button"
          data-sidebar-usage-meter={pool.driver}
          aria-label={`${label}, ${description}`}
          onClick={onOpenUsage}
          className="relative grid size-10 shrink-0 cursor-pointer place-items-center rounded-full outline-none transition-colors hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:bg-sidebar-row-active data-[popup-open]:bg-sidebar-row-hover"
        />
      }
    >
      <UsageMeterGlyph pool={pool} className="size-10" iconClassName="size-4" />
    </PopoverTrigger>
  );
}

/** A ring's allowance, spelled out: headline, the bar the tick marks even pace on, and its reset. */
function UsageMeterWindow({
  window: limitWindow,
  now,
  index,
}: {
  readonly window: LimitPoolWindow;
  readonly now: number;
  readonly index: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const tone = usageMeterTone(limitWindow.remainingPercent);
  const displayed = usageMeterDisplayPercent(limitWindow, showUsed);
  // Accounts are ordered by reset, so the first one resets soonest.
  const resets = limitWindow.members[0]?.window;
  const timeLeft = resets ? paceRemainingPercent(resets, now) : null;
  const resetsAt = resets?.resetsAt
    ? formatUpcomingTimestamp(resets.resetsAt, timestampFormat, now, undefined, m)
    : null;
  const resetsIn = resets ? formatResetsIn(resets, now, m, "in") : null;
  const paceMark: CSSProperties | undefined =
    timeLeft === null
      ? undefined
      : { left: `clamp(0.25rem, ${showUsed ? 100 - timeLeft : timeLeft}%, calc(100% - 0.25rem))` };
  return (
    <div
      className="flex min-w-0 animate-step-in flex-col gap-1.5 motion-reduce:animate-none"
      style={{
        animationDelay: `${ROW_DELAY_MS + index * ROW_STAGGER_MS}ms`,
        animationFillMode: "backwards",
      }}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <span
          aria-hidden
          className={cn("size-1.5 shrink-0 rounded-full", BACKGROUND_BY_TONE[tone])}
        />
        <span className="min-w-0 flex-1 truncate text-muted-foreground">{limitWindow.label}</span>
        <span className="shrink-0 font-semibold text-foreground tabular-nums">
          {showUsed ? gt`${{ used: displayed }}% used` : gt`${{ remaining: displayed }}% left`}
        </span>
      </div>
      <div className="relative h-1.5 rounded-full bg-muted">
        {displayed > 0 ? (
          <div
            className={cn("absolute inset-y-0 left-0 rounded-full", BACKGROUND_BY_TONE[tone])}
            style={{ width: `${displayed}%` }}
          />
        ) : null}
        {paceMark ? (
          <span
            aria-hidden
            className="absolute inset-y-0 w-px -translate-x-1/2 bg-foreground/50"
            style={paceMark}
          />
        ) : null}
      </div>
      {resetsAt || resetsIn ? (
        <div className="truncate text-2xs text-muted-foreground tabular-nums">
          {gt({ context: "when the usage window resets" })`Resets`} {resetsAt}
          {resetsIn ? ` · ${resetsIn}` : ""}
        </div>
      ) : null}
    </div>
  );
}

/** The panel spells out one provider, so it remounts per provider and reads the clock once. */
function UsageMeterPanel({
  pool,
  onOpenUsage,
}: {
  readonly pool: LimitPool;
  readonly onOpenUsage: () => void;
}) {
  const [now] = useState(() => Date.now());
  const gt = useGT();
  const plan = pool.accounts.find((account) => account.plan)?.plan;
  const credits = pool.accounts.reduce(
    (sum, account) => sum + (account.limits.resetCredits?.availableCount ?? 0),
    0,
  );
  return (
    <div className="flex flex-col gap-2.5 text-xs">
      <div className="flex items-center gap-2.5">
        <UsageMeterGlyph pool={pool} className="size-9" iconClassName="size-4" />
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="truncate text-sm font-medium text-foreground">
            {providerLabel(pool.driver)}
          </span>
          {plan ? <span className="truncate text-2xs text-muted-foreground">{plan}</span> : null}
        </div>
      </div>
      <div className="flex flex-col gap-2.5 border-t border-border/60 pt-2.5">
        {usageMeterWindows(pool).map((window, index) => (
          <UsageMeterWindow key={window.id} window={window} now={now} index={index} />
        ))}
      </div>
      <div className="flex items-center gap-2 border-t border-border/60 pt-2.5">
        {credits > 0 ? (
          <span className="flex min-w-0 items-center gap-1 text-2xs text-muted-foreground">
            <TicketIcon className="size-3 shrink-0" aria-hidden />
            <span className="shrink-0 font-semibold text-foreground tabular-nums">{credits}</span>
            <span className="sr-only">
              {gt`${plural(
                { count: credits },
                {
                  one: part`${{ count: credits }} reset credit banked`,
                  other: part`${{ count: credits }} reset credits banked`,
                },
              )}`}
            </span>
          </span>
        ) : null}
        <Button variant="ghost-muted" size="xs" className="ms-auto" onClick={onOpenUsage}>
          {gt`Open usage`}
        </Button>
      </div>
    </div>
  );
}

/**
 * Every meter shares one popup, so hovering another ring moves it instead of opening a second
 * one. The payload is the driver it currently describes; pools may have changed since.
 */
function ActiveUsageMeterPopover({
  handle,
  actions,
  cardRef,
  pools,
  driver,
  onOpenUsage,
}: {
  readonly handle: ReturnType<typeof PopoverCreateHandle<ServerProvider["driver"]>>;
  readonly actions: RefObject<PopoverPrimitive.Root.Actions | null>;
  readonly cardRef: RefObject<HTMLDivElement | null>;
  readonly pools: readonly LimitPool[];
  readonly driver: ServerProvider["driver"];
  readonly onOpenUsage: () => void;
}) {
  const pool = pools.find((candidate) => candidate.driver === driver) ?? null;
  // The provider it describes is gone, so the popup has nothing left to describe: close it
  // before paint and clear Base UI's open-trigger bookkeeping so the driver can reopen later.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the popup before paint when the provider it describes is gone
  useLayoutEffect(() => {
    if (pool) return;
    handle.close();
    actions.current?.unmount();
  }, [pool, handle, actions]);
  if (!pool) return null;
  return (
    <PopoverPopup
      anchor={cardRef}
      side="top"
      align="start"
      sideOffset={6}
      padding="compact"
      width="anchor"
      variant="bounce"
      aria-label={providerLabel(pool.driver)}
    >
      <UsageMeterPanel pool={pool} onOpenUsage={onOpenUsage} />
    </PopoverPopup>
  );
}

export const SidebarUsageMeters = memo(function SidebarUsageMeters() {
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const [handle] = useState(() => PopoverCreateHandle<ServerProvider["driver"]>());
  const actions = useRef<PopoverPrimitive.Root.Actions | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  // A zero clock keeps the rings from repainting as time passes. The panel reads the clock when
  // it opens.
  const pools = collectLimitPools(collectLimitAccounts(presentations), 0);
  if (pools.length === 0) return null;

  const openUsage = () => {
    handle.close();
    if (isMobile) setOpenMobile(false);
    void navigate({ to: "/usage" });
  };

  return (
    // The card holds the rings at rest; hovering one lifts the shared panel above the card, which
    // stays in place as its anchor.
    <Popover handle={handle} actionsRef={actions}>
      {({ payload }) => (
        <>
          <div
            ref={cardRef}
            className="mx-(--sidebar-row-content-inset) flex flex-wrap gap-0.5 rounded-(--control-radius) bg-sidebar-control-surface p-1 group-data-[collapsible=icon]:hidden"
          >
            {pools.map((pool) => (
              <UsageMeter key={pool.driver} pool={pool} handle={handle} onOpenUsage={openUsage} />
            ))}
          </div>
          {payload ? (
            <ActiveUsageMeterPopover
              handle={handle}
              actions={actions}
              cardRef={cardRef}
              pools={pools}
              driver={payload}
              onOpenUsage={openUsage}
            />
          ) : null}
        </>
      )}
    </Popover>
  );
});
