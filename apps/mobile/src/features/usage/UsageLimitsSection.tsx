import { usageLimitsShowUsedAtom } from "../../state/preferences";
import { environmentIdsKey, resetCreditFailureText } from "@t3tools/client-runtime/state/usage";
import * as Dialog from "../../components/ui/Dialog";
import { RegistryContext, useAtomMount, useAtomValue } from "@effect/atom-react";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type ProviderConsumeResetCreditOutcome,
  type ProviderConsumeResetCreditInput,
  type ServerProvider,
  type ServerProviderResetCredits,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import {
  type ResetCreditChoice,
  paceOf,
  paceRemainingPercent,
  remainingPercent,
  usageLimitDisplayPercent,
  resetCountdown,
} from "@t3tools/shared/usageLimits";
import { formatDuration, limitsNotice, resetCreditChoices } from "@t3tools/shared/usageLimitsCopy";
import { msg, T, useGT, useMessages, Var } from "gt-react-native";
import { type ReactNode, use, useContext, useRef, useState } from "react";
import { Atom } from "effect/reactivity";
import { Pressable, View } from "react-native";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";

import { AppText as Text } from "../../components/ui/AppText";
import { ProviderIcon } from "../../components/ProviderIcon";
import { type MessageResolver } from "../../i18n/messages";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useNowMinuteMs } from "../../lib/clock";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { useAtomValueWhileVisible } from "../home/home-route-visibility";
import {
  limitsAutoRefreshSetAtom,
  limitsRefreshFailuresAtom,
  refreshEnvironmentLimits,
} from "./usageLimitsRefresh";
import { usageProviderKind, useProviderColors } from "./usageProviders";

const PACE_LABEL = {
  ahead: msg("ahead of pace"),
  on: msg("on pace"),
  under: msg("under pace"),
} as const;

type Driver = ServerProvider["driver"];

function useBarColor(driver: Driver): string | null {
  const colors = useProviderColors();
  const kind = usageProviderKind(driver);
  return kind ? colors[kind] : null;
}

function DensePaceBadge({
  remaining,
  pace,
}: {
  readonly remaining: number;
  readonly pace: ReturnType<typeof paceOf>;
}) {
  const gt = useGT();
  if (remaining === 0) {
    return (
      <View className="rounded bg-danger px-1.5 py-0.5">
        <Text className="text-3xs font-t3-medium text-danger-foreground">
          {gt({ context: "usage limit window pace badge when 0% remains" })`Exhausted`}
        </Text>
      </View>
    );
  }
  if (remaining <= 10) {
    return (
      <View className="rounded bg-danger px-1.5 py-0.5">
        <Text className="text-3xs font-t3-medium text-danger-foreground">
          {gt({ context: "usage limit window pace badge when <= 10% remains" })`Low`}
        </Text>
      </View>
    );
  }
  if (pace === "ahead") {
    return (
      <View className="rounded bg-warning px-1.5 py-0.5">
        <Text className="text-3xs font-t3-medium text-warning-foreground">
          {gt({ context: "usage limit window pace badge when spending ahead of pace" })`Fast`}
        </Text>
      </View>
    );
  }
  if (pace === "under") {
    return (
      <Text className="text-3xs font-t3-medium text-adaptive-emerald-600-400">
        {gt({ context: "usage limit window pace badge when spending under pace" })`Plentiful`}
      </Text>
    );
  }
  return null;
}

function WindowRow(props: {
  readonly window: ServerProviderUsageWindow;
  readonly color: string | null;
  readonly now: number;
  readonly dense?: boolean;
}) {
  const { window, now, dense = false } = props;
  const showUsed = useAtomValue(usageLimitsShowUsedAtom) === true;
  const remaining = remainingPercent(window);
  const displayed = usageLimitDisplayPercent(remaining, showUsed);
  const timeLeft = paceRemainingPercent(window, now);
  const tick = timeLeft === null ? null : usageLimitDisplayPercent(timeLeft, showUsed);
  const pace = paceOf(window, now);
  const m = useMessages();
  const labels = resetLabels(window, now, m);
  const resetsIn = labels?.full;
  const resetsCompact = labels?.compact;
  const [barWidth, setBarWidth] = useState(0);
  const tickX =
    tick === null || barWidth < 6
      ? null
      : Math.min(Math.max((barWidth * tick) / 100, 3), barWidth - 3);
  const warningThreshold = dense ? 25 : 30;
  const bar = (
    <View
      className="h-1.5 flex-row overflow-hidden rounded-full bg-subtle"
      style={barWidth > 0 ? { width: barWidth } : undefined}
    >
      <View
        className={
          remaining <= 10
            ? "h-full rounded-full bg-red-500"
            : remaining <= warningThreshold
              ? "h-full rounded-full bg-amber-500"
              : "h-full rounded-full bg-foreground"
        }
        style={[
          { flex: displayed },
          remaining > warningThreshold && props.color ? { backgroundColor: props.color } : null,
        ]}
      />
      <View style={{ flex: 100 - displayed }} />
    </View>
  );
  const track = (
    <View
      className={dense ? "h-3 flex-1 justify-center" : "h-3 justify-center"}
      onLayout={(event) => setBarWidth(event.nativeEvent.layout.width)}
    >
      {tickX === null ? (
        bar
      ) : (
        <View className="h-1.5">
          {/* Clip the same full-width bar so neither fill proportions nor corner radii change. */}
          {(
            [
              [0, tickX - 3],
              [tickX + 3, barWidth],
            ] as const
          ).map(([start, end]) => (
            <View
              key={start}
              className="absolute top-0 bottom-0 overflow-hidden"
              style={{ left: start, width: end - start }}
            >
              <View style={{ marginLeft: -start }}>{bar}</View>
            </View>
          ))}
        </View>
      )}
      {tickX !== null ? (
        <View
          className="absolute top-px bottom-px w-0.5 rounded-full bg-foreground"
          style={{ left: tickX - 1 }}
        />
      ) : null}
    </View>
  );
  if (dense) {
    return (
      <View className="gap-1">
        <View className="flex-row items-center justify-between gap-2">
          <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
            <Text className="shrink text-xs font-t3-medium text-foreground" numberOfLines={1}>
              {window.label}
            </Text>
            <DensePaceBadge remaining={remaining} pace={pace} />
          </View>
          <Text
            className={
              remaining <= 10
                ? "text-xs font-t3-medium tabular-nums text-danger-foreground"
                : remaining <= 25
                  ? "text-xs font-t3-medium tabular-nums text-warning-foreground"
                  : "text-xs font-t3-medium tabular-nums text-foreground"
            }
          >
            <T>
              <Var>{remaining}</Var>% left
            </T>
          </Text>
        </View>
        <View className="flex-row items-center gap-2.5">
          {track}
          {resetsCompact ? (
            <Text className="text-2xs tabular-nums text-foreground-tertiary">{resetsCompact}</Text>
          ) : null}
        </View>
      </View>
    );
  }
  return (
    <View className="gap-1">
      <View className="flex-row items-baseline justify-between gap-3">
        <Text className="text-sm text-foreground">{window.label}</Text>
        <Text className="text-sm font-t3-medium tabular-nums text-foreground">
          {showUsed ? (
            <T>
              <Var>{displayed}</Var>% used
            </T>
          ) : (
            <T>
              <Var>{remaining}</Var>% left
            </T>
          )}
        </Text>
      </View>
      {track}
      {pace || resetsIn ? (
        <View className="flex-row justify-between gap-3">
          <Text className="text-xs text-foreground-tertiary">
            {pace ? m(PACE_LABEL[pace]) : ""}
          </Text>
          <Text className="text-xs tabular-nums text-foreground-tertiary">{resetsIn ?? ""}</Text>
        </View>
      ) : null}
    </View>
  );
}

function AccountInstanceLabel({ value }: { readonly value: string }) {
  const [revealed, setRevealed] = useState(false);
  const gt = useGT();
  if (!value.includes("@")) {
    return (
      <Text className="shrink text-xs text-foreground-tertiary" numberOfLines={1}>
        · {value}
      </Text>
    );
  }
  return (
    <Pressable
      className="shrink active:opacity-60"
      accessibilityRole="button"
      accessibilityLabel={revealed ? gt`Hide account label` : gt`Reveal account label`}
      onPress={() => setRevealed((current) => !current)}
    >
      <Text className="text-xs text-foreground-tertiary" numberOfLines={1}>
        · {revealed ? value : "••••••@••••••"}
      </Text>
    </Pressable>
  );
}

export function AccountLimits(props: {
  readonly driver: Driver;
  readonly accentColor?: string | undefined;
  readonly label: string;
  readonly instanceLabel: string;
  readonly detail: string | undefined;
  readonly limits: ServerProvider["usageLimits"];
  readonly now: number;
  readonly first: boolean;
  readonly dense?: boolean;
  readonly trailing?: ReactNode;
  readonly footer?: ReactNode;
}) {
  const { limits, now, dense = false } = props;
  const providerColor = useBarColor(props.driver);
  const color = normalizeProviderAccentColor(props.accentColor) ?? providerColor;
  const m = useMessages();
  if (!limits) return null;
  const notice = limitsNotice(limits, m);
  const externalUsage = limits.externalUsage;
  const padding = dense ? "px-3.5 py-2.5" : "p-4";
  const sectionGap = dense ? "gap-2.5" : "gap-3";
  return (
    <View
      className={
        props.first
          ? `${sectionGap} ${padding}`
          : `${sectionGap} border-t border-border-subtle ${padding}`
      }
    >
      <View className="flex-row items-center gap-2">
        <ProviderIcon provider={props.driver} size={16} />
        <View className="min-w-0 flex-1 flex-row items-baseline gap-2">
          <Text className="text-base font-t3-medium text-foreground">{props.label}</Text>
          {props.instanceLabel !== props.label ? (
            <AccountInstanceLabel key={props.instanceLabel} value={props.instanceLabel} />
          ) : null}
          {props.detail ? (
            <Text className="shrink text-sm text-foreground-muted" numberOfLines={1}>
              · {props.detail}
            </Text>
          ) : null}
        </View>
        {props.trailing}
      </View>
      {notice ? (
        <Text className="text-sm text-foreground-muted">{notice}</Text>
      ) : (
        <View className={dense ? "gap-2.5" : "gap-3"}>
          {limits.windows.map((window) => (
            <WindowRow key={window.id} window={window} color={color} now={now} dense={dense} />
          ))}
        </View>
      )}
      {externalUsage ? (
        <Pressable
          accessibilityRole="link"
          className="min-h-11 justify-center"
          onPress={() => void tryOpenExternalUrl(externalUsage.url)}
        >
          <Text className="text-sm font-t3-medium text-primary">
            <T>Manage usage</T>
          </Text>
        </Pressable>
      ) : null}
      {props.footer}
    </View>
  );
}

const OUTCOME_TEXT: Record<ProviderConsumeResetCreditOutcome, string> = {
  reset: msg("Reset applied. Your windows have cleared."),
  nothingToReset: msg("Nothing to reset right now."),
  noCredit: msg("No reset credit left."),
  alreadyRedeemed: msg("That credit was already redeemed."),
};

export function ResetCredits(props: {
  readonly environmentId: EnvironmentId;
  readonly input: ProviderConsumeResetCreditInput;
  readonly credits: ServerProviderResetCredits;
  readonly now: number;
  readonly dense?: boolean;
}) {
  const { environmentId, input, credits, now, dense = false } = props;
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const consume = useAtomCommand(serverEnvironment.consumeResetCredit, {
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const gt = useGT();
  const m = useMessages();
  if (dense && credits.availableCount === 0 && status === null) return null;

  const redeem = async (choice: ResetCreditChoice) => {
    if (!readEnvironmentScope(environmentId, AuthProvidersManageScope)) return;
    setBusy(true);
    setStatus(null);
    const result = await consume({ environmentId, input: choice.input });
    setBusy(false);
    if (result._tag === "Success") {
      setStatus(result.value.warning ?? m(OUTCOME_TEXT[result.value.outcome]));
      return;
    }
    setStatus(resetCreditFailureText(result, m));
  };

  const confirm = (choice: ResetCreditChoice) => {
    if (!readEnvironmentScope(environmentId, AuthProvidersManageScope)) return;
    Dialog.alert(m(msg("Use a reset credit?")), choice.confirmDescription, [
      { text: m(msg("Cancel")), style: "cancel" },
      { text: m(msg("Use credit")), onPress: () => void redeem(choice) },
    ]);
  };

  return (
    <View className="gap-1">
      {resetCreditChoices(credits, input, now, false, m).map((choice) => (
        <View key={choice.key} className="flex-row flex-wrap items-center gap-x-3 gap-y-1">
          <Text className="text-xs tabular-nums text-foreground-tertiary">{choice.summary}</Text>
          {choice.availableCount > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ disabled: busy || !canManageProviders }}
              disabled={busy || !canManageProviders}
              onPress={() => confirm(choice)}
              className={
                dense
                  ? "rounded-full bg-subtle-strong px-2.5 py-1 disabled:opacity-[0.45]"
                  : "min-h-[44px] justify-center rounded-full bg-subtle-strong px-3 py-1.5 disabled:opacity-[0.45]"
              }
            >
              <Text
                className={
                  dense
                    ? "text-xs font-t3-medium text-foreground"
                    : "text-sm font-t3-medium text-foreground"
                }
              >
                {busy ? gt({ context: "reset credit is being used" })`Using…` : choice.actionLabel}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ))}
      {!canManageProviders ? (
        <Text className="text-xs text-foreground-tertiary">
          <T>This connection cannot manage provider accounts.</T>
        </Text>
      ) : null}
      {status ? <Text className="text-sm text-foreground">{status}</Text> : null}
    </View>
  );
}

const IDLE_ATOM = Atom.make(undefined);

export function useRefreshLimits(
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null = null,
  active = false,
) {
  const registry = useContext(RegistryContext);
  // A retained Usage tab stays mounted while another tab is shown; it holds still until shown.
  const tabActive = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  const presentations = useAtomValueWhileVisible(
    environmentPresentations.presentationsAtom,
    tabActive,
  );
  const now = useNowMinuteMs(tabActive);
  const [refreshing, setRefreshing] = useState(false);
  const refreshingRef = useRef(false);
  const selected = [...presentations].filter(
    ([environmentId]) =>
      selectedEnvironmentIds === null || selectedEnvironmentIds.has(environmentId),
  );
  const connectedIds = selected
    .filter(([, presentation]) => presentation.connection.phase === "connected")
    .map(([environmentId]) => environmentId);
  const connectedKey = environmentIdsKey(connectedIds);
  useAtomMount(
    active && tabActive && connectedKey !== "" ? limitsAutoRefreshSetAtom(connectedKey) : IDLE_ATOM,
  );
  const failedIds = new Set(
    useAtomValue(limitsRefreshFailuresAtom(environmentIdsKey(selected.map(([id]) => id)))),
  );
  const failedLabels = selected
    .filter(([environmentId]) => failedIds.has(environmentId))
    .map(([, presentation]) => presentation.entry.target.label);

  const refresh = () =>
    Promise.all(
      connectedIds.map((environmentId) => refreshEnvironmentLimits(registry, environmentId)),
    );
  // Android RefreshControl needs a true-to-false cycle to stop, even with nothing to probe.
  const refreshManually = async () => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setRefreshing(true);
    await refresh().finally(() => {
      refreshingRef.current = false;
      setRefreshing(false);
    });
  };
  return {
    now,
    refreshing,
    failedLabels,
    refresh: refreshManually,
  };
}

export function resetLabels(
  window: ServerProviderUsageWindow,
  now: number,
  resolve: MessageResolver,
): { readonly full: string; readonly compact: string } | null {
  const countdown = resetCountdown(window, now);
  if (countdown === null) return null;
  if (countdown.kind === "now") {
    const full = resolve(msg({ context: "usage limit" })`resets now`);
    return { full, compact: full };
  }
  if (countdown.kind === "momentarily") {
    const momentarily = resolve(msg("Resets momentarily"));
    return { full: momentarily, compact: momentarily };
  }
  const duration = formatDuration(countdown.ms, resolve);
  return { full: resolve(msg`resets in ${{ duration }}`), compact: duration };
}

export function refillLabel(
  window: ServerProviderUsageWindow,
  now: number,
  percent: number,
  resolve: MessageResolver,
): string | null {
  const countdown = resetCountdown(window, now);
  if (countdown === null) return null;
  if (countdown.kind === "now") {
    return resolve(msg({ context: "usage limit refill" })`↻ +${{ percent }}% now`);
  }
  if (countdown.kind === "momentarily") {
    return resolve(msg`↻ +${{ percent }}% Resets momentarily`);
  }
  return resolve(
    msg({
      context: "usage limit refill",
    })`↻ +${{ percent }}% in ${{ duration: formatDuration(countdown.ms, resolve) }}`,
  );
}
