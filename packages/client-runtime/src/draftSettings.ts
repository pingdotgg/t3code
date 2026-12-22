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

interface DraftSettings {
  readonly modelSelection?: ModelSelection;
  readonly runtimeMode?: RuntimeMode;
}

type DraftSettingsConfig = Pick<ServerConfig, "settings" | "providers"> & {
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
  // An unavailable Antigravity pick stays and blocks the send, so sign-out never switches the model.
  if (provider?.driver === "antigravity") return true;
  if (!provider || !isProviderRunnableForDraft(config, provider, projectId)) return false;
  return findProviderModel(provider, selection.model) !== undefined;
}

/**
 * The model and runtime mode an unsent draft uses on `config`'s machine. The stored picks stay as the
 * user made them, so one that cannot run here applies again on a machine where it can.
 */
export function resolveDraftSettings(input: {
  readonly settings: DraftSettings;
  readonly config: DraftSettingsConfig | null;
  readonly projectId: ProjectId | null;
  readonly fallbackModelSelection: ModelSelection | null;
}): { readonly modelSelection: ModelSelection | null; readonly runtimeMode?: RuntimeMode } {
  const { settings, config, projectId, fallbackModelSelection } = input;
  const { modelSelection: pick, runtimeMode } = settings;
  if (config === null) return { ...settings, modelSelection: pick ?? fallbackModelSelection };
  const modelSelection =
    pick !== undefined && isDraftModelSelectionUsable(config, pick, projectId)
      ? pick
      : fallbackModelSelection;
  if (
    runtimeMode === undefined ||
    managedRuntimeModeDenial(config.managedPolicy, runtimeMode) !== undefined
  ) {
    return { modelSelection };
  }
  const supported = config.providers.find(
    (candidate) => candidate.instanceId === modelSelection?.instanceId,
  )?.supportedRuntimeModes;
  // The server runs a mode the provider lacks as approval-required, never as something wider.
  return {
    modelSelection,
    runtimeMode:
      !supported?.length || supported.includes(runtimeMode) ? runtimeMode : "approval-required",
  };
}
