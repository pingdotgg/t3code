import {
  isManagedDriverAllowed,
  isProviderDriverKind,
  resolveReportedProviderEnabled,
  type ManagedPolicySummary,
  type ModelSelection,
  type ProjectId,
  type RuntimeMode,
  type ServerConfig,
  type ServerProvider,
} from "@t3tools/contracts";

import { managedRuntimeModeDenial } from "./contractLabels.ts";

export interface MovedDraftSettings {
  readonly modelSelection?: ModelSelection;
  readonly runtimeMode?: RuntimeMode;
}

export type DraftSettingsConfig = Pick<ServerConfig, "settings" | "providers"> & {
  readonly managedPolicy?: ManagedPolicySummary | undefined;
};

function findProviderModel(provider: ServerProvider, model: string) {
  return (
    provider.models.find((candidate) => candidate.slug === model) ??
    provider.models.find((candidate) => candidate.aliases?.includes(model))
  );
}

function isProviderRunnableForDraft(
  config: DraftSettingsConfig,
  provider: ServerProvider,
  projectId: ProjectId | null,
): boolean {
  if (
    isProviderDriverKind(provider.driver) &&
    !isManagedDriverAllowed(config.managedPolicy, provider.driver)
  ) {
    return false;
  }
  const enabled = resolveReportedProviderEnabled(config.settings, projectId, provider);
  if (!enabled) return false;
  if (!provider.installed || provider.auth.status === "unauthenticated") return false;
  if (provider.driver === "antigravity" && provider.availability === "unavailable") return false;
  return true;
}

/**
 * Whether `selection` names a runnable model on `config` for `projectId` (matching `slug` or
 * `aliases` on an enabled, policy-allowed, installed, authenticated provider).
 */
function isDraftModelSelectionUsable(
  config: DraftSettingsConfig,
  selection: ModelSelection,
  projectId: ProjectId | null,
): boolean {
  const provider = config.providers.find(
    (candidate) => candidate.instanceId === selection.instanceId,
  );
  if (!provider || !isProviderRunnableForDraft(config, provider, projectId)) return false;
  return findProviderModel(provider, selection.model) !== undefined;
}

function isRuntimeModeSupportedForProvider(
  provider: ServerProvider | undefined,
  runtimeMode: RuntimeMode,
): boolean {
  if (!provider) return false;
  return (
    provider.supportedRuntimeModes === undefined ||
    provider.supportedRuntimeModes.includes(runtimeMode)
  );
}

/**
 * Keeps only the moved draft settings valid for the destination environment's loaded config and
 * effective provider (the retained model's provider, or `fallbackModelSelection`'s provider when
 * the model pick is dropped). Drops both picks when `config` is not loaded yet.
 */
export function reconcileMovedDraftSettings(input: {
  readonly settings: MovedDraftSettings;
  readonly config: DraftSettingsConfig | null;
  readonly projectId: ProjectId | null;
  readonly fallbackModelSelection: ModelSelection | null;
}): MovedDraftSettings {
  const { settings, config, projectId, fallbackModelSelection } = input;
  if (config === null) return {};
  const { modelSelection, runtimeMode } = settings;
  const keepModel =
    modelSelection !== undefined && isDraftModelSelectionUsable(config, modelSelection, projectId);
  const effectiveSelection = keepModel ? modelSelection : fallbackModelSelection;
  const effectiveProvider =
    effectiveSelection === null
      ? undefined
      : config.providers.find(
          (candidate) => candidate.instanceId === effectiveSelection.instanceId,
        );
  const keepRuntimeMode =
    runtimeMode !== undefined &&
    managedRuntimeModeDenial(config.managedPolicy, runtimeMode) === undefined &&
    isRuntimeModeSupportedForProvider(effectiveProvider, runtimeMode);
  return {
    ...(keepModel ? { modelSelection } : {}),
    ...(keepRuntimeMode ? { runtimeMode } : {}),
  };
}
