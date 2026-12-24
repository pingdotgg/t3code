import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import { scopedSettingsAreMixed } from "@t3tools/client-runtime/scoped-settings";
import {
  environmentWithoutModel,
  providerFitsModelSetting,
  type SourceControlModelSetting,
} from "@t3tools/client-runtime/source-control-writing";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as Equal from "effect/Equal";
import { useGT } from "gt-react-native";
import { useState } from "react";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { buildModelOptions, groupByProvider } from "../../lib/modelOptions";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentServerConfig } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { ThreadSettingsPickerScreen } from "../threads/ThreadSettingsSheet";
import { SettingsScreen } from "./components/SettingsScreen";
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
  // Holds an option change until the environments report it, or anything else newer.
  const [picked, setPicked] = useState<{
    readonly selection: ModelSelection;
    readonly over: ModelSelection | null;
    readonly busy: boolean;
  } | null>(null);
  if (!target) {
    return (
      <SettingsScreen title={gt`Choose a model`}>
        <Text className="p-5 text-base text-foreground-muted">
          {gt`The environment is not connected.`}
        </Text>
      </SettingsScreen>
    );
  }
  const saved = scopedSettingsAreMixed(targets, [setting]) ? null : target.settings[setting];
  if (picked !== null && !picked.busy && !Equal.equals(picked.over, saved)) setPicked(null);
  const selection = picked?.selection ?? saved;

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
    setPicked({ selection: next, over: saved, busy: true });
    void save({ [setting]: next }).then((done) =>
      setPicked((now) => (now?.selection !== next ? now : done ? { ...now, busy: false } : null)),
    );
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
