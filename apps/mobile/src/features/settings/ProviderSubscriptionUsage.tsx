import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { secondTick } from "@t3tools/client-runtime/clock";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  formatSubscriptionUsagePercent,
  formatSubscriptionUsageResetTime,
  resolveExternalUsageUrl,
  subscribeSubscriptionUsageCooldown,
  subscriptionUsageCooldownRemainingSeconds,
  subscriptionUsageTone,
} from "@t3tools/client-runtime/state/subscription-usage";
import type { ServerProvider, ServerProviderSubscriptionUsageWindow } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useGT, useLocale, useMessages } from "gt-react-native";
import { useRef, useState, useSyncExternalStore } from "react";
import { View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { useNowMinuteMs } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { SettingsTarget } from "./settings-environment-filter";

const getZero = () => 0;

function useCooldownSeconds(cooldownUntil: string | undefined): number {
  return useSyncExternalStore(
    (listener) => subscribeSubscriptionUsageCooldown(cooldownUntil, secondTick, listener),
    () =>
      cooldownUntil === undefined
        ? 0
        : subscriptionUsageCooldownRemainingSeconds({ cooldownUntil }, secondTick.getSnapshot()),
    getZero,
  );
}

function MobileUsageWindowRow({
  window,
  locale,
  nowMinuteMs,
}: {
  readonly window: ServerProviderSubscriptionUsageWindow;
  readonly locale: string;
  readonly nowMinuteMs: number;
}) {
  const gt = useGT();
  const percent = formatSubscriptionUsagePercent(window.usedPercent);
  const tone = subscriptionUsageTone(window.usedPercent, window.status);
  const resetText = window.resetsAt
    ? formatSubscriptionUsageResetTime(window.resetsAt, locale, nowMinuteMs)
    : null;
  return (
    <View className="gap-1">
      <View className="flex-row items-baseline justify-between gap-2">
        <Text textRole="footnote" className="font-t3-medium text-foreground">
          {window.label}
        </Text>
        <Text
          textRole="footnote"
          className={cn(
            "tabular-nums",
            tone === "error"
              ? "text-danger-foreground"
              : tone === "warning"
                ? "text-warning-foreground"
                : "text-foreground-muted",
          )}
        >
          {gt("{percent}% used", { percent })}
        </Text>
      </View>
      <View
        accessible
        accessibilityRole="progressbar"
        accessibilityLabel={window.label}
        accessibilityValue={{ min: 0, max: 100, now: percent }}
        className="h-1.5 overflow-hidden rounded-full bg-border"
      >
        <View
          className={cn(
            "h-full rounded-full",
            tone === "error"
              ? "bg-danger-foreground"
              : tone === "warning"
                ? "bg-warning-foreground"
                : "bg-foreground",
          )}
          style={{ width: `${percent}%` }}
        />
      </View>
      {resetText ? (
        <Text textRole="footnote" className="text-foreground-muted">
          {gt("Resets {time}", { time: resetText })}
        </Text>
      ) : null}
    </View>
  );
}

export function ProviderSubscriptionUsage({
  environmentId,
  provider,
}: {
  readonly environmentId: SettingsTarget["environmentId"];
  readonly provider: ServerProvider;
}) {
  const gt = useGT();
  const locale = useLocale();
  const messages = useMessages();
  const nowMinuteMs = useNowMinuteMs();
  const canManage = useAtomValue(
    serverEnvironment.queryProviderUsage.permissionAtom(environmentId),
  );
  const queryProviderUsage = useAtomCommand(serverEnvironment.queryProviderUsage, {
    reportFailure: false,
    reportDefect: false,
  });
  const targetKey = `${environmentId}:${provider.instanceId}`;
  const pendingRef = useRef<string | null>(null);
  const [pendingTarget, setPendingTarget] = useState<string | null>(null);
  const [errorState, setErrorState] = useState<{
    readonly targetKey: string;
    readonly message: string;
  } | null>(null);

  const usage = provider.subscriptionUsage;
  const pending = pendingTarget === targetKey;
  const requestError = errorState?.targetKey === targetKey ? errorState.message : null;
  const cooldownSeconds = useCooldownSeconds(usage?.cooldownUntil);
  const ready =
    provider.enabled && provider.installed && provider.auth.status !== "unauthenticated";
  const canTrigger = canManage && ready && !pending && cooldownSeconds === 0;
  const externalUrl = resolveExternalUsageUrl(usage);

  async function onCheckPress() {
    const requestTarget = targetKey;
    if (pendingRef.current === requestTarget || !canTrigger) return;
    pendingRef.current = requestTarget;
    setPendingTarget(requestTarget);
    setErrorState((previous) => (previous?.targetKey === requestTarget ? null : previous));
    const result = await queryProviderUsage({
      environmentId,
      input: { instanceId: provider.instanceId },
    });
    if (pendingRef.current === requestTarget) {
      pendingRef.current = null;
    }
    setPendingTarget((previous) => (previous === requestTarget ? null : previous));
    if (result._tag === "Success") return;
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      const message =
        failure instanceof Error
          ? (errorDisplayMessage(failure, messages) ?? failure.message)
          : gt("Could not check subscription usage.");
      setErrorState((previous) =>
        previous && previous.targetKey !== requestTarget
          ? previous
          : { targetKey: requestTarget, message },
      );
    }
  }

  const actionLabel = pending
    ? gt("Checking...")
    : cooldownSeconds > 0
      ? gt("Check again in {seconds}s", { seconds: cooldownSeconds })
      : usage
        ? gt("Refresh usage")
        : gt("Check usage");

  return (
    <View className="gap-2.5 px-4 pb-3">
      <View className="flex-row flex-wrap items-center justify-between gap-2">
        <View className="min-w-0 shrink gap-0.5">
          <Text textRole="footnote" className="font-t3-medium text-foreground">
            {usage?.plan
              ? gt("Subscription usage · {plan}", { plan: usage.plan })
              : gt("Subscription usage")}
          </Text>
          {!ready ? (
            <Text textRole="footnote" className="text-foreground-muted">
              {gt("Install and sign in to check limits.")}
            </Text>
          ) : !canManage ? (
            <Text textRole="footnote" className="text-foreground-muted">
              {gt("This session can view cached usage only.")}
            </Text>
          ) : !usage ? (
            <Text textRole="footnote" className="text-foreground-muted">
              {gt("Checked only on demand.")}
            </Text>
          ) : null}
        </View>
        {pending ? (
          <View className="h-11 items-center justify-center px-3">
            <AppActivityIndicator colorClassName="accent-icon" />
          </View>
        ) : (
          <ControlPill
            variant="pill"
            label={actionLabel}
            accessibilityLabel={actionLabel}
            disabled={!canTrigger}
            onPress={() => void onCheckPress()}
          />
        )}
      </View>
      {usage && usage.windows.length > 0 ? (
        <View className="gap-2">
          {usage.windows.map((window) => (
            <MobileUsageWindowRow
              key={window.id}
              window={window}
              locale={locale}
              nowMinuteMs={nowMinuteMs}
            />
          ))}
        </View>
      ) : null}
      {usage?.extra ? (
        <Text textRole="footnote" className="text-foreground-muted">
          {[usage.extra.label, usage.extra.detail].filter(Boolean).join(": ")}
        </Text>
      ) : null}
      {usage?.unavailable ? (
        <Text
          textRole="footnote"
          className={
            usage.unavailable.reason === "rateLimited" || usage.unavailable.reason === "probeFailed"
              ? "text-warning-foreground"
              : "text-foreground-muted"
          }
        >
          {usage.unavailable.message ??
            gt("Subscription usage could not be loaded for this instance.")}
        </Text>
      ) : null}
      {requestError ? (
        <Text accessibilityRole="alert" textRole="footnote" className="text-danger-foreground">
          {requestError}
        </Text>
      ) : null}
      {usage ? (
        <View className="flex-row flex-wrap items-center justify-between gap-2">
          <Text textRole="footnote" className="text-foreground-muted">
            {usage.source === "session"
              ? gt("Updated from session · {time}", {
                  time: formatCompactRelativeTime(usage.checkedAt, messages, nowMinuteMs),
                })
              : gt("Checked · {time}", {
                  time: formatCompactRelativeTime(usage.checkedAt, messages, nowMinuteMs),
                })}
          </Text>
          {externalUrl ? (
            <ControlPill
              variant="pill"
              label={gt("Open usage page")}
              accessibilityLabel={gt("Open usage page")}
              onPress={() => void tryOpenExternalUrl(externalUrl, "external-link")}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

export function StandardCodexAccount({
  environment,
  provider,
}: {
  readonly environment: SettingsTarget;
  readonly provider: ServerProvider;
}) {
  const gt = useGT();
  const name = provider.displayName ?? "Codex";
  const status = !provider.enabled
    ? gt("Turned off")
    : !provider.installed
      ? gt("Not installed")
      : provider.auth.status === "authenticated"
        ? gt("Signed in")
        : provider.auth.status === "unauthenticated"
          ? gt("Not signed in")
          : null;
  return (
    <View className="border-t border-border-subtle">
      <View className="min-h-16 justify-center gap-0.5 px-4 py-3">
        <Text textRole="body" className="text-foreground" numberOfLines={1}>
          {name}
        </Text>
        {status ? (
          <Text textRole="footnote" className="text-foreground-muted" numberOfLines={1}>
            {status}
          </Text>
        ) : null}
      </View>
      <ProviderSubscriptionUsage
        key={`${environment.environmentId}:${provider.instanceId}`}
        environmentId={environment.environmentId}
        provider={provider}
      />
    </View>
  );
}
