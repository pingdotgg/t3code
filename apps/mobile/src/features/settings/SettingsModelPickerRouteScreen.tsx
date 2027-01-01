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
import * as Equal from "effect/Equal";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";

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
    setPicked({ selection: next, over: saved, busy: true });
    void write({ [setting]: next }, able).then((done) =>
      setPicked((now) => (now?.selection !== next ? now : done ? { ...now, busy: false } : null)),
    );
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
