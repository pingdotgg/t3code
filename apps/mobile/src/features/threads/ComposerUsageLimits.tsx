import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  UsageLimitSourceSnapshots,
  UsageLimitsReport,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerConfig, ServerProvider } from "@t3tools/contracts/server";
import { instanceHubs } from "@t3tools/shared/usageLimits";
import { T, useGT } from "gt-react-native";
import { useCallback, useContext, useEffect } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useNowMinuteMs } from "../../lib/clock";
import { serverEnvironment } from "../../state/server";
import { AccountLimits, ResetCredits } from "../usage/UsageLimitsSection";
import {
  refreshEnvironmentLimits,
  refreshProviderInstanceLimits,
} from "../usage/usageLimitsRefresh";

export function shouldRefreshEnvironmentLimits(input: {
  readonly report: UsageLimitsReport;
  readonly refreshInstanceId: ProviderInstanceId | undefined;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
}): boolean {
  const { report, refreshInstanceId, providers, sources } = input;
  if (refreshInstanceId === undefined) return true;
  if (report.notices.length > 0) return true;
  const hasHubAccount = report.accounts.some(
    (account) => account.instanceId === undefined || account.sourceLabel !== undefined,
  );
  if (hasHubAccount) return true;
  const hasPooledSiblingInstance = report.accounts.some(
    (account) => account.instanceId !== undefined && account.instanceId !== refreshInstanceId,
  );
  if (hasPooledSiblingInstance) return true;
  const selectedProvider = providers.find((provider) => provider.instanceId === refreshInstanceId);
  return selectedProvider !== undefined && instanceHubs(selectedProvider, sources).length > 0;
}

export function ComposerUsageLimits({
  report,
  environmentId,
  instanceId,
  maxHeight,
  onClose,
}: {
  readonly report: UsageLimitsReport;
  readonly environmentId: EnvironmentId;
  readonly instanceId?: ProviderInstanceId;
  readonly maxHeight: number;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const now = useNowMinuteMs();
  const refreshInstanceId =
    instanceId ?? report.accounts.find((account) => account.instanceId !== undefined)?.instanceId;
  const selectNeedsFullLimitsRefresh = useCallback(
    (serverConfig: ServerConfig | null) =>
      shouldRefreshEnvironmentLimits({
        report,
        refreshInstanceId,
        providers: serverConfig?.providers ?? [],
        sources: serverConfig?.usageLimitSources ?? [],
      }),
    [report, refreshInstanceId],
  );
  const needsFullLimitsRefresh = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    selectNeedsFullLimitsRefresh,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- triggers a cooldown-throttled non-blocking server refresh when the composer limits panel opens
  useEffect(() => {
    if (needsFullLimitsRefresh || refreshInstanceId === undefined) {
      void refreshEnvironmentLimits(registry, environmentId, { automatic: true });
      return;
    }
    void refreshProviderInstanceLimits(registry, environmentId, refreshInstanceId, {
      automatic: true,
    });
  }, [environmentId, needsFullLimitsRefresh, refreshInstanceId, registry]);
  const close = (
    <Pressable
      accessibilityLabel={gt`Dismiss usage limits`}
      accessibilityRole="button"
      hitSlop={12}
      onPress={onClose}
      className="-me-1 p-1 active:opacity-60"
    >
      <SymbolView name="xmark" size={14} tintColorClassName="accent-icon-muted" type="monochrome" />
    </Pressable>
  );
  return (
    <View className="overflow-hidden rounded-[20px] border-continuous bg-card">
      <ScrollView bounces={false} showsVerticalScrollIndicator={false} style={{ maxHeight }}>
        {report.accounts.map((account, index) => {
          const resetCreditInput =
            account.resetCreditInput ??
            (account.instanceId ? { instanceId: account.instanceId } : undefined);
          const driverLabel = providerClients.get(account.driver)?.label ?? account.driver;
          return (
            <AccountLimits
              key={account.id}
              dense
              first={index === 0}
              driver={account.driver}
              accentColor={account.accentColor}
              label={driverLabel}
              instanceLabel={
                account.instanceId
                  ? account.displayName?.trim() ||
                    (String(account.instanceId) !== String(account.driver)
                      ? account.instanceId
                      : driverLabel)
                  : account.label
              }
              detail={account.plan}
              limits={account.limits}
              now={now}
              trailing={index === 0 ? close : undefined}
              footer={
                resetCreditInput && account.limits.resetCredits ? (
                  <ResetCredits
                    dense
                    environmentId={environmentId}
                    input={resetCreditInput}
                    credits={account.limits.resetCredits}
                    now={now}
                  />
                ) : undefined
              }
            />
          );
        })}
        {report.accounts.length === 0 ? (
          <View className="flex-row items-center gap-3 px-4 pt-3">
            <Text className="min-w-0 flex-1 text-base text-foreground">
              <T>Usage limits</T>
            </Text>
            {close}
          </View>
        ) : null}
        {report.notices.map((notice) => (
          <Text
            key={notice}
            className={
              report.accounts.length === 0
                ? "px-4 py-3 text-xs text-foreground-muted"
                : "border-t border-border-subtle px-4 py-3 text-xs text-foreground-muted"
            }
          >
            {notice}
          </Text>
        ))}
      </ScrollView>
    </View>
  );
}
