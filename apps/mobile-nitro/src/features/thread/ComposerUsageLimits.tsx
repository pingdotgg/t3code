import { useAtomValue } from "@effect/atom-react";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ServerProviderUsageWindow,
  UsageLimitsReport,
} from "@t3tools/contracts/providerUsageLimits";
import {
  collectProviderUsageLimits,
  instanceHubs,
  paceOf,
  paceRemainingPercent,
  remainingPercent,
  usageLimitDisplayPercent,
} from "@t3tools/shared/usageLimits";
import { formatStaleLimitsNotice, limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { msg } from "gt-i18n";
import { type ReactNode, useEffect, useState } from "react";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { useThreadPicks } from "../modelPicker/ModelPicker.tsx";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { useMessages } from "../../i18n/messages.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { OpenLink } from "../../ui/OpenLink.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { useTheme } from "../../ui/theme.ts";
import { paceTickFraction, resetLabels } from "../usage/limitLabels.ts";
import { ResetCredits } from "../usage/UsageAccountScreen.tsx";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import {
  refreshEnvironmentLimits,
  refreshProviderInstanceLimits,
} from "../usage/usageLimitsRefresh.ts";
import { useProviderColors } from "../usage/usageColors.ts";
import { usageProviderKind } from "../usage/usageProviders.ts";

const PACE_LABEL = {
  ahead: msg("ahead of pace"),
  on: msg("on pace"),
  under: msg("under pace"),
} as const;

type Account = UsageLimitsReport["accounts"][number];

/**
 * apps/mobile's ComposerUsageLimits: the composer's `/usage` card with the limits of the accounts
 * the thread's current provider and model draw on, read when it opens.
 */
export function ComposerUsageLimits(props: {
  readonly threadRef: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
  readonly openedAt: number;
  readonly maxHeight: number;
  readonly onClose: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const picks = useThreadPicks(props.threadRef);
  const now = useNowMinuteMs();
  const report =
    picks.selection && picks.config
      ? collectProviderUsageLimits(
          picks.selection.instanceId,
          picks.config.providers,
          picks.config.usageLimitSources ?? [],
          now,
          picks.selection.model,
        )
      : null;
  const instanceId = picks.selection?.instanceId;
  const selectedProvider =
    instanceId === undefined
      ? undefined
      : picks.config?.providers.find((provider) => provider.instanceId === instanceId);
  const refreshAll =
    (report?.accounts.some(
      (account) => account.instanceId === undefined || account.instanceId !== instanceId,
    ) ??
      false) ||
    (report?.notices.length ?? 0) > 0 ||
    (selectedProvider !== undefined &&
      instanceHubs(selectedProvider, picks.config?.usageLimitSources ?? []).length > 0);
  useEffect(() => {
    if (refreshAll || instanceId === undefined) {
      void refreshEnvironmentLimits(appAtomRegistry, props.threadRef.environmentId, {
        automatic: true,
      });
      return;
    }
    void refreshProviderInstanceLimits(appAtomRegistry, props.threadRef.environmentId, instanceId, {
      automatic: true,
    });
  }, [instanceId, props.threadRef.environmentId, refreshAll]);
  const close = (
    <Pressable
      onPress={props.onClose}
      accessibilityTitle={m(msg("Dismiss usage limits"))}
      layout={{ padding: 4 }}
    >
      <Icon name="xmark" size={14} color={theme.muted} />
    </Pressable>
  );
  const accounts = report?.accounts ?? [];
  return (
    <View
      layout={{ marginLeft: 12, marginRight: 12, overflow: "hidden" }}
      style={{ background: theme.groupedCard, cornerRadius: 20, cornerCurve: "continuous" }}
    >
      <ScrollView layout={{ flex: undefined, maxHeight: props.maxHeight }}>
        <ScrollViewContent layout={{ flexDirection: "column" }}>
          {accounts.length === 0 ? (
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                gap: 12,
                paddingLeft: 16,
                paddingRight: 12,
                paddingTop: 12,
              }}
            >
              <Text fontSize={16} color={theme.foreground} layout={{ flex: 1 }}>
                {m(msg("Usage limits"))}
              </Text>
              {close}
            </View>
          ) : null}
          {report === null || (accounts.length === 0 && report.notices.length === 0) ? (
            <Text
              fontSize={13}
              color={theme.secondary}
              numberOfLines={0}
              layout={{ padding: 16, paddingTop: 8 }}
            >
              {m(msg("This provider does not currently report limits."))}
            </Text>
          ) : null}
          {accounts.map((account, index) => (
            <AccountLimits
              key={account.id}
              account={account}
              environmentId={props.threadRef.environmentId}
              now={now}
              trailing={index === 0 ? close : null}
            />
          ))}
          {report?.notices.map((notice) => (
            <Text
              key={notice}
              fontSize={12}
              color={theme.secondary}
              numberOfLines={0}
              layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 12, paddingBottom: 12 }}
            >
              {notice}
            </Text>
          ))}
        </ScrollViewContent>
      </ScrollView>
    </View>
  );
}

function AccountLimits(props: {
  readonly account: Account;
  readonly environmentId: EnvironmentId;
  readonly now: number;
  readonly trailing: ReactNode;
}) {
  const { account, now } = props;
  const theme = useTheme();
  const m = useMessages();
  const colors = useProviderColors();
  const kind = usageProviderKind(account.driver);
  const color =
    normalizeProviderAccentColor(account.accentColor) ?? (kind ? colors[kind] : theme.foreground);
  const driverLabel = providerClients.get(account.driver)?.label ?? account.driver;
  const instanceLabel = account.instanceId
    ? account.displayName?.trim() ||
      (String(account.instanceId) !== String(account.driver) ? account.instanceId : driverLabel)
    : account.label;
  const notice = limitsNotice(account.limits, m);
  const staleNotice = notice === null ? formatStaleLimitsNotice(account.limits, now, m) : null;
  const resetCreditInput =
    account.resetCreditInput ??
    (account.instanceId ? { instanceId: account.instanceId } : undefined);
  return (
    <View layout={{ gap: 12, padding: 16 }}>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <ProviderIcon driver={account.driver} size={16} />
        <Text fontSize={16} fontWeight="medium" color={theme.foreground}>
          {driverLabel}
        </Text>
        {instanceLabel !== driverLabel ? <InstanceLabel value={instanceLabel} /> : null}
        {account.plan ? (
          <Text
            fontSize={14}
            color={theme.secondary}
            numberOfLines={1}
            iosRenderer="label"
            layout={{ flexShrink: 1 }}
          >
            {`· ${account.plan}`}
          </Text>
        ) : null}
        <View layout={{ flex: 1 }} />
        {props.trailing}
      </View>
      {notice ? (
        <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
          {notice}
        </Text>
      ) : (
        <>
          {account.limits.windows.map((window) => (
            <WindowRow key={window.id} window={window} color={color} now={now} />
          ))}
          {staleNotice ? (
            <Text
              fontSize={12}
              color={
                account.limits.lastRefreshFailedAt !== undefined
                  ? theme.warningForeground
                  : theme.secondary
              }
              numberOfLines={0}
            >
              {staleNotice}
            </Text>
          ) : null}
        </>
      )}
      {account.limits.externalUsage ? (
        <OpenLink url={account.limits.externalUsage.url} label={m(msg("Manage usage"))} />
      ) : null}
      {resetCreditInput && account.limits.resetCredits ? (
        <ResetCredits
          environmentId={props.environmentId}
          input={resetCreditInput}
          credits={account.limits.resetCredits}
          now={now}
        />
      ) : null}
    </View>
  );
}

/** An email stays masked until pressed, like apps/mobile's AccountInstanceLabel. */
function InstanceLabel(props: { readonly value: string }) {
  const theme = useTheme();
  const [revealed, setRevealed] = useState(false);
  const label = (
    <Text fontSize={12} color={theme.tertiary} numberOfLines={1} iosRenderer="label">
      {`· ${!props.value.includes("@") || revealed ? props.value : "••••••@••••••"}`}
    </Text>
  );
  if (!props.value.includes("@")) return label;
  return (
    <Pressable onPress={() => setRevealed((current) => !current)} layout={{ flexShrink: 1 }}>
      {label}
    </Pressable>
  );
}

function WindowRow(props: {
  readonly window: ServerProviderUsageWindow;
  readonly color: string;
  readonly now: number;
}) {
  const { window, now } = props;
  const showUsed = useAtomValue(preferencesAtom, (preferences) => preferences.usageLimitsShowUsed);
  const theme = useTheme();
  const m = useMessages();
  const remaining = remainingPercent(window);
  const displayed = usageLimitDisplayPercent(remaining, showUsed);
  const timeLeft = paceRemainingPercent(window, now);
  const tick = paceTickFraction(
    timeLeft === null ? null : usageLimitDisplayPercent(timeLeft, showUsed),
  );
  const pace = paceOf(window, now);
  const resetsIn = resetLabels(window, now, m)?.full;
  // apps/mobile's fixed bg-red-500 / bg-amber-500, the same in light and dark.
  const fill = remaining <= 10 ? "#fb2c36" : remaining <= 30 ? "#fe9a00" : props.color;
  return (
    <View layout={{ gap: 4 }}>
      <View layout={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
        <Text fontSize={14} color={theme.foreground} layout={{ flexShrink: 1 }}>
          {window.label}
        </Text>
        <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
          {showUsed ? m(msg`${{ used: displayed }}% used`) : m(msg`${{ remaining }}% left`)}
        </Text>
      </View>
      <View layout={{ height: 12, justifyContent: "center" }}>
        <View
          layout={{ height: 6, flexDirection: "row", overflow: "hidden" }}
          style={{ background: theme.subtle, cornerRadius: 3 }}
        >
          <View layout={{ flex: displayed }} style={{ background: fill, cornerRadius: 3 }} />
          <View layout={{ flex: 100 - displayed }} />
        </View>
        {tick === null ? null : (
          <View
            layout={{
              position: "absolute",
              top: 1,
              bottom: 1,
              left: 0,
              right: 0,
              flexDirection: "row",
            }}
            isUserInteractionEnabled={false}
          >
            <View layout={{ flex: tick }} />
            <View layout={{ width: 2 }} style={{ background: theme.foreground, cornerRadius: 1 }} />
            <View layout={{ flex: 1 - tick }} />
          </View>
        )}
      </View>
      {pace || resetsIn ? (
        <View layout={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
          <Text fontSize={12} color={theme.tertiary}>
            {pace ? m(PACE_LABEL[pace]) : ""}
          </Text>
          <Text fontSize={12} color={theme.tertiary}>
            {resetsIn ?? ""}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
