import { msg, useGT, useMessages } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import { connectionCatalogDisplayUrl } from "@t3tools/client-runtime/connection";
import { loadPreferenceForWeight } from "@t3tools/client-runtime/load-balancing";
import { AsyncResult } from "effect/reactivity";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { environmentCatalog } from "../../connection/catalog";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "../settings/components/SettingsSection";
import { SettingsSwitchRow } from "../settings/components/SettingsSwitchRow";

const preferences = [
  { value: 100, label: msg("Prefer") },
  { value: 50, label: msg({ context: "load balancing preference" })`Normal` },
  { value: 25, label: msg("Less often") },
  { value: 0, label: msg("Manual only") },
] as const;

export function LoadBalancingSettings() {
  const gt = useGT();
  const m = useMessages();
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const saved = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const [expanded, setExpanded] = useState<string | null>(null);
  const entries = [...catalog.entries.values()].filter((entry) => entry.enabled);
  if (entries.length < 2) return null;

  const loaded = AsyncResult.isSuccess(saved);
  const enabled = loaded && saved.value.loadBalancingEnabled === true;
  const weights = (loaded ? saved.value.loadBalancingWeights : undefined) ?? {};

  return (
    <View className="mt-5 gap-3">
      <SettingsSection title={gt`Load balancing`}>
        <SettingsSwitchRow
          label={gt`Automatically balance load`}
          value={enabled}
          disabled={!loaded}
          onValueChange={(loadBalancingEnabled) => {
            void savePreferences({ loadBalancingEnabled });
          }}
        />
        {enabled
          ? entries.map((entry) => {
              const environmentId = entry.target.environmentId;
              const selected = loadPreferenceForWeight(weights[environmentId]);
              return (
                <View key={environmentId}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt`${{ environment: entry.target.label }} load preference`}
                    accessibilityState={{ expanded: expanded === environmentId }}
                    className="flex-row items-center gap-3 p-4"
                    onPress={() => setExpanded(expanded === environmentId ? null : environmentId)}
                  >
                    <View className="min-w-0 flex-1 gap-0.5">
                      <Text className="text-base font-t3-bold text-foreground">
                        {entry.target.label}
                      </Text>
                      <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                        {connectionCatalogDisplayUrl(entry) ?? "T3 Connect"}
                      </Text>
                    </View>
                    <Text className="text-sm text-foreground-muted">
                      {m(preferences.find((option) => option.value === selected)!.label)}
                    </Text>
                    <SymbolView
                      name={expanded === environmentId ? "chevron.up" : "chevron.down"}
                      size={12}
                      tintColorClassName="accent-icon-muted"
                    />
                  </Pressable>
                  {expanded === environmentId
                    ? preferences.map((option) => (
                        <ListChoiceRow
                          key={option.value}
                          label={m(option.label)}
                          selected={selected === option.value}
                          onPress={() => {
                            void savePreferences({
                              transform: (current) => ({
                                loadBalancingWeights: {
                                  ...current.loadBalancingWeights,
                                  [environmentId]: option.value,
                                },
                              }),
                            });
                          }}
                        />
                      ))
                    : null}
                </View>
              );
            })
          : null}
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">
        {gt`New threads in shared projects start on the machine with the most free CPU and memory, weighted by each machine's preference.`}
      </Text>
    </View>
  );
}
