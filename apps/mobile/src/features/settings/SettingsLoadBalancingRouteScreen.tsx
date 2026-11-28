import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useAtomValue } from "@effect/atom-react";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg, useGT, useMessages } from "gt-react-native";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { cn } from "../../lib/cn";
import { loadBalancingWeight } from "../../lib/loadBalancingWeights";
import { useServerConfigs } from "../../state/entities";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { useWorkspaceEnvironments } from "../../state/workspace";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

// The same steps as the web setting.
const PREFERENCES = [
  { value: 100, label: msg("Prefer", { $context: "load balancing preference for a machine" }) },
  { value: 50, label: msg("Normal", { $context: "load balancing preference for a machine" }) },
  { value: 25, label: msg("Less", { $context: "load balancing preference for a machine" }) },
  { value: 0, label: msg("Never", { $context: "load balancing preference for a machine" }) },
] as const;

type LoadPreference = (typeof PREFERENCES)[number]["value"];

function loadPreferenceForWeight(weight: number): LoadPreference {
  if (weight === 50) return 50;
  if (weight === 0) return 0;
  return weight < 50 ? 25 : 100;
}

export function SettingsLoadBalancingRouteScreen() {
  const gt = useGT();
  const messages = useMessages();
  const insets = useSafeAreaInsets();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const environments = useWorkspaceEnvironments();
  const serverConfigs = useServerConfigs();
  const preferences = AsyncResult.isSuccess(preferencesResult) ? preferencesResult.value : null;
  const enabled = preferences?.loadBalancingEnabled !== false;
  const weights = preferences?.loadBalancingWeights ?? {};

  return (
    <SettingsScreen title={gt("Load balancing")}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection
          footer={gt(
            "New tasks in projects on several machines start on the one with the most free CPU and memory, weighted by each machine's preference. Choosing a machine for a task turns this off for that task.",
          )}
        >
          <SettingsSwitchRow
            icon="arrow.left.arrow.right"
            label={gt("Pick the machine automatically")}
            disabled={preferences === null}
            value={enabled}
            onValueChange={(loadBalancingEnabled) => void savePreferences({ loadBalancingEnabled })}
          />
        </SettingsSection>
        {environments.length > 0 ? (
          <SettingsSection title={gt("Machines")}>
            {environments.map((environment, index) => (
              <View
                key={environment.environmentId}
                className={cn("gap-3 px-4 py-3.5", index > 0 && "border-t border-border-subtle")}
              >
                <View className="min-w-0 flex-row items-center gap-2">
                  <EnvironmentMachineSymbol
                    kind={resolveEnvironmentMachineKind(
                      serverConfigs.get(environment.environmentId) ?? null,
                    )}
                    size={14}
                    tintColorClassName="accent-foreground-muted"
                  />
                  <Text
                    className="min-w-0 flex-shrink text-base font-t3-medium text-foreground"
                    numberOfLines={1}
                  >
                    {environment.environmentLabel}
                  </Text>
                </View>
                <SegmentedControl
                  size="compact"
                  variant="card"
                  options={PREFERENCES.map((preference) => ({
                    value: preference.value,
                    label: messages(preference.label),
                    accessibilityLabel: `${environment.environmentLabel}: ${messages(preference.label)}`,
                  }))}
                  selected={loadPreferenceForWeight(
                    loadBalancingWeight(weights, environment.environmentId),
                  )}
                  onSelect={(value) =>
                    void savePreferences({
                      transform: (current) => ({
                        loadBalancingWeights: {
                          ...current.loadBalancingWeights,
                          [environment.environmentId]: value,
                        },
                      }),
                    })
                  }
                />
              </View>
            ))}
          </SettingsSection>
        ) : null}
      </ScrollView>
    </SettingsScreen>
  );
}
