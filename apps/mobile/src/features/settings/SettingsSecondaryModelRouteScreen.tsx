import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { buildModelOptions, groupByProvider } from "../../lib/modelOptions";
import { useEnvironmentServerConfig } from "../../state/entities";
import { ThreadSettingsPickerScreen } from "../threads/ThreadSettingsSheet";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import { resolveMobileSettingsTargets } from "./settings-scoped-server";
import { useSettingsWriter } from "./useSettingsWriter";

const NO_PROMPT = () => {};

/** Picks one machine's secondary model and its options. */
export function SettingsSecondaryModelRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: EnvironmentId }>) {
  const { environmentId } = route.params;
  const gt = useGT();
  const navigation = useNavigation();
  const writeSettings = useSettingsWriter();
  const { availableTargets } = useSettingsEnvironmentFilter();
  const target = availableTargets.find((entry) => entry.environmentId === environmentId);
  const serverConfig = useEnvironmentServerConfig(environmentId);
  // Kept while the sheet is open: a second change must build on the first, which can reach
  // `serverConfig` some time after its write settles.
  const [pending, setPending] = useState<ModelSelection | null>(null);

  if (!target || !serverConfig) {
    return (
      <View className="flex-1 items-center justify-center bg-sheet px-7">
        <Text className="text-base text-foreground">{gt`Device unavailable`}</Text>
      </View>
    );
  }

  const selection = pending ?? serverConfig.settings.secondaryModelSelection;
  const save = (next: ModelSelection) => {
    setPending(next);
    void writeSettings(resolveMobileSettingsTargets([target], null), [
      { environmentId, patch: { secondaryModelSelection: next } },
    ]).then((saved) => {
      if (!saved) setPending((current) => (current === next ? null : current));
    });
  };

  return (
    <ThreadSettingsPickerScreen
      environmentId={environmentId}
      projectId={null}
      cwd={null}
      providerGroups={groupByProvider(buildModelOptions(serverConfig, selection, undefined, null))}
      selectedModel={selection}
      prompt=""
      onPromptChange={NO_PROMPT}
      onSelectModel={(option) => save(option.selection)}
      onUpdateOptionSelections={(options) => {
        if (selection) save({ ...selection, options });
      }}
      onClose={() => navigation.goBack()}
    />
  );
}
