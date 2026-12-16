import type { EnsureBotThreadInput } from "@t3tools/client-runtime/state/projects";
import { clampManagedRuntimeMode, type EnvironmentId } from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";

import { useComposerDraftStore } from "../composerDraftStore";
import { resolveDefaultProviderModelSelection } from "../providerInstances";
import { readProjects } from "../state/entities";
import { readEnvironment, readEnvironmentProviders } from "../state/environments";
import { DEFAULT_INTERACTION_MODE, DEFAULT_RUNTIME_MODE } from "../types";
import { resolveSeededModelSelection } from "./seedDraftModelSelection";

/**
 * What the bot thread starts with, the same as a new No project thread on that machine. Null when
 * the machine has no model to offer.
 */
export function botThreadLaunchDefaults(environmentId: EnvironmentId): EnsureBotThreadInput | null {
  const scratch =
    readProjects().find(
      (project) => project.environmentId === environmentId && project.isScratch === true,
    ) ?? null;
  const projectId = scratch?.id ?? null;
  const drafts = useComposerDraftStore.getState();
  const sticky =
    drafts.stickyActiveProvider === null
      ? null
      : (drafts.stickyModelSelectionByProvider[drafts.stickyActiveProvider] ?? null);
  const modelSelection =
    resolveSeededModelSelection(environmentId, projectId) ??
    resolveDefaultProviderModelSelection(readEnvironmentProviders(environmentId) ?? [], sticky);
  if (modelSelection === null) return null;
  const config = readEnvironment(environmentId)?.serverConfig;
  const runtimeMode = config
    ? resolveProjectSettings(config.settings, projectId, scratch).settings.defaultRuntimeMode
    : DEFAULT_RUNTIME_MODE;
  return {
    modelSelection,
    runtimeMode: clampManagedRuntimeMode(config?.managedPolicy, runtimeMode) ?? runtimeMode,
    interactionMode: DEFAULT_INTERACTION_MODE,
    creationSource: "web",
  };
}
