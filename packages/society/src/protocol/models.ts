/**
 * Model selection: which provider instance and model each role runs on, and the catalogue of
 * models the bridge reports as available.
 */

export const SOCIETY_ROLES = ["master", "project", "specialist", "plan", "compactor"] as const;
export type SocietyRole = (typeof SOCIETY_ROLES)[number];

export interface RoleModelSelection {
  providerInstanceId: string;
  model: string;
  options?: Record<string, unknown>;
}

/** Per-role overrides; a missing or null role inherits the global default model. */
export type RoleModelsConfig = Partial<Record<SocietyRole, RoleModelSelection | null>>;

export interface ProviderModelInfo {
  slug: string;
  label?: string;
  isDefault?: boolean;
  effortOptionId?: string;
  defaultEffort?: string;
  efforts?: string[];
}

export interface BridgeProviderModels {
  providerInstanceId: string;
  driver: string;
  displayName: string;
  available: boolean;
  models: ProviderModelInfo[];
}

/** Well-known provider option keys that control reasoning / thinking effort. */
export const REASONING_OPTION_IDS = [
  "effort",
  "reasoningEffort",
  "thought_level",
  "thinking_level",
] as const;

const REASONING_OPTION_PATTERN = /effort|reasoning|thought|thinking/i;

/** Extracts the configured reasoning / thinking effort from a model selection's options. */
export function getReasoningEffort(
  options: Record<string, unknown> | null | undefined,
  preferredOptionId?: string,
): string | null {
  if (!options) return null;
  if (preferredOptionId) {
    const preferred = options[preferredOptionId];
    if (typeof preferred === "string" && preferred.trim().length > 0) {
      return preferred.trim();
    }
  }
  for (const key of REASONING_OPTION_IDS) {
    const value = options[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  for (const [key, value] of Object.entries(options)) {
    if (
      REASONING_OPTION_PATTERN.test(key) &&
      typeof value === "string" &&
      value.trim().length > 0
    ) {
      return value.trim();
    }
  }
  return null;
}

/**
 * Picks the automatic fallback model from the available provider catalogue, preferring a model
 * marked `isDefault === true` before falling back to the first listed model of an available
 * provider.
 */
export function pickFallbackModel(
  availableModels: readonly BridgeProviderModels[],
): RoleModelSelection | null {
  for (const provider of availableModels) {
    if (!provider.available) continue;
    const preferred = provider.models.find((model) => model.isDefault === true);
    if (preferred !== undefined) {
      return { providerInstanceId: provider.providerInstanceId, model: preferred.slug };
    }
  }
  for (const provider of availableModels) {
    if (!provider.available) continue;
    const first = provider.models[0];
    if (first !== undefined) {
      return { providerInstanceId: provider.providerInstanceId, model: first.slug };
    }
  }
  return null;
}

/**
 * A model selection as a person reads it: `provider/model`, with the reasoning effort in
 * parentheses when one is set. `Default` when nothing is selected.
 */
export function formatModelSelection(sel: RoleModelSelection | null | undefined): string {
  if (!sel) return "Default";
  const provider = sel.providerInstanceId.trim();
  const model = sel.model.trim();
  const effort = getReasoningEffort(sel.options);
  const name = provider && model ? `${provider}/${model}` : model || provider;
  if (!name) return "Default";
  return effort ? `${name} (${effort})` : name;
}
