import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Chip } from "../../components/ui/Chip";
import { EmptyState } from "../../components/ui/EmptyState";
import { useSettingsEnvironmentMenu } from "../settings/components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { useSettingsEnvironmentFilter } from "../settings/settings-environment-filter";

const MAX_CONTENT_WIDTH = 720;

/**
 * A bot Settings page for one environment at a time: the Settings filter picks the candidates,
 * chips pick between them when several are selected.
 */
export function BotSettingsScaffold(props: {
  readonly title: string;
  readonly children: (environmentId: EnvironmentId) => ReactNode;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets } = useSettingsEnvironmentFilter();
  const [picked, setPicked] = useState<EnvironmentId | null>(null);
  const current =
    selectedTargets.find((target) => target.environmentId === picked) ?? selectedTargets[0];
  return (
    <SettingsScreen title={props.title} menus={[environmentMenu]}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <View className="w-full gap-6 self-center" style={{ maxWidth: MAX_CONTENT_WIDTH }}>
          {selectedTargets.length > 1 ? (
            <View className="flex-row flex-wrap gap-2">
              {selectedTargets.map((target) => (
                <Chip
                  key={target.environmentId}
                  label={target.label}
                  selected={target.environmentId === current?.environmentId}
                  onPress={() => setPicked(target.environmentId)}
                />
              ))}
            </View>
          ) : null}
          {current === undefined ? (
            <EmptyState
              variant="plain"
              title={gt("No environment selected")}
              detail={gt("Choose an environment to manage its bots.")}
            />
          ) : (
            props.children(current.environmentId)
          )}
        </View>
      </ScrollView>
    </SettingsScreen>
  );
}
