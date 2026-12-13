import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProviderInstanceId, ServerProvider } from "@t3tools/contracts";
import { usageWindowLabel } from "@t3tools/shared/usageLimits";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { useMessages } from "gt-react";
import { useUiLanguage, useUiTranslation } from "../../hooks/useUiTranslation";
import { serverEnvironment } from "../../state/server";
import { cn } from "../../lib/utils";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { composerFloatingLayerProps } from "./composerEventScope";
import { collectProviderWeeklyUsage, providerUsageSummary } from "./ProviderWeeklyUsage.logic";

/** Unknown usage has only an empty track. */
function UsageRing({
  remaining,
  compact = false,
}: {
  remaining: number | null;
  compact?: boolean;
}) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      className={cn("shrink-0 -rotate-90", compact ? "size-3.5" : "size-4")}
    >
      <circle
        cx="8"
        cy="8"
        r="5.75"
        fill="none"
        strokeWidth="2.5"
        className="stroke-foreground/15"
      />
      {remaining === null ? null : (
        <circle
          cx="8"
          cy="8"
          r="5.75"
          fill="none"
          strokeWidth="2.5"
          pathLength={100}
          strokeDasharray="100"
          strokeDashoffset={100 - remaining}
          strokeLinecap="round"
          stroke="currentColor"
        />
      )}
    </svg>
  );
}

function ProviderWeeklyUsageBadge({
  displayName,
  remaining,
  showProviderName = false,
  compact = false,
  quotaLabel,
  unavailableLabel,
}: {
  displayName: string;
  remaining: number | null;
  showProviderName?: boolean;
  compact?: boolean;
  quotaLabel?: string;
  unavailableLabel?: string;
}) {
  const t = useUiTranslation();
  const label =
    remaining === null
      ? (unavailableLabel ?? t("{provider}: weekly usage unavailable", { provider: displayName }))
      : quotaLabel
        ? t("{provider}: {quota}, {percent}% remaining", {
            provider: displayName,
            quota: quotaLabel,
            percent: remaining,
          })
        : t("{provider}: {percent}% weekly remaining", {
            provider: displayName,
            percent: remaining,
          });
  const tone =
    remaining !== null && remaining <= 10
      ? "error"
      : remaining !== null && remaining <= 20
        ? "warning"
        : null;
  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label={label}
            className={cn(
              "flex min-w-0 cursor-pointer items-center text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-11",
              compact ? "min-h-6.5 gap-1.5 rounded-md px-2" : "min-h-7 gap-1 rounded-full px-2.5",
              tone === "error"
                ? "bg-error-surface hover:bg-error/15"
                : tone === "warning"
                  ? "bg-warning-surface hover:bg-warning/15"
                  : compact
                    ? "bg-foreground/[0.05] hover:bg-foreground/[0.09]"
                    : "bg-foreground/[0.11] hover:bg-foreground/15",
            )}
          />
        }
      >
        <span
          className={
            tone === "error"
              ? "text-error-foreground"
              : tone === "warning"
                ? "text-warning-foreground"
                : "text-primary"
          }
        >
          <UsageRing remaining={remaining} compact={compact} />
        </span>
        {showProviderName ? (
          <span
            className={cn(
              "min-w-0 truncate text-muted-foreground",
              quotaLabel && "hidden sm:block",
            )}
          >
            {displayName}
          </span>
        ) : null}
        {quotaLabel ? (
          <span className="max-w-16 shrink-0 truncate text-muted-foreground sm:max-w-24">
            {quotaLabel}
          </span>
        ) : null}
        <span
          className={cn(
            "shrink-0 tabular-nums",
            tone === "error"
              ? "font-semibold text-error-foreground"
              : tone === "warning"
                ? "font-semibold text-warning-foreground"
                : compact
                  ? "font-medium text-foreground/85"
                  : "font-semibold text-foreground",
          )}
        >
          {remaining === null ? t("Unknown") : `${remaining}%`}
        </span>
      </PopoverTrigger>
      <PopoverPopup side="bottom" align="end" tooltipStyle {...composerFloatingLayerProps}>
        {label}
      </PopoverPopup>
    </Popover>
  );
}

export function ProviderWeeklyUsage({
  providers,
  environmentId,
}: {
  providers: ReadonlyArray<ProviderInstanceEntry>;
  environmentId: EnvironmentId | null;
}) {
  const t = useUiTranslation();
  const language = useUiLanguage();
  const sources = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.usageLimitSources,
  );
  // An empty ring saying "Unknown" is noise in the picker; only real quota is worth a badge.
  const items = collectProviderWeeklyUsage(providers, sources).filter(
    (item) => item.remaining !== null,
  );
  if (items.length === 0) return null;

  return (
    <div role="group" aria-label={t("Usage limits")} className="flex min-w-0 items-center">
      {items.map((item) => (
        <ProviderWeeklyUsageBadge
          key={item.instanceId}
          displayName={item.displayName}
          remaining={item.remaining}
          {...(item.quotaWindow
            ? { quotaLabel: usageWindowLabel(item.quotaWindow, language) }
            : {})}
          compact
          showProviderName
        />
      ))}
    </div>
  );
}

export function ProviderUsageBadge({
  environmentId,
  instanceId,
  displayName,
  limits,
  hideWhenUnavailable = false,
}: {
  environmentId: EnvironmentId | null;
  instanceId: ProviderInstanceId;
  displayName: string;
  limits: ServerProvider["usageLimits"];
  hideWhenUnavailable?: boolean;
}) {
  const language = useUiLanguage();
  const m = useMessages();
  const sources = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.usageLimitSources,
  );
  const summary = providerUsageSummary(instanceId, limits, sources ?? []);
  const accessNotice = limits?.needsUsageAccess
    ? (limitsNotice(limits, m) ?? undefined)
    : undefined;
  if (hideWhenUnavailable && summary.remaining === null && accessNotice === undefined) {
    return null;
  }
  return (
    <ProviderWeeklyUsageBadge
      displayName={displayName}
      remaining={summary.remaining}
      {...(summary.quotaWindow
        ? { quotaLabel: usageWindowLabel(summary.quotaWindow, language) }
        : {})}
      {...(accessNotice ? { unavailableLabel: `${displayName}: ${accessNotice}` } : {})}
    />
  );
}
