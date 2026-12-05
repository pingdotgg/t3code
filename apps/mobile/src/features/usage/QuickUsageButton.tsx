import { useAtomValue } from "@effect/atom-react";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import {
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  displayLimitWindows,
  remainingPercent,
} from "@t3tools/shared/usageLimits";
import { collectLimitNotices, formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { useState } from "react";
import { Platform, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { Sheet } from "../../components/ui/Sheet";
import { OverlayPortal } from "../../components/ui/OverlayPortal";
import { environmentPresentations } from "../../state/presentation";
import { AccountLimits, useRefreshLimits } from "./UsageLimitsSection";

function QuickUsageSheetContent({ onClose }: { readonly onClose: () => void }) {
  const gt = useGT();
  const m = useMessages();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const accounts = collectLimitAccounts(presentations);
  const quotaSources = collectHttpQuotaSources(presentations);
  const notices = collectLimitNotices(presentations, m);
  const limits = useRefreshLimits(null, true);
  return (
    <Sheet title={gt`Usage limits`} onClose={onClose}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="p-4 pb-8"
        refreshControl={
          <RefreshControl refreshing={limits.refreshing} onRefresh={limits.refresh} />
        }
      >
        <View className="items-end pb-2">
          <Button
            label={gt`Refresh limits`}
            icon="arrow.clockwise"
            tone="text"
            size="compact"
            loading={limits.refreshing}
            onPress={() => void limits.refresh()}
          />
        </View>
        {notices.length > 0 || limits.failedLabels.length > 0 ? (
          <View
            accessible
            accessibilityRole="alert"
            accessibilityLiveRegion="polite"
            className="rounded-xl border border-warning-border bg-warning px-3.5 py-3"
          >
            {notices.map((notice) => (
              <Text key={notice} className="text-sm font-t3-medium text-warning-foreground">
                {notice}
              </Text>
            ))}
            {limits.failedLabels.length > 0 ? (
              <Text className="text-sm font-t3-medium text-warning-foreground">
                {accounts.length > 0 || quotaSources.length > 0 ? (
                  <T>
                    <Var>{limits.failedLabels.join(", ")}</Var> could not refresh limits. Showing
                    the last known values.
                  </T>
                ) : (
                  <T>
                    <Var>{limits.failedLabels.join(", ")}</Var> could not refresh limits.
                  </T>
                )}
              </Text>
            ) : null}
          </View>
        ) : null}
        {accounts.length === 0 && quotaSources.length === 0 && notices.length === 0 ? (
          <Text className="text-sm text-foreground-muted">
            {gt`No provider on the selected environments reports subscription limits.`}
          </Text>
        ) : null}
        {accounts.map((account, index) => (
          <AccountLimits
            key={account.key}
            driver={account.driver}
            accentColor={account.accentColor}
            label={providerClients.get(account.driver)?.label ?? account.driver}
            instanceLabel={account.displayName ?? account.email ?? account.driver}
            detail={account.plan}
            limits={{
              ...account.limits,
              windows: collectLimitPools([account], limits.now).flatMap((pool) =>
                displayLimitWindows(pool).flatMap((window) =>
                  window.members.map((member) => member.window),
                ),
              ),
            }}
            now={limits.now}
            first={index === 0}
            dense
          />
        ))}
        {quotaSources.map((source) => (
          <View key={source.key} className="gap-3 p-4">
            <Text className="text-base font-t3-medium text-foreground">{source.label}</Text>
            {source.quotaAccounts?.map((account) => (
              <View key={account.id} className="gap-1">
                <Text className="text-sm font-t3-medium text-foreground">{account.label}</Text>
                {account.windows.map((window) => (
                  <View key={window.id} className="gap-1">
                    <View className="flex-row justify-between gap-3">
                      <Text className="shrink text-sm text-foreground-muted">{window.label}</Text>
                      <Text className="text-sm text-foreground">
                        {gt`${{ remaining: remainingPercent(window) }}% left`}
                      </Text>
                    </View>
                    <Text className="text-xs text-foreground-muted">
                      {formatResetsIn(window, limits.now, m)}
                    </Text>
                  </View>
                ))}
              </View>
            ))}
          </View>
        ))}
      </ScreenScrollView>
    </Sheet>
  );
}

export function QuickUsageSheet({ onClose }: { readonly onClose: () => void }) {
  const sheet = <QuickUsageSheetContent onClose={onClose} />;
  return Platform.OS === "android" ? <OverlayPortal>{sheet}</OverlayPortal> : sheet;
}

export function QuickUsageTrigger({ onPress }: { readonly onPress: () => void }) {
  const gt = useGT();
  return (
    <View className="px-3 pb-1">
      <Button
        label={gt`Usage limits`}
        icon="chart.bar.xaxis"
        tone="text"
        size="compact"
        onPress={onPress}
      />
    </View>
  );
}

export function QuickUsageButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <QuickUsageTrigger onPress={() => setOpen(true)} />
      {open ? <QuickUsageSheet onClose={() => setOpen(false)} /> : null}
    </>
  );
}
