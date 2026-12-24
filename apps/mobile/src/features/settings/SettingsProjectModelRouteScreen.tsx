import { useNavigation } from "@react-navigation/native";
import { projectModelState } from "@t3tools/client-runtime/project-model-settings";
import { skipTargetsWithoutModel } from "@t3tools/client-runtime/settings-models";
import {
  planScopedSettingsClear,
  planScopedSettingsPatch,
  resolveScopedSettingsTargets,
  settingAvailability,
  settingsFilterScope,
} from "@t3tools/client-runtime/state/scoped-server-settings";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { T, useGT, useMessages } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { AppText as Text } from "../../components/ui/AppText";
import { buildModelOptions, findSelectedModel, groupByProvider } from "../../lib/modelOptions";
import { useServerConfigs } from "../../state/entities";
import { useEnvironmentsWithScope } from "../../state/session";
import { ThreadSettingsPickerScreen } from "../threads/ThreadSettingsSheet";
import { SettingsScreen } from "./components/SettingsScreen";
import type { SettingsTarget } from "./settings-environment-filter";
import { canWriteSettingsNow } from "./useScopedSettingsTargets";
import { useSelectedProject } from "./useSelectedProject";
import { useSettingsWriter, useWithPendingSettings } from "./useSettingsWriter";

const NO_ENVIRONMENTS: readonly SettingsTarget[] = [];

/** The model new threads of the picked project start with, and how to change or reset it. */
export function useProjectModel(project: ReturnType<typeof useSelectedProject>) {
  const m = useMessages();
  const save = useSettingsWriter();
  const serverConfigs = useServerConfigs();
  const environments = project?.targets ?? NO_ENVIRONMENTS;
  const scope = settingsFilterScope(environments, project?.members ?? []);
  const targets = resolveScopedSettingsTargets(scope, useWithPendingSettings(environments));
  const writable = useEnvironmentsWithScope(environments, AuthSettingsWriteScope);
  const models = targets.map((target) => {
    const config = serverConfigs.get(target.environment.environmentId);
    const { projectId } = target;
    const options = buildModelOptions(
      config,
      target.settings.defaultModelSelection,
      undefined,
      projectId,
    );
    const find = (from: typeof options, { instanceId, model }: ModelSelection) => {
      const provider = config?.providers.find((entry) => entry.instanceId === instanceId);
      const slug = findSelectedModel(provider, model)?.slug ?? model;
      // By slug: the saved default's own row keeps the alias it was saved with.
      return from.find(
        (option) => option.selection.instanceId === instanceId && option.slug === slug,
      );
    };
    return {
      environmentId: target.environmentId,
      projectId,
      label: target.label,
      settings: target.settings,
      source: target.sources.defaultModelSelection === "project" ? "project" : "environment",
      options,
      modelLabel: (selection: ModelSelection) => find(options, selection)?.label ?? null,
      // The saved default is listed even where it can't run, so ask a list without it.
      canRun: (selection: ModelSelection) =>
        find(buildModelOptions(config, null, undefined, projectId), selection) !== undefined,
    } as const;
  });
  const { disabled, note: lock } = settingAvailability(
    targets,
    ["defaultModelSelection"],
    (id) => writable.has(id),
    m,
  );
  return {
    ...projectModelState(models, m),
    options: models[0]?.options ?? [],
    /** Why the model can't be changed here, or null. */
    lock: disabled ? (lock ?? null) : null,
    save: (selection: ModelSelection) => {
      const { refuses, note } = skipTargetsWithoutModel(
        models,
        (target) => target.canRun(selection),
        m,
      );
      void save(environments, (current) =>
        planScopedSettingsPatch(
          scope,
          current,
          { defaultModelSelection: selection },
          { canWrite: canWriteSettingsNow, refuses },
          m,
        ),
      );
      if (note !== null) Dialog.alert(note);
    },
    reset: () =>
      void save(environments, (current) =>
        planScopedSettingsClear(
          scope,
          current,
          ["defaultModelSelection"],
          { canWrite: canWriteSettingsNow },
          m,
        ),
      ),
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
      onClose={() => navigation.goBack()}
    />
  );
}
