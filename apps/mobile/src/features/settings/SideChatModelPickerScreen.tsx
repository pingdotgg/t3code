import { useNavigation } from "@react-navigation/native";
import { AuthSettingsWriteScope, type ModelSelection } from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import * as Equal from "effect/Equal";
import { T, useGT, useMessages } from "gt-react-native";
import { useMemo } from "react";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { buildModelOptions, groupByProvider } from "../../lib/modelOptions";
import { resolveProviderOptionDescriptors } from "../../lib/providerOptions";
import { useEnvironmentServerConfig } from "../../state/entities";
import { readEnvironmentScope } from "../../state/session";
import { ThreadSettingsPickerScreen } from "../threads/ThreadSettingsSheet";
import { SettingsScreen } from "./components/SettingsScreen";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import {
  managedSettingReason,
  planMobileScopedSettingsPatch,
  resolveMobileSettingsTargets,
} from "./settings-scoped-server";
import { useSettingsWriter } from "./useSettingsWriter";

export function SideChatModelPickerRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { selectedTargets, projectGroups, selectedProjectKey } = useSettingsEnvironmentFilter();
  const selectedProject = projectGroups.find((group) => group.key === selectedProjectKey);
  const projectSelected = selectedProjectKey !== null;
  const targets = resolveMobileSettingsTargets(
    selectedTargets,
    projectSelected ? (selectedProject?.members.map((member) => member.project) ?? []) : null,
  );
  const reference = targets[0] ?? null;
  const config = useEnvironmentServerConfig(reference?.environment.environmentId ?? null);
  const isMixed =
    reference === null ||
    targets.some(
      (entry) =>
        !Equal.equals(
          entry.settings.sideChatModelSelection,
          reference.settings.sideChatModelSelection,
        ),
    );
  const selectedModel = isMixed ? null : (reference?.settings.sideChatModelSelection ?? null);
  const projectId = reference?.projectId ?? null;
  const models = useMemo(
    () => buildModelOptions(config, selectedModel, undefined, projectId),
    [config, selectedModel, projectId],
  );
  const providerGroups = useMemo(() => groupByProvider(models), [models]);
  const selectedOption = models.find(
    (option) =>
      option.selection.instanceId === selectedModel?.instanceId &&
      option.selection.model === selectedModel.model,
  );
  const optionDescriptors = useMemo(
    () =>
      resolveProviderOptionDescriptors({
        capabilities: selectedOption?.capabilities,
        selections: selectedModel?.options,
      }).map((descriptor) => {
        if (descriptor.type !== "select" || !descriptor.promptInjectedValues?.length) {
          return descriptor;
        }
        const injected = new Set(descriptor.promptInjectedValues);
        const { promptInjectedValues: _ignored, ...rest } = descriptor;
        return {
          ...rest,
          options: descriptor.options.filter((option) => !injected.has(option.id)),
        };
      }),
    [selectedOption?.capabilities, selectedModel?.options],
  );
  const writeSettings = useSettingsWriter();

  if (reference === null) {
    return (
      <SettingsScreen title={gt`Side chat model`}>
        <Text className="p-5 text-base text-foreground-muted">
          {projectSelected ? (
            <T>Select a project with a checkout on a connected environment.</T>
          ) : (
            <T>Use the filter above to select a connected environment.</T>
          )}
        </Text>
      </SettingsScreen>
    );
  }

  const saveModelSelection = (next: ModelSelection) => {
    const managedReason = managedSettingReason(targets, ["sideChatModelSelection"], m);
    if (managedReason !== undefined) {
      Dialog.alert(gt`Setting locked`, managedReason);
      return;
    }
    if (
      !targets.every((target) =>
        readEnvironmentScope(target.environment.environmentId, AuthSettingsWriteScope),
      )
    ) {
      Dialog.alert(
        gt`Could not save settings`,
        gt`This connection lacks permission to change settings.`,
      );
      return;
    }
    const writes = planMobileScopedSettingsPatch(targets, projectSelected, {
      sideChatModelSelection: next,
    });
    if (writes.length > 0) {
      void writeSettings(targets, writes);
    }
  };

  return (
    <ThreadSettingsPickerScreen
      environmentId={reference.environment.environmentId}
      projectId={projectId}
      cwd={null}
      {...(selectedModel ? { providerInstanceId: selectedModel.instanceId } : {})}
      providerGroups={providerGroups}
      selectedModel={selectedModel}
      onSelectModel={(option) => saveModelSelection(option.selection)}
      optionDescriptors={optionDescriptors}
      onUpdateOptionSelections={(options) => {
        if (selectedModel) {
          saveModelSelection(
            createModelSelection(selectedModel.instanceId, selectedModel.model, options),
          );
        }
      }}
      onClose={() => navigation.goBack()}
    />
  );
}
