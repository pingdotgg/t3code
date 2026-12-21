import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { refreshUsageLimits } from "@t3tools/client-runtime/state/usage";
import type { EnvironmentId, ProviderInstanceId, ServerProvider } from "@t3tools/contracts";
import { usageLimitDisplayPercent, usageWindowLabel } from "@t3tools/shared/usageLimits";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react";
import { useContext, useEffect, useEffectEvent, useState } from "react";
import { useClientSettings } from "../../hooks/useSettings";
import { useUiLanguage, useUiTranslation } from "../../hooks/useUiTranslation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { cn } from "../../lib/utils";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ComposerControl } from "./ComposerControl";
import { composerFloatingLayerProps } from "./composerEventScope";
import {
  collectProviderWeeklyUsage,
  forgetComposerUsage,
  providerUsageSummary,
  recallComposerUsage,
  rememberComposerUsage,
  resolveComposerContextUsage,
} from "./ProviderWeeklyUsage.logic";
import { THREAD_DETAILS_PANEL_LABEL_CLASS } from "./threadDetailsPanelStyles";

const configIsLiveAtom = Atom.family((environmentId: EnvironmentId | null) => {
  if (environmentId === null) {
    return Atom.make(false).pipe(Atom.withLabel("web:composer-usage:config-live:null"));
  }
  const projectionAtom = serverEnvironment.configProjection({ environmentId, input: {} });
  return Atom.make(
    (get) => AsyncResult.getOrElse(get(projectionAtom), () => null)?.source === "live",
  ).pipe(Atom.withLabel(`web:composer-usage:config-live:${environmentId}`));
});

/** Unknown usage has only an empty track. */
function UsageRing({
  remaining,
  size = "default",
}: {
  remaining: number | null;
  size?: "xs" | "default";
}) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      className={cn("shrink-0 -rotate-90", size === "xs" ? "size-3" : "size-4")}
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
  quotaLabel,
  unavailableLabel,
}: {
  displayName: string;
  remaining: number | null;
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
              "flex min-h-7 min-w-0 cursor-pointer items-center gap-1 rounded-full px-2.5 text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-11",
              tone === "error"
                ? "bg-error-surface hover:bg-error/15"
                : tone === "warning"
                  ? "bg-warning-surface hover:bg-warning/15"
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
          <UsageRing remaining={remaining} />
        </span>
        {quotaLabel ? (
          <span className="max-w-16 shrink-0 truncate text-muted-foreground sm:max-w-24">
            {quotaLabel}
          </span>
        ) : null}
        <span
          className={cn(
            "shrink-0 font-semibold tabular-nums",
            tone === "error"
              ? "text-error-foreground"
              : tone === "warning"
                ? "text-warning-foreground"
                : "text-foreground",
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

export function ComposerContextUsage({
  environmentId,
  provider,
  active = false,
  onToggle,
}: {
  environmentId: EnvironmentId | null;
  provider: ProviderInstanceEntry | null;
  active?: boolean;
  onToggle?: (() => void) | undefined;
}) {
  const t = useUiTranslation();
  const gt = useGT();
  const language = useUiLanguage();
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const registry = useContext(RegistryContext);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const sources = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.usageLimitSources,
  );
  const configIsLive = useAtomValue(configIsLiveAtom(environmentId));
  const providerInstanceId = provider?.instanceId ?? null;
  const usageTargetKey =
    environmentId !== null && providerInstanceId !== null
      ? `${environmentId}\u0000${providerInstanceId}`
      : null;
  const [settledRefreshKey, setSettledRefreshKey] = useState<string | null>(null);
  const refreshLimitsInBackground = useEffectEvent(async () => {
    if (environmentId === null) return;
    const config = registry.get(serverEnvironment.configValueAtom(environmentId));
    if (config?.environment.capabilities.usageLimitSources !== true) return;
    await refreshUsageLimits(
      environmentId,
      () => refreshProviders({ environmentId, input: { limitsOnly: true } }),
      true,
    );
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes quota snapshots on a cooldown when the active environment or provider changes now that usage lives outside the model picker
  useEffect(() => {
    if (usageTargetKey === null) return;
    let cancelled = false;
    void refreshLimitsInBackground().finally(() => {
      if (!cancelled) setSettledRefreshKey(usageTargetKey);
    });
    return () => {
      cancelled = true;
    };
  }, [usageTargetKey]);

  const liveItem = provider
    ? (collectProviderWeeklyUsage([provider], sources).find(
        (candidate) => candidate.remaining !== null,
      ) ?? null)
    : null;
  const remembered = recallComposerUsage(environmentId, providerInstanceId);
  const refreshPending = usageTargetKey !== null && settledRefreshKey !== usageTargetKey;
  const resolved = resolveComposerContextUsage({
    live:
      liveItem !== null && liveItem.remaining !== null
        ? { remaining: liveItem.remaining, quotaWindow: liveItem.quotaWindow }
        : null,
    remembered,
    configIsLive,
    refreshPending,
  });
  const liveRemaining = liveItem?.remaining ?? null;
  const liveQuotaWindow = liveItem?.quotaWindow;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- persists the latest known quota snapshot per provider so cold renders show usage immediately without layout jump
  useEffect(() => {
    if (environmentId === null || providerInstanceId === null) return;
    if (liveRemaining !== null) {
      rememberComposerUsage(environmentId, providerInstanceId, {
        remaining: liveRemaining,
        quotaWindow: liveQuotaWindow,
      });
      return;
    }
    if (configIsLive && !refreshPending) {
      forgetComposerUsage(environmentId, providerInstanceId);
    }
  }, [
    configIsLive,
    environmentId,
    liveQuotaWindow,
    liveRemaining,
    providerInstanceId,
    refreshPending,
  ]);

  if (!provider || !resolved) return null;

  const displayed = usageLimitDisplayPercent(resolved.remaining, showUsed);
  const quotaLabel = resolved.quotaWindow
    ? usageWindowLabel(resolved.quotaWindow, language)
    : undefined;
  const label = showUsed
    ? quotaLabel
      ? gt`${{ provider: provider.displayName }}: ${{ quota: quotaLabel }}, ${{ percent: displayed }}% used`
      : gt`${{ provider: provider.displayName }}: ${{ percent: displayed }}% weekly used`
    : quotaLabel
      ? t("{provider}: {quota}, {percent}% remaining", {
          provider: provider.displayName,
          quota: quotaLabel,
          percent: resolved.remaining,
        })
      : t("{provider}: {percent}% weekly remaining", {
          provider: provider.displayName,
          percent: resolved.remaining,
        });
  const tone = resolved.remaining <= 10 ? "error" : resolved.remaining <= 20 ? "warning" : null;
  const ringToneClass =
    tone === "error"
      ? "text-error-foreground"
      : tone === "warning"
        ? "text-warning-foreground"
        : "text-primary";

  const content = (
    <>
      <span className={cn("inline-flex shrink-0 items-center", ringToneClass)}>
        <UsageRing remaining={displayed} size="xs" />
      </span>
      <span
        className={cn(
          THREAD_DETAILS_PANEL_LABEL_CLASS,
          "shrink-0 tabular-nums",
          tone === "error"
            ? "font-semibold text-error-foreground"
            : tone === "warning"
              ? "font-semibold text-warning-foreground"
              : "font-medium",
        )}
      >
        {displayed}%
      </span>
    </>
  );

  if (!onToggle) {
    return (
      <SharedTooltipTrigger
        label={label}
        render={
          <span
            role="img"
            aria-label={label}
            data-composer-context-control
            className="inline-flex h-7 shrink-0 items-center gap-1 border border-transparent px-1.75 text-sm text-foreground/70 sm:h-6 sm:text-xs dark:text-muted-foreground"
          />
        }
      >
        {content}
      </SharedTooltipTrigger>
    );
  }

  return (
    <SharedTooltipTrigger
      label={label}
      render={
        <ComposerControl
          size="xs"
          aria-label={label}
          aria-pressed={active}
          data-composer-context-control
          className="min-w-0 shrink-0"
          onClick={() => {
            if (!active) void refreshLimitsInBackground();
            onToggle();
          }}
        />
      }
    >
      {content}
    </SharedTooltipTrigger>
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
