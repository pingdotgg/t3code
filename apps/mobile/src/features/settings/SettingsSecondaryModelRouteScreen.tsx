import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { useState } from "react";
import { View } from "react-native";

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
  const navigation = useNavigation();
  const writeSettings = useSettingsWriter();
  const { availableTargets } = useSettingsEnvironmentFilter();
  const target = availableTargets.find((entry) => entry.environmentId === environmentId);
  const serverConfig = useEnvironmentServerConfig(environmentId);
  // A second option change must build on the first, which the server has not sent back yet.
  const [pending, setPending] = useState<ModelSelection | null>(null);

  if (!target || !serverConfig) return <View className="flex-1 bg-sheet" />;

  const selection = pending ?? serverConfig.settings.secondaryModelSelection;
  const save = (next: ModelSelection) => {
    setPending(next);
    void writeSettings(resolveMobileSettingsTargets([target], null), [
      { environmentId, patch: { secondaryModelSelection: next } },
    ]).finally(() => setPending((current) => (current === next ? null : current)));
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
