import type { EnvironmentId } from "@t3tools/contracts";
import { useState } from "react";
import { T, useGT } from "gt-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { CliProxyConnectionSection } from "./CliProxyConnectionSection";
import { SettingsScreen } from "./components/SettingsScreen";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";

export function SettingsCliProxyRouteScreen() {
  const gt = useGT();
  const { availableTargets, selectedTargets } = useSettingsEnvironmentFilter();
  const [choice, setChoice] = useState<EnvironmentId | undefined>(
    selectedTargets[0]?.environmentId,
  );
  const target =
    choice === undefined
      ? selectedTargets[0]
      : availableTargets.find((entry) => entry.environmentId === choice);
  const labelFor = (entry: (typeof availableTargets)[number]) =>
    availableTargets.some(
      (other) => other.environmentId !== entry.environmentId && other.label === entry.label,
    )
      ? `${entry.label} · ${entry.displayUrl || entry.environmentId}`
      : entry.label;
  const insets = useSafeAreaInsets();
  return (
    <SettingsScreen
      title={gt("CLI proxy")}
      menus={
        availableTargets.length > 1 || (!target && availableTargets.length > 0)
          ? [
              {
                title: gt("Environment"),
                icon: "server.rack",
                items: availableTargets.map((entry) => ({
                  id: entry.environmentId,
                  title: labelFor(entry),
                  selected: target?.environmentId === entry.environmentId,
                  onPress: () => setChoice(entry.environmentId),
                })),
              },
            ]
          : undefined
      }
    >
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {!target ? (
          <Text className="text-foreground-muted">
            <T>Select a connected environment.</T>
          </Text>
        ) : (
          <CliProxyConnectionSection
            key={target.environmentId}
            environment={target}
            title={labelFor(target)}
          />
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}
