import {
  formatSubscriptionUsagePercent,
  subscriptionUsageTone,
  formatSubscriptionUsageResetTime,
} from "@t3tools/client-runtime/state/subscription-usage";
import type {
  EnvironmentId,
  ServerProvider,
  ServerProviderSubscriptionUsage,
  ServerProviderSubscriptionUsageWindow,
} from "@t3tools/contracts";
import { ExternalLinkIcon, RefreshCwIcon } from "lucide-react";
import { useGT, useLocale } from "gt-react";

import { openExternalLink } from "../../lib/openExternalLink";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useRelativeTimeState } from "../../hooks/useRelativeTimeState";
import { cn } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useProviderSubscriptionUsage } from "./useProviderSubscriptionUsage";

function UsageWindowCard({
  window,
  locale,
  nowMs,
}: {
  readonly window: ServerProviderSubscriptionUsageWindow;
  readonly locale: string;
  readonly nowMs: number;
}) {
  const gt = useGT();
  const percent = formatSubscriptionUsagePercent(window.usedPercent);
  const tone = subscriptionUsageTone(window.usedPercent, window.status);
  const resetText = window.resetsAt
    ? formatSubscriptionUsageResetTime(window.resetsAt, locale, nowMs)
    : null;
  return (
    <div className="space-y-1.5 rounded-lg border border-border/70 bg-muted/20 px-3 py-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
        <span className="font-medium text-foreground">{window.label}</span>
        <span
          className={cn(
            "font-medium tabular-nums",
            tone === "error"
              ? "text-error-foreground"
              : tone === "warning"
                ? "text-warning-foreground"
                : "text-foreground/85",
          )}
        >
          {gt("{percent}% used", { percent })}
        </span>
      </div>
      <div
        role="progressbar"
        aria-label={window.label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        className="h-1.5 overflow-hidden rounded-full bg-muted-foreground/20"
      >
        <div
          className={cn(
            "h-full rounded-full",
            tone === "error" ? "bg-error" : tone === "warning" ? "bg-warning" : "bg-foreground/75",
          )}
          style={{ width: `${percent}%` }}
        />
      </div>
      {resetText ? (
        <p className="text-2xs text-muted-foreground">{gt("Resets {time}", { time: resetText })}</p>
      ) : null}
    </div>
  );
}

function UsageStatusFooter({
  usage,
  externalUrl,
}: {
  readonly usage: ServerProviderSubscriptionUsage;
  readonly externalUrl: string | null;
}) {
  const gt = useGT();
  const relative = useRelativeTimeState(usage.checkedAt);
  const checkedLabel = relative.status === "relative" ? relative.label : null;
  const sourceLabel = checkedLabel
    ? usage.source === "session"
      ? gt("Updated from active session · {time}", { time: checkedLabel })
      : gt("Checked {time}", { time: checkedLabel })
    : null;
  if (!sourceLabel && !externalUrl) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-xs text-muted-foreground">
      <span>{sourceLabel}</span>
      {externalUrl ? (
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={() => openExternalLink(externalUrl)}
        >
          <ExternalLinkIcon />
          {gt("Open usage page")}
        </Button>
      ) : null}
    </div>
  );
}

export function ProviderUsageSection({
  environmentId,
  provider,
}: {
  readonly environmentId: EnvironmentId;
  readonly provider: ServerProvider;
}) {
  const gt = useGT();
  const locale = useLocale();
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00.000Z`);
  const {
    usage,
    canManage,
    pending,
    cooldownSeconds,
    unreadyReason,
    requestError,
    externalUrl,
    canTrigger,
    triggerCheck,
  } = useProviderSubscriptionUsage({ environmentId, provider });

  const actionLabel = pending
    ? gt("Checking...")
    : cooldownSeconds > 0
      ? gt("Check again in {seconds}s", { seconds: cooldownSeconds })
      : usage
        ? gt("Refresh usage")
        : gt("Check usage");

  const unreadyText =
    unreadyReason === "notInstalled"
      ? gt("Install the provider CLI before checking subscription usage.")
      : unreadyReason === "unauthenticated"
        ? gt("Sign in to the provider CLI before checking subscription usage.")
        : unreadyReason === "disabled"
          ? gt("Turn on this provider instance to check subscription usage.")
          : null;

  return (
    <SettingsSection
      title={gt("Subscription usage")}
      titleAction={
        usage?.plan ? (
          <Badge variant="secondary" size="sm">
            {usage.plan}
          </Badge>
        ) : null
      }
    >
      <SettingsRow
        title={gt("Current limits")}
        description={gt("Checked only when you click. Never polled in the background.")}
        control={
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!canTrigger}
            onClick={() => void triggerCheck()}
          >
            {pending ? <Spinner /> : <RefreshCwIcon />}
            {actionLabel}
          </Button>
        }
      >
        <div className="mt-3 space-y-2.5 pb-2">
          {unreadyText ? <p className="text-xs text-muted-foreground">{unreadyText}</p> : null}
          {!canManage ? (
            <p className="text-xs text-muted-foreground">
              {gt("This session can view cached usage but cannot run a new check.")}
            </p>
          ) : null}
          {requestError ? (
            <p role="alert" className="text-xs text-destructive-foreground">
              {requestError}
            </p>
          ) : null}
          {usage?.unavailable ? (
            <p
              className={cn(
                "text-xs [overflow-wrap:anywhere]",
                usage.unavailable.reason === "rateLimited" ||
                  usage.unavailable.reason === "probeFailed"
                  ? "text-warning-foreground"
                  : "text-muted-foreground",
              )}
            >
              {usage.unavailable.message ??
                gt("Subscription usage could not be loaded for this instance.")}
            </p>
          ) : null}
          {usage && usage.windows.length > 0 ? (
            <div className="grid gap-2 sm:grid-cols-2">
              {usage.windows.map((window) => (
                <UsageWindowCard key={window.id} window={window} locale={locale} nowMs={nowMs} />
              ))}
            </div>
          ) : !usage && !unreadyText && canManage && !requestError ? (
            <p className="text-xs text-muted-foreground">
              {gt("Not checked yet. Click Check usage to read current limits from the local CLI.")}
            </p>
          ) : null}
          {usage?.extra ? (
            <p className="text-xs text-muted-foreground">
              {[usage.extra.label, usage.extra.detail].filter(Boolean).join(": ")}
            </p>
          ) : null}
          {usage ? <UsageStatusFooter usage={usage} externalUrl={externalUrl} /> : null}
        </div>
      </SettingsRow>
    </SettingsSection>
  );
}
