import { useAtomValue } from "@effect/atom-react";
import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import {
  describeModelSetting,
  type ModelSettingKey,
  modelSettingRefusal,
  textGenerationConfig,
  UNSET_MODEL_LABELS,
  unsetModelSetting,
} from "@t3tools/client-runtime/settings-models";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { useMessages } from "gt-react-native";
import { useRef, useState } from "react";

import type { AppSymbolName } from "../../components/ui/AppSymbol";
import { ListRow } from "../../components/ui/ListRow";
import { buildModelOptions, groupByProvider } from "../../lib/modelOptions";
import { environmentServerConfigsAtom } from "../../state/server";
import { ThreadSettingsPickerScreen } from "../threads/ThreadSettingsSheet";
import {
  planServerSettingsWrites,
  type ScopedMobileSettingsTarget,
} from "./settings-scoped-server";
import { useScopedSettingsTargets } from "./useScopedSettingsTargets";
import { useSettingsWriter } from "./useSettingsWriter";

function useModelSettingTargets(targets: readonly ScopedMobileSettingsTarget[]) {
  const configs = useAtomValue(environmentServerConfigsAtom);
  return targets.map(({ environment, projectId, settings }) => ({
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
    useModelSettingTargets(props.targets),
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
  const m = useMessages();
  const navigation = useNavigation();
  const configs = useAtomValue(environmentServerConfigsAtom);
  const { targets, projectSelected } = useScopedSettingsTargets();
  const modelTargets = useModelSettingTargets(targets);
  const saved = describeModelSetting(modelTargets, setting, m);
  // Shown ahead of the server, so a second option changed right away builds on the first.
  const [picked, setPicked] = useState<{ readonly selection: ModelSelection | null } | null>(null);
  const selection = picked === null ? saved.selection : picked.selection;
  const saving = useRef<Promise<unknown>>(Promise.resolve());
  const writeSettings = useSettingsWriter();
  const save = (next: ModelSelection | null) => {
    const pick = { selection: next };
    setPicked(pick);
    const writes = planServerSettingsWrites(targets, projectSelected, {
      [setting]: next ?? unsetModelSetting(setting),
    });
    saving.current = saving.current.then(async () => {
      if (!(await writeSettings(targets, writes))) {
        // A later pick is still to be saved, and stays shown.
        setPicked((current) => (current === pick ? null : current));
      }
    });
  };

  const textGeneration = setting === "textGenerationModelSelection";
  const shown = targets[0];
  const shownModels = modelTargets[0];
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
      refuseModel={(next) =>
        shownModels
          ? modelSettingRefusal(
              { targets: modelTargets, shown: shownModels, selection: next, textGeneration },
              m,
            )
          : null
      }
      onSelectModel={(option) => save(option.selection)}
      onUpdateOptionSelections={(options) => {
        if (selection) save({ ...selection, options });
      }}
      onClose={() => navigation.goBack()}
    />
  );
}
