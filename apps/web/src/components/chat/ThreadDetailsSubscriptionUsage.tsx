import {
  formatSubscriptionUsagePercent,
  formatSubscriptionUsageResetTime,
  subscriptionUsageTone,
} from "@t3tools/client-runtime/state/subscription-usage";
import type { EnvironmentId, ServerProvider } from "@t3tools/contracts";
import { ExternalLinkIcon, RefreshCwIcon } from "lucide-react";
import { useGT, useLocale } from "gt-react";

import { openExternalLink } from "../../lib/openExternalLink";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useRelativeTimeState } from "../../hooks/useRelativeTimeState";
import { cn } from "../../lib/utils";
import { useProviderSubscriptionUsage } from "../settings/useProviderSubscriptionUsage";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { UsageRow } from "./ThreadDetailsUsage";

export function ThreadDetailsSubscriptionUsage({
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
    requestError,
    externalUrl,
    canTrigger,
    triggerCheck,
  } = useProviderSubscriptionUsage({ environmentId, provider });
  const relativeChecked = useRelativeTimeState(usage?.checkedAt ?? null);
  const checkedLabel = relativeChecked.status === "relative" ? relativeChecked.label : null;

  const buttonLabel = pending
    ? gt("Checking", { $context: "status on button, checking subscription usage" })
    : cooldownSeconds > 0
      ? gt("{seconds}s", {
          seconds: cooldownSeconds,
          $context: "compact cooldown seconds remaining",
        })
      : usage
        ? gt("Refresh", { $context: "button, refresh subscription usage" })
        : gt("Check", { $context: "button, check subscription usage" });

  return (
    <ThreadDetailsSection
      headingId="thread-details-subscription-usage-heading"
      title={gt("Subscription usage")}
      actions={
        <div className="flex items-center gap-1">
          {usage?.plan ? (
            <Badge variant="secondary" size="sm">
              {usage.plan}
            </Badge>
          ) : null}
          {canManage ? (
            <Button
              type="button"
              size="micro"
              variant="ghost-muted"
              disabled={!canTrigger}
              onClick={() => void triggerCheck()}
              aria-label={usage ? gt("Refresh subscription usage") : gt("Check subscription usage")}
            >
              {pending ? <Spinner size="sm" /> : <RefreshCwIcon />}
              {buttonLabel}
            </Button>
          ) : null}
        </div>
      }
    >
      <div className="flex flex-col gap-1 text-xs">
        {usage && usage.windows.length > 0 ? (
          <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
            {usage.windows.map((window) => {
              const percent = formatSubscriptionUsagePercent(window.usedPercent);
              const tone = subscriptionUsageTone(window.usedPercent, window.status);
              const resetText = window.resetsAt
                ? formatSubscriptionUsageResetTime(window.resetsAt, locale, nowMs)
                : null;
              return (
                <UsageRow
                  key={window.id}
                  label={window.label}
                  fill={percent}
                  tone={tone}
                  muted
                  value={`${percent}%`}
                  ariaValue={gt("{used}% used", { used: percent })}
                  tooltip={
                    <>
                      <span className="text-foreground">
                        {gt("{label}: {used}% used", { label: window.label, used: percent })}
                      </span>
                      {resetText ? (
                        <span className="text-muted-foreground">
                          {gt("Resets {time}", { time: resetText })}
                        </span>
                      ) : null}
                      {checkedLabel ? (
                        <span className="text-muted-foreground">
                          {usage.source === "session"
                            ? gt("Updated from active session · {time}", { time: checkedLabel })
                            : gt("Checked {time}", { time: checkedLabel })}
                        </span>
                      ) : null}
                    </>
                  }
                />
              );
            })}
          </div>
        ) : null}
        {!usage && !requestError ? (
          <p className="px-2.5 text-2xs text-muted-foreground">
            {canManage ? gt("Click Check to read limits") : gt("Not checked yet")}
          </p>
        ) : null}
        {usage?.extra ? (
          <p className="px-2.5 text-2xs text-muted-foreground">
            {[usage.extra.label, usage.extra.detail].filter(Boolean).join(": ")}
          </p>
        ) : null}
        {usage?.unavailable ? (
          <p
            className={cn(
              "px-2.5 text-2xs [overflow-wrap:anywhere]",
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
        {requestError ? (
          <p role="alert" className="px-2.5 text-2xs text-destructive-foreground">
            {requestError}
          </p>
        ) : null}
        {(usage?.unavailable || requestError) && externalUrl ? (
          <div className="px-2.5">
            <Button
              type="button"
              size="micro"
              variant="outline"
              onClick={() => openExternalLink(externalUrl)}
            >
              <ExternalLinkIcon />
              {gt("Open usage page")}
            </Button>
          </div>
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}
