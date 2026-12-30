import type { T3Bridge } from "../bridge.ts";
import type {
  BridgeProviderModels,
  ProviderModelInfo,
  RoleModelSelection,
  RoleModelsConfig,
  SocietyRole,
} from "../protocol/index.ts";
import { SOCIETY_ROLES, formatModelSelection } from "../protocol/index.ts";
import type { SocietyEventBus } from "./events.ts";
import type { SocietyStore } from "./store.ts";

/** The model facts every prompt's placeholders are filled from. */
export interface PromptModelVariables {
  readonly masterModel: string;
  readonly projectModel: string;
  readonly specialistModel: string;
  readonly planModel: string;
  readonly harnessesAndModels: string;
}

const ROLE_MODELS_KEY = "role_models";

const isSelection = (value: unknown): value is RoleModelSelection => {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record["providerInstanceId"] === "string" && typeof record["model"] === "string";
};

const modelLine = (model: ProviderModelInfo): string => {
  const label = model.label?.trim();
  return label && label !== model.slug ? `${model.slug} (${label})` : model.slug;
};

/** Per-role model overrides on top of the bridge's default, and the prompt passages built from them. */
export class RoleModelsManager {
  readonly #store: SocietyStore;
  readonly #bridge: T3Bridge;
  readonly #events: SocietyEventBus;

  constructor(store: SocietyStore, bridge: T3Bridge, events: SocietyEventBus) {
    this.#store = store;
    this.#bridge = bridge;
    this.#events = events;
  }

  getConfig(): RoleModelsConfig {
    const raw = this.#store.getKvJson<Record<string, unknown>>(ROLE_MODELS_KEY);
    const config: RoleModelsConfig = {};
    if (!raw || typeof raw !== "object") return config;
    for (const role of SOCIETY_ROLES) {
      const entry = raw[role];
      if (entry === null) config[role] = null;
      else if (isSelection(entry)) config[role] = entry;
    }
    return config;
  }

  /** Merges `patch` into the stored overrides; a `null` role clears that role's override. */
  updateConfig(patch: RoleModelsConfig): RoleModelsConfig {
    const next = this.getConfig();
    for (const role of SOCIETY_ROLES) {
      if (!(role in patch)) continue;
      const value = patch[role];
      if (value === undefined) continue;
      if (value === null) delete next[role];
      else next[role] = value;
    }
    this.#store.setKvJson(ROLE_MODELS_KEY, next);
    this.#events.emit("models.updated", next);
    return next;
  }

  /** The role's override when one is set, else the bridge's default model. */
  async resolve(role: SocietyRole): Promise<RoleModelSelection | null> {
    const override = this.getConfig()[role] ?? null;
    if (override) return override;
    return this.#bridge.getDefaultModel();
  }

  async formatPromptVariables(): Promise<PromptModelVariables> {
    const [master, project, specialist, plan, harnessesAndModels] = await Promise.all([
      this.resolve("master"),
      this.resolve("project"),
      this.resolve("specialist"),
      this.resolve("plan"),
      this.#harnessesAndModels(),
    ]);
    return {
      masterModel: formatModelSelection(master),
      projectModel: formatModelSelection(project),
      specialistModel: formatModelSelection(specialist),
      planModel: formatModelSelection(plan),
      harnessesAndModels,
    };
  }

  async #harnessesAndModels(): Promise<string> {
    let providers: BridgeProviderModels[];
    try {
      providers = await this.#bridge.listAvailableModels();
    } catch {
      // An unavailable catalogue must not stop an agent's instructions from being built.
      return "";
    }
    if (providers.length === 0) return "";
    const lines = ["HARNESSES AND MODELS"];
    for (const provider of providers) {
      const name = provider.displayName.trim() || provider.providerInstanceId;
      const head = `${name} (${provider.providerInstanceId})`;
      if (!provider.available) {
        lines.push(`- ${head}: not available right now`);
        continue;
      }
      const models = provider.models.map(modelLine).join(", ");
      lines.push(`- ${head}: ${models || "no models listed"}`);
    }
    return lines.join("\n");
  }
}
