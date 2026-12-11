const PI_SERVICE_TIER_COMMANDS = ["fast", "ultrafast", "service-tier"] as const;
const PI_SERVICE_TIER_SESSION_ENTRY = "pi-service-tier";

const PI_SERVICE_TIER_PROVIDERS = [
  "openai",
  "openai-codex",
  "anthropic",
  "google",
  "google-vertex",
] as const;
export type PiServiceTierProvider = (typeof PI_SERVICE_TIER_PROVIDERS)[number];
export type PiServiceTierName = "flex" | "priority" | "standard" | "ultrafast";
export type PiServiceTierSelection = PiServiceTierName | "";
export type PiServiceTierSettings = Readonly<
  Partial<Record<PiServiceTierProvider, PiServiceTierSelection>>
>;

export interface PiServiceTierDefinition {
  readonly api: string;
  readonly baseUrl: string;
  readonly tiers: ReadonlyArray<{ readonly name: PiServiceTierName; readonly value: string }>;
  readonly fastTier?: PiServiceTierName;
  readonly ultrafastTier?: PiServiceTierName;
}

function tier(name: PiServiceTierName, value: string = name) {
  return { name, value };
}

// Mirrors pi-service-tier's provider definitions. T3 uses these only to interpret the
// extension's own state; pi-service-tier remains the writer and request mutator.
export const PI_SERVICE_TIER_PROVIDER_DEFINITIONS: Record<
  PiServiceTierProvider,
  PiServiceTierDefinition
> = {
  openai: {
    api: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
    tiers: [tier("flex"), tier("priority"), tier("ultrafast")],
    fastTier: "priority",
    ultrafastTier: "ultrafast",
  },
  "openai-codex": {
    api: "openai-codex-responses",
    baseUrl: "https://chatgpt.com/backend-api",
    tiers: [tier("flex"), tier("priority"), tier("ultrafast")],
    fastTier: "priority",
    ultrafastTier: "ultrafast",
  },
  anthropic: {
    api: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
    tiers: [tier("priority", "auto"), tier("standard", "standard_only")],
    fastTier: "priority",
  },
  google: {
    api: "google-generative-ai",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    tiers: [tier("flex"), tier("priority")],
    fastTier: "priority",
  },
  "google-vertex": {
    api: "google-vertex",
    baseUrl: "https://{location}-aiplatform.googleapis.com",
    tiers: [tier("flex"), tier("priority")],
    fastTier: "priority",
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isPiServiceTierProvider(value: unknown): value is PiServiceTierProvider {
  return (
    typeof value === "string" &&
    (PI_SERVICE_TIER_PROVIDERS as ReadonlyArray<string>).includes(value)
  );
}

export function piServiceTierProviderForModel(model: unknown): PiServiceTierProvider | undefined {
  if (!isRecord(model)) return undefined;
  if (isPiServiceTierProvider(model.provider)) {
    const definition = PI_SERVICE_TIER_PROVIDER_DEFINITIONS[model.provider];
    return model.api === definition.api ? model.provider : undefined;
  }
  // Account aliases match only the exact built-in endpoint, as pi-service-tier does.
  return PI_SERVICE_TIER_PROVIDERS.find((provider) => {
    const definition = PI_SERVICE_TIER_PROVIDER_DEFINITIONS[provider];
    return model.api === definition.api && model.baseUrl === definition.baseUrl;
  });
}

function piServiceTierSupportsTier(
  provider: PiServiceTierProvider,
  tier: unknown,
): tier is PiServiceTierName {
  return PI_SERVICE_TIER_PROVIDER_DEFINITIONS[provider].tiers.some(
    (candidate) => candidate.name === tier,
  );
}

/** Missing means inherit the process/default config; an empty string explicitly disables it. */
export function resolvePiServiceTier(
  defaults: PiServiceTierSettings,
  overrides: PiServiceTierSettings,
  model: unknown,
): PiServiceTierSelection {
  const provider = piServiceTierProviderForModel(model);
  if (provider === undefined) return "";
  return { ...defaults, ...overrides }[provider] ?? "";
}

function parsePiServiceTierConfigValue(value: unknown): PiServiceTierSettings {
  if (!isRecord(value)) return {};
  const result: Partial<Record<PiServiceTierProvider, PiServiceTierName>> = {};
  for (const [provider, candidate] of Object.entries(value)) {
    if (!isPiServiceTierProvider(provider) || !piServiceTierSupportsTier(provider, candidate)) {
      return {};
    }
    result[provider] = candidate;
  }
  return result;
}

export function parsePiServiceTierConfigText(text: string): PiServiceTierSettings {
  try {
    return parsePiServiceTierConfigValue(JSON.parse(text));
  } catch {
    return {};
  }
}

/** Returns undefined when Pi was not launched with `--service-tier`. */
export function piServiceTierFlagFromArgs(
  args: ReadonlyArray<string>,
): { readonly valid: boolean; readonly config: PiServiceTierSettings } | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    let value: string | undefined;
    if (arg === "--service-tier") {
      value = args[index + 1];
      index += 1;
    } else if (arg?.startsWith("--service-tier=")) {
      value = arg.slice("--service-tier=".length);
    }
    if (value === undefined) continue;
    const trimmed = value.trim();
    if (trimmed === "off") return { valid: true, config: {} };
    const config: Partial<Record<PiServiceTierProvider, PiServiceTierName>> = {};
    let valid = trimmed.length > 0;
    for (const rawPart of trimmed.split(",")) {
      const [rawProvider, rawTierName, extra] = rawPart.trim().split(":");
      const provider = rawProvider?.trim();
      const tierName = rawTierName?.trim();
      if (
        extra !== undefined ||
        !isPiServiceTierProvider(provider) ||
        provider in config ||
        !piServiceTierSupportsTier(provider, tierName)
      ) {
        valid = false;
        continue;
      }
      config[provider] = tierName;
    }
    return { valid, config: valid ? config : {} };
  }
  return undefined;
}

function parsePiServiceTierSessionState(data: unknown): PiServiceTierSettings | undefined {
  if (!isRecord(data) || data.version !== 1 || !isRecord(data.overrides)) return undefined;
  const overrides: Partial<Record<PiServiceTierProvider, PiServiceTierSelection>> = {};
  for (const [provider, value] of Object.entries(data.overrides)) {
    if (!isPiServiceTierProvider(provider)) return undefined;
    if (value !== "" && !piServiceTierSupportsTier(provider, value)) return undefined;
    overrides[provider] = value as PiServiceTierSelection;
  }
  return overrides;
}

/** Latest valid state on the active branch wins; malformed entries are ignored. */
export function piServiceTierOverridesFromEntries(
  entries: ReadonlyArray<{
    readonly customType?: unknown;
    readonly data?: unknown;
  }>,
): PiServiceTierSettings {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry?.customType !== PI_SERVICE_TIER_SESSION_ENTRY) continue;
    const state = parsePiServiceTierSessionState(entry.data);
    if (state !== undefined) return state;
  }
  return {};
}

export function hasPiServiceTierCommands(commands: unknown): boolean {
  if (!Array.isArray(commands)) return false;
  const names = new Set(
    commands.flatMap((command) =>
      isRecord(command) && typeof command.name === "string" ? [command.name] : [],
    ),
  );
  return PI_SERVICE_TIER_COMMANDS.every((name) => names.has(name));
}
