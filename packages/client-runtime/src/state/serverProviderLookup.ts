import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerConfig } from "@t3tools/contracts/server";

import {
  normalizeProviderAccentColor,
  providerInstanceBadges,
  resolveProviderInstanceDisplayName,
} from "./providerInstanceDisplay.ts";

function normalizeServerProviders(config: ServerConfig) {
  return config.providers.map((candidate) => {
    const rawConfig = config.settings.providerInstances[candidate.instanceId]?.config;
    const instanceConfig =
      rawConfig !== null && typeof rawConfig === "object"
        ? (rawConfig as Readonly<Record<string, unknown>>)
        : null;
    const agentId = instanceConfig?.source === "local" ? undefined : instanceConfig?.agentId;
    return {
      ...candidate,
      displayName: resolveProviderInstanceDisplayName(candidate),
      driverKind: candidate.driver,
      accentColor: normalizeProviderAccentColor(candidate.accentColor),
      acpRegistryAgentId: typeof agentId === "string" ? agentId.trim() || undefined : undefined,
    };
  });
}

export type ServerProviderLookup = ReadonlyMap<
  ProviderInstanceId,
  {
    readonly provider: ReturnType<typeof normalizeServerProviders>[number];
    /** Undefined when the provider's logo alone identifies it. */
    readonly badgeText: string | undefined;
  }
>;

const NO_PROVIDERS: ServerProviderLookup = new Map();
const lookupByConfig = new WeakMap<ServerConfig, ServerProviderLookup>();

/** Resolves providers and badges once per server config, shared by every row that shows one. */
export function serverProviderLookup(
  config: ServerConfig | null | undefined,
): ServerProviderLookup {
  if (!config) return NO_PROVIDERS;
  const cached = lookupByConfig.get(config);
  if (cached) return cached;
  const providers = normalizeServerProviders(config);
  const badges = providerInstanceBadges(providers);
  const lookup: ServerProviderLookup = new Map(
    providers.map((provider) => [
      provider.instanceId,
      { provider, badgeText: badges.get(provider.instanceId) },
    ]),
  );
  lookupByConfig.set(config, lookup);
  return lookup;
}

/** A remote task's own driver is only a "remote" label, so it never stands in for the provider's. */
export function resolveSubagentProvider(
  lookup: ServerProviderLookup,
  subagent: {
    readonly providerInstanceId: ProviderInstanceId;
    readonly remoteChild?: { readonly environmentId: EnvironmentId } | undefined;
    readonly driver?: ProviderDriverKind | undefined;
  },
) {
  const entry = lookup.get(subagent.providerInstanceId);
  return {
    provider: entry?.provider,
    badgeText: entry?.badgeText,
    driver:
      entry?.provider.driver ?? (subagent.remoteChild === undefined ? subagent.driver : undefined),
  };
}

export type SubagentProvider = ReturnType<typeof resolveSubagentProvider>;
