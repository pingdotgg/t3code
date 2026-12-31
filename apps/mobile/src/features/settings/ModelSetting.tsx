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
import {
  planServerSettingsWrites,
  type ScopedMobileSettingsTarget,
} from "./settings-scoped-server";
import { savePickedModel, useModelPickTargets } from "./useModelPicks";
import { useScopedSettingsTargets } from "./useScopedSettingsTargets";
import { useSettingsWriter } from "./useSettingsWriter";

function useModelSettingTargets(targets: readonly ScopedMobileSettingsTarget[]) {
  const configs = useAtomValue(environmentServerConfigsAtom);
  return targets.map(({ environment, projectId, settings }) => ({
    environmentId: environment.environmentId,
    label: environment.label,
    projectId,
    settings,
    providers: configs.get(environment.environmentId)?.providers ?? null,
  }));
}

/** The model saved on every target, opening the picker. */
export function ModelSettingRow(props: {
  readonly icon: AppSymbolName;
  readonly setting: ModelSettingKey;
  readonly label: string;
  readonly targets: readonly ScopedMobileSettingsTarget[];
  readonly disabled: boolean;
}) {
  const m = useMessages();
  const navigation = useNavigation();
  const { value, note } = describeModelSetting(
    useModelSettingTargets(useModelPickTargets(props.targets)),
    props.setting,
    m,
  );
  return (
    <ListRow
      icon={props.icon}
      label={props.label}
      detail={value}
      {...(note === null ? {} : { description: note, oneLine: true })}
      disabled={props.disabled}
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
  const { targets: savedTargets, projectSelected } = useScopedSettingsTargets();
  const targets = useModelPickTargets(savedTargets);
  const modelTargets = useModelSettingTargets(targets);
  const saved = describeModelSetting(modelTargets, setting, m);
  const textGeneration = setting === "textGenerationModelSelection";
  const shown = targets[0];
  const shownModels = modelTargets[0];
  const { selection } = saved;
  const writeSettings = useSettingsWriter();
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
    const taking = (current: typeof targets) =>
      current.filter(
        ({ environment, projectId }) =>
          !keeps({ environmentId: environment.environmentId, projectId }),
      );
    void savePickedModel({
      targets: taking(targets),
      setting,
      selection: next ?? unsetModelSetting(setting),
      save: () =>
        writeSettings(targets, (current) =>
          planServerSettingsWrites(taking(current), projectSelected, {
            [setting]: next ?? unsetModelSetting(setting),
          }),
        ),
    });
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
        selected: saved.unset,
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
