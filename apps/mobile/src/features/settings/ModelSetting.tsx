import { useAtomValue } from "@effect/atom-react";
import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import {
  describeModelSetting,
  type ModelSettingKey,
  offersPickedModel,
  skipTargetsWithoutModel,
  textGenerationConfig,
  UNSET_MODEL_LABELS,
  unsetModelSetting,
} from "@t3tools/client-runtime/settings-models";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { useGT, useMessages } from "gt-react-native";

import type { AppSymbolName } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { ListRow } from "../../components/ui/ListRow";
import { buildModelOptions, groupByProvider } from "../../lib/modelOptions";
import { environmentServerConfigsAtom } from "../../state/server";
import { ThreadSettingsPickerScreen } from "../threads/ThreadSettingsSheet";
import { type ScopedSettings, useScopedSettingsTargets } from "./useScopedSettingsTargets";

function useModelSettingTargets(targets: ScopedSettings["targets"]) {
  const configs = useAtomValue(environmentServerConfigsAtom);
  return targets.map(({ environment, projectId, settings }) => ({
    environmentId: environment.environmentId,
    label: environment.label,
    projectId,
    settings,
    providers: configs.get(environment.environmentId)?.providers ?? null,
  }));
}

/** The current model for the selected targets, opening the picker. */
export function ModelSettingRow(props: {
  readonly icon: AppSymbolName;
  readonly setting: ModelSettingKey;
  readonly label: string;
  readonly page: ScopedSettings;
}) {
  const m = useMessages();
  const navigation = useNavigation();
  const { targets, disabled, note: skipped } = props.page.availability([props.setting]);
  const { value, note } = describeModelSetting(useModelSettingTargets(targets), props.setting, m);
  const line = skipped ?? note;
  return (
    <ListRow
      icon={props.icon}
      label={props.label}
      detail={value}
      {...(line === null ? {} : { description: line, oneLine: true })}
      disabled={disabled}
      onPress={() => navigation.navigate("SettingsModel", { setting: props.setting })}
    />
  );
}

/** Picks one model setting for everything the Settings filter selects. */
export function SettingsModelRouteScreen({
  route,
}: StaticScreenProps<{ readonly setting: ModelSettingKey }>) {
  const { setting } = route.params;
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const configs = useAtomValue(environmentServerConfigsAtom);
  const { availability, write } = useScopedSettingsTargets();
  const { targets } = availability([setting]);
  const modelTargets = useModelSettingTargets(targets);
  const { selection, unset } = describeModelSetting(modelTargets, setting, m);
  const textGeneration = setting === "textGenerationModelSelection";
  const shown = targets[0];
  const shownModels = modelTargets[0];
  const save = (next: ModelSelection | null) => {
    if (targets.length === 0) {
      Dialog.alert(gt`The environment is not connected. Reconnect it and try again.`);
      return;
    }
    const { keeps, note } = skipTargetsWithoutModel(
      modelTargets,
      next === null || shownModels === undefined
        ? () => true
        : offersPickedModel({ shown: shownModels, selection: next, textGeneration }),
      m,
    );
    if (note !== null) Dialog.alert(note);
    const able = targets.filter((target) => !keeps(target));
    if (able.length > 0) void write({ [setting]: next ?? unsetModelSetting(setting) }, able);
  };

  const environmentConfig = shown && configs.get(shown.environment.environmentId);
  const config =
    textGeneration && environmentConfig
      ? textGenerationConfig(environmentConfig)
      : environmentConfig;
  const projectId = shown?.projectId ?? null;
  return (
    <ThreadSettingsPickerScreen
      environmentId={shown?.environment.environmentId ?? null}
      projectId={projectId}
      cwd={null}
      textGeneration={textGeneration}
      providerGroups={groupByProvider(buildModelOptions(config, selection, undefined, projectId))}
      selectedModel={selection}
      prompt=""
      onPromptChange={() => {}}
      noModel={{
        label: m(UNSET_MODEL_LABELS[setting]),
        selected: unset,
        onSelect: () => save(null),
      }}
      onSelectModel={(option) => save(option.selection)}
      onUpdateOptionSelections={(options) => {
        if (selection) save({ ...selection, options });
      }}
      onClose={() => navigation.goBack()}
    />
  );
}
