import { useAtom, useAtomValue } from "@effect/atom-react";
import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import {
  describeModelSetting,
  type ModelSettingKey,
  offersPickedModel,
  isPickedModelSuperseded,
  type ModelSettingTarget,
  pickModel,
  pickTargetId,
  showsPickedModel,
  skipTargetsWithoutModel,
  textGenerationConfig,
  UNSET_MODEL_LABELS,
  unsetModelSetting,
  withPickedModel,
} from "@t3tools/client-runtime/settings-models";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { useGT, useMessages } from "gt-react-native";

import type { AppSymbolName } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { ListRow } from "../../components/ui/ListRow";
import { buildModelOptions, groupByProvider } from "../../lib/modelOptions";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentServerConfigsAtom } from "../../state/server";
import { ThreadSettingsPickerScreen } from "../threads/ThreadSettingsSheet";
import { pickedModelAtom, useRetirePickedModel } from "./pickedModel";
import {
  planServerSettingsWrites,
  type ScopedMobileSettingsTarget,
} from "./settings-scoped-server";
import { useScopedSettingsTargets } from "./useScopedSettingsTargets";
import { useSettingsWriter } from "./useSettingsWriter";

// One save at a time per setting, also across a closed and reopened picker.
const pickedModelSaves = new Map<ModelSettingKey, Promise<unknown>>();

const modelTargetId = ({ environmentId, projectId }: ModelSettingTarget) =>
  pickTargetId(environmentId, projectId);

function useModelSettingTargets(
  targets: readonly ScopedMobileSettingsTarget[],
): ReadonlyArray<ModelSettingTarget> {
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
  const picked = useAtomValue(pickedModelAtom(props.setting));
  const modelTargets = useModelSettingTargets(props.targets);
  useRetirePickedModel(
    props.setting,
    isPickedModelSuperseded(picked, modelTargets, props.setting, modelTargetId),
  );
  const { value, note } = describeModelSetting(
    withPickedModel(modelTargets, props.setting, modelTargetId, picked),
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
  const { targets, projectSelected } = useScopedSettingsTargets();
  const modelTargets = useModelSettingTargets(targets);
  const saved = describeModelSetting(modelTargets, setting, m);
  const textGeneration = setting === "textGenerationModelSelection";
  const shown = targets[0];
  const shownModels = modelTargets[0];
  // Shown ahead of the server, so a second option changed right away builds on the first.
  const [storedPick, setPicked] = useAtom(pickedModelAtom(setting));
  const picked = showsPickedModel(storedPick, modelTargets, setting, modelTargetId)
    ? storedPick
    : null;
  const selection = picked === null ? saved.selection : picked.selection;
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
    const pick = pickModel(modelTargets, setting, modelTargetId, next, keeps);
    setPicked(pick);
    if (note !== null) Dialog.alert(note);
    const plan = (current: typeof targets) =>
      planServerSettingsWrites(
        current.filter(
          ({ environment, projectId }) =>
            !keeps({ environmentId: environment.environmentId, projectId }),
        ),
        projectSelected,
        { [setting]: next ?? unsetModelSetting(setting) },
      );
    pickedModelSaves.set(
      setting,
      (pickedModelSaves.get(setting) ?? Promise.resolve()).then(async () => {
        const landed = await writeSettings(targets, plan);
        // A later pick is still to be saved, and stays shown.
        if (appAtomRegistry.get(pickedModelAtom(setting)) !== pick) return;
        appAtomRegistry.set(pickedModelAtom(setting), landed ? { ...pick, landed: true } : null);
      }),
    );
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
        selected: picked === null ? saved.unset : picked.selection === null,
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
