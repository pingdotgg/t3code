import { useNavigation } from "@react-navigation/native";
import {
  environmentWithoutModel,
  projectModelState,
} from "@t3tools/client-runtime/project-model-settings";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { T, useGT, useMessages } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { AppText as Text } from "../../components/ui/AppText";
import { buildModelOptions, groupByProvider } from "../../lib/modelOptions";
import { useServerConfigs } from "../../state/entities";
import { useEnvironmentsWithScope } from "../../state/session";
import { ThreadSettingsPickerScreen } from "../threads/ThreadSettingsSheet";
import { SettingsScreen } from "./components/SettingsScreen";
import {
  managedSettingReason,
  planMobileScopedSettingsClear,
  planMobileScopedSettingsPatch,
  resolveMobileSettingsTargets,
} from "./settings-scoped-server";
import { useSelectedProject } from "./useSelectedProject";
import { useSettingsWriter } from "./useSettingsWriter";

/** The model new threads of the picked project start with, and how to change or reset it. */
export function useProjectModel(project: ReturnType<typeof useSelectedProject>) {
  const gt = useGT();
  const m = useMessages();
  const write = useSettingsWriter();
  const serverConfigs = useServerConfigs();
  const targets = resolveMobileSettingsTargets(project?.targets ?? [], project?.members ?? []);
  const writable = useEnvironmentsWithScope(project?.targets ?? [], AuthSettingsWriteScope);
  const models = targets.map(
    (target) =>
      ({
        label: target.environment.label,
        settings: target.settings,
        source: target.sources.defaultModelSelection === "project" ? "project" : "environment",
        models: buildModelOptions(
          serverConfigs.get(target.environment.environmentId),
          target.settings.defaultModelSelection,
          undefined,
          target.projectId,
        ),
      }) as const,
  );
  return {
    ...projectModelState(models, m),
    options: models[0]?.models ?? [],
    /** Why the model can't be changed here, or null. */
    lock:
      managedSettingReason(targets, ["defaultModelSelection"], m) ??
      (targets.some((target) => !writable.has(target.environment.environmentId))
        ? gt`Your session on this environment cannot change its settings.`
        : null),
    save: (selection: ModelSelection) => {
      const missing = environmentWithoutModel(models, selection);
      if (missing !== null) {
        Dialog.alert(
          gt`Model not saved`,
          gt`${{ environment: missing }} doesn't have this model. Pick one environment with the filter, or another model.`,
        );
        return;
      }
      void write(
        targets,
        planMobileScopedSettingsPatch(targets, true, { defaultModelSelection: selection }),
      );
    },
    reset: () =>
      void write(targets, planMobileScopedSettingsClear(targets, ["defaultModelSelection"])),
  };
}

export function SettingsProjectModelRouteScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const project = useSelectedProject();
  const model = useProjectModel(project);
  if (project === null) {
    return (
      <SettingsScreen title={gt`Model`}>
        <Text className="p-5 text-base text-foreground-muted">
          <T>This project is no longer on a connected environment.</T>
        </Text>
      </SettingsScreen>
    );
  }
  return (
    <ThreadSettingsPickerScreen
      environmentId={project.representative.environmentId}
      projectId={project.representative.id}
      cwd={null}
      providerGroups={groupByProvider(model.options)}
      selectedModel={model.selection}
      prompt=""
      onPromptChange={() => undefined}
      onSelectModel={(option) => model.save(option.selection)}
      onUpdateOptionSelections={(options) => {
        if (model.selection !== null) model.save({ ...model.selection, options });
      }}
      runtimeMode={null}
      onUpdateRuntimeMode={() => undefined}
      onClose={() => navigation.goBack()}
    />
  );
}
