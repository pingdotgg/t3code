import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import { scopedSettingsAreMixed } from "@t3tools/client-runtime/scoped-settings";
import {
  environmentWithoutModel,
  providerFitsModelSetting,
  type SourceControlModelSetting,
} from "@t3tools/client-runtime/source-control-writing";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { buildModelOptions, groupByProvider } from "../../lib/modelOptions";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentServerConfig } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { ThreadSettingsPickerScreen } from "../threads/ThreadSettingsSheet";
import { useScopedSettings } from "./useSettingsWriter";

/** Picks the model of one setting, for every environment or checkout the Settings filter selects. */
export function SettingsModelPickerRouteScreen({
  route,
}: StaticScreenProps<{ readonly setting: SourceControlModelSetting }>) {
  const gt = useGT();
  const navigation = useNavigation();
  const { setting } = route.params;
  const { targets, save } = useScopedSettings();
  const target = targets[0];
  const config = useEnvironmentServerConfig(target?.environment.environmentId ?? null);
  // Holds an option change until the environments report it.
  const [picked, setPicked] = useState<ModelSelection | null>(null);
  if (!target) return <View className="flex-1 bg-sheet" />;
  const saved = scopedSettingsAreMixed(targets, [setting]) ? null : target.settings[setting];
  const selection = picked ?? saved;

  const models = buildModelOptions(
    config && {
      ...config,
      providers: config.providers.filter((provider) => providerFitsModelSetting(setting, provider)),
    },
    selection,
    undefined,
    target.projectId,
  );
  const pick = (next: ModelSelection) => {
    const environment = environmentWithoutModel(
      targets,
      (environmentId) => appAtomRegistry.get(serverEnvironment.providersValueAtom(environmentId)),
      setting,
      next,
    );
    if (environment !== null) {
      Dialog.alert(
        gt`Model not saved`,
        gt`This model is unavailable on ${{ environment }}. Select that environment to choose its model separately.`,
      );
      return;
    }
    setPicked(next);
    void save({ [setting]: next }).then((done) => {
      if (!done) setPicked(null);
    });
  };
  return (
    <ThreadSettingsPickerScreen
      environmentId={target.environment.environmentId}
      projectId={target.projectId}
      cwd={null}
      providerGroups={groupByProvider(models)}
      selectedModel={selection}
      prompt=""
      onPromptChange={() => {}}
      onSelectModel={(option) => pick(option.selection)}
      onUpdateOptionSelections={(options) => {
        if (selection) pick({ ...selection, options });
      }}
      runtimeMode={null}
      onClose={() => navigation.goBack()}
    />
  );
}
