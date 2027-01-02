import { useAtomValue } from "@effect/atom-react";
import {
  pendingModelWritesAtom,
  withPendingModelWrites,
} from "@t3tools/client-runtime/settings-save-queue";
import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import { scopedSettingsAreMixed } from "@t3tools/client-runtime/scoped-settings";
import { textGenerationConfig } from "@t3tools/client-runtime/settings-models";
import {
  modelKeptNote,
  providerFitsModelSetting,
  type SourceControlModelSetting,
  targetsWithoutModel,
} from "@t3tools/client-runtime/source-control-writing";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import { useGT, useMessages } from "gt-react-native";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { buildModelOptions, groupByProvider } from "../../lib/modelOptions";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentServerConfig } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { ThreadSettingsPickerScreen } from "../threads/ThreadSettingsSheet";
import { SettingsScreen } from "./components/SettingsScreen";
import { useScopedSettingsTargets } from "./useScopedSettingsTargets";

/** Picks the model of one setting, for every environment or checkout the Settings filter selects. */
export function SettingsModelPickerRouteScreen({
  route,
}: StaticScreenProps<{ readonly setting: SourceControlModelSetting }>) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { setting } = route.params;
  const { availability, write } = useScopedSettingsTargets();
  const { targets } = availability([setting]);
  const displayed = withPendingModelWrites(targets, useAtomValue(pendingModelWritesAtom));
  const target = displayed[0];
  const config = useEnvironmentServerConfig(target?.environment.environmentId ?? null);
  if (!target) {
    return (
      <SettingsScreen title={gt`Choose a model`}>
        <Text className="p-5 text-base text-foreground-muted">
          {gt`The environment is not connected.`}
        </Text>
      </SettingsScreen>
    );
  }
  const selection = scopedSettingsAreMixed(displayed, [setting]) ? null : target.settings[setting];

  const offersProvider = (provider: ServerProvider) => providerFitsModelSetting(setting, provider);
  const textConfig = config && textGenerationConfig(config);
  const models = buildModelOptions(
    textConfig && { ...textConfig, providers: textConfig.providers.filter(offersProvider) },
    selection,
    undefined,
    target.projectId,
  );
  const pick = (next: ModelSelection) => {
    const lacking = targetsWithoutModel(
      targets,
      (environmentId) => appAtomRegistry.get(serverEnvironment.providersValueAtom(environmentId)),
      setting,
      next,
    );
    const note = modelKeptNote(targets, lacking, m);
    if (note !== null) Dialog.alert(note);
    const able = targets.filter((candidate) => !lacking.includes(candidate));
    if (able.length === 0) return;
    void write({ [setting]: next }, able);
  };
  return (
    <ThreadSettingsPickerScreen
      environmentId={target.environment.environmentId}
      projectId={target.projectId}
      cwd={null}
      providerGroups={groupByProvider(models)}
      offersProvider={offersProvider}
      textGeneration
      selectedModel={selection}
      prompt=""
      onPromptChange={() => {}}
      onSelectModel={(option) => pick(option.selection)}
      onUpdateOptionSelections={(options) => {
        if (selection) pick({ ...selection, options });
      }}
      onClose={() => navigation.goBack()}
    />
  );
}
