import { useMediaQuery } from "../../hooks/useMediaQuery";
import { T, useGT, useMessages } from "gt-react";
import { usageLimitDisplayPercent } from "@t3tools/shared/usageLimits";
import { formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import type { SidebarLimitAccount, WindowReading } from "../../hooks/sidebarUsage";
import { useClientSettings } from "../../hooks/useSettings";
import { RedactedSensitiveText } from "../settings/RedactedSensitiveText";
import { PopoverPopup, PopoverTitle } from "../ui/popover";
import { Button } from "../ui/button";
import { usePaceMark } from "./UsageLimits";
import { UsageLogo } from "./ProviderUsageRing";

function UsageRow({
  label,
  reading,
  color,
  now,
}: {
  label: string;
  reading: WindowReading;
  color: string;
  now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const { remaining, window, resetting, pace } = reading;
  const displayed = remaining === null ? null : usageLimitDisplayPercent(remaining, showUsed);
  const [ref, mark] = usePaceMark(
    pace === null ? null : usageLimitDisplayPercent(pace, showUsed),
  );
  const countdown = resetting
    ? gt`Awaiting update`
    : window
      ? formatResetsIn(window, now, m, "in")
      : null;
  return (
    <div className="grid gap-1.5 tabular-nums">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <span className="mr-auto font-medium">{label}</span>
        <span>
          {displayed === null
            ? gt`Unavailable`
            : showUsed
              ? gt`${{ used: displayed }}% used`
              : gt`${{ remaining: displayed }}% left`}
        </span>
        {countdown && <span className="text-muted-foreground">{countdown}</span>}
      </div>
      {displayed !== null && (
        <div ref={ref} aria-hidden className="relative h-1.5">
          <div className="h-full overflow-hidden rounded-full bg-foreground/10" style={mark?.gap}>
            <div
              className="h-full rounded-full motion-safe:transition-[width] motion-safe:duration-200"
              style={{ width: `${displayed}%`, backgroundColor: color }}
            />
          </div>
          {mark && (
            <span
              className="absolute -inset-y-0.5 w-0.5 -translate-x-1/2 rounded-full bg-foreground"
              style={mark.tick}
            />
          )}
        </div>
      )}
    </div>
  );
}

export function ProviderUsagePopover({
  account,
  provider,
  session,
  weekly,
  sessionLabel,
  weeklyLabel,
  color,
  now,
  stale,
  onNavigate,
}: {
  account: SidebarLimitAccount;
  provider: string;
  session: WindowReading;
  weekly: WindowReading;
  sessionLabel?: string | null | undefined;
  weeklyLabel?: string | null | undefined;
  color: string;
  now: number;
  stale: boolean;
  onNavigate: (() => void) | undefined;
}) {
  const gt = useGT();
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const where = account.environments.map((entry) => entry.label).join(", ") || account.sourceLabel;
  const primaryLabel = sessionLabel === undefined ? gt`5-hour` : sessionLabel;
  const secondaryLabel = weeklyLabel === undefined ? gt`Weekly` : weeklyLabel;
  return (
    <PopoverPopup
      side="right"
      align="end"
      sideOffset={8}
      padding="compact"
      width="md"
      initialFocus={false}
      finalFocus={false}
      style={reducedMotion ? { transition: "none" } : undefined}
    >
      <div className="flex flex-col gap-2.5 py-1 text-xs">
        <PopoverTitle>
          <T>Usage</T>
        </PopoverTitle>
        <div className="flex items-center gap-2">
          <UsageLogo account={account} />
          <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
            <div className="truncate font-medium">
              {provider}
              {account.displayName &&
              account.displayName !== provider &&
              !account.displayName.includes("@")
                ? ` · ${account.displayName}`
                : null}
            </div>
            {where && <div className="truncate text-muted-foreground">{where}</div>}
          </div>
        </div>
        {account.email && (
          <RedactedSensitiveText
            value={account.email}
            ariaLabel={gt`Toggle account email visibility`}
            revealTooltip={gt`Click to reveal email`}
            hideTooltip={gt`Click to hide email`}
            className="w-fit max-w-full truncate"
          />
        )}
        {stale && (
          <span className="text-muted-foreground">
            <T>Last known usage. Data may be out of date.</T>
          </span>
        )}
        {primaryLabel !== null && (
          <UsageRow label={primaryLabel} reading={session} color={color} now={now} />
        )}
        {secondaryLabel !== null && (
          <UsageRow label={secondaryLabel} reading={weekly} color={color} now={now} />
        )}
        {onNavigate && (
          <Button variant="outline" size="sm" onClick={onNavigate}>
            <T>Open usage</T>
          </Button>
        )}
      </div>
    </PopoverPopup>
  );
}
