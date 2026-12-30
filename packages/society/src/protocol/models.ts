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

/**
 * A model selection as a person reads it: `provider/model`, with the reasoning effort in
 * parentheses when one is set. `Default` when nothing is selected.
 */
export function formatModelSelection(sel: RoleModelSelection | null | undefined): string {
  if (!sel) return "Default";
  const provider = sel.providerInstanceId.trim();
  const model = sel.model.trim();
  const effort = typeof sel.options?.["effort"] === "string" ? sel.options["effort"] : null;
  const name = provider && model ? `${provider}/${model}` : model || provider;
  if (!name) return "Default";
  return effort ? `${name} (${effort})` : name;
}
