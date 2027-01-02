import { resolveOfficialAcpRegistryIconUrl } from "@t3tools/contracts/acpRegistry";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerConfig } from "@t3tools/contracts/server";

import type { EnvironmentThreadShell } from "./models.ts";
import {
  normalizeProviderAccentColor,
  resolveAcpRegistryBranding,
  resolveProviderInstanceDisplayName,
  resolveProviderInstanceInitials,
  shouldShowInstanceBadge,
} from "./providerInstanceDisplay.ts";
import type { ThreadListProvider } from "./threadListEnvironments.ts";

function withInstanceBadges<Provider extends ThreadListProvider>(
  providers: ReadonlyArray<Provider>,
) {
  const entries = providers.map((provider) => ({
    ...provider,
    driverKind: provider.driver,
    displayName: resolveProviderInstanceDisplayName(provider),
    accentColor: normalizeProviderAccentColor(provider.accentColor),
  }));
  return entries.map((entry) => {
    const showBadge = shouldShowInstanceBadge(entry, entries);
    const initials = showBadge ? resolveProviderInstanceInitials(entry, entries) : undefined;
    return { ...entry, initials, showBadge };
  });
}

export type BadgedServerProvider = ReturnType<typeof resolveBadgedServerProviders>[number];

/** A server's providers with the name, accent and badge their account icon shows. */
export function resolveBadgedServerProviders(config: ServerConfig | null | undefined) {
  return withInstanceBadges(
    config?.providers.map((provider) => {
      const branding = resolveAcpRegistryBranding(provider, config.settings);
      return {
        ...provider,
        acpRegistryAgentId: branding.acpRegistryAgentId,
        iconUrl: provider.driver === "acpRegistry" ? branding.acpRegistryIconUrl : provider.iconUrl,
      };
    }) ?? [],
  );
}

/** The provider instance a thread row shows: its driver, custom name, accent and icon. */
export interface ThreadRowProviderInstance {
  readonly driverKind: ProviderDriverKind;
  readonly displayName: string;
  readonly initials?: string | undefined;
  readonly accentColor?: string | undefined;
  readonly showBadge: boolean;
}

/** Scope by environment; default instance ids name different accounts on different servers. */
export function resolveThreadProviderInstance(
  providers: ReadonlyArray<ThreadListProvider> | undefined,
  thread: EnvironmentThreadShell,
): ThreadRowProviderInstance | null {
  if (providers === undefined) return null;
  const instanceId = thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
  const entry = withInstanceBadges(providers).find(
    (provider) => provider.instanceId === instanceId,
  );
  if (!entry) return null;
  const { driverKind, displayName, initials, accentColor, showBadge } = entry;
  return { driverKind, displayName, initials, accentColor, showBadge };
}

/** Cache per provider-list generation so fresh resolver objects cannot invalidate every memoized row. */
export function createThreadRowProviderInstanceResolver(
  providersByEnvironmentId: ReadonlyMap<EnvironmentId, ReadonlyArray<ThreadListProvider>>,
): (thread: EnvironmentThreadShell) => ThreadRowProviderInstance | null {
  const cache = new Map<string, ThreadRowProviderInstance | null>();
  return (thread) => {
    const instanceId = thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
    const cacheKey = `${thread.environmentId}|${instanceId ?? ""}`;
    const cached = cache.get(cacheKey);
    if (cached !== undefined) return cached;
    const resolved = resolveThreadProviderInstance(
      providersByEnvironmentId.get(thread.environmentId),
      thread,
    );
    cache.set(cacheKey, resolved);
    return resolved;
  };
}

/** Local ACP agents share one fallback glyph, so a badge alone cannot tell instances apart. */
export function providerInstanceNameLabel(props: {
  readonly provider: string | null | undefined;
  readonly iconUrl?: string | null | undefined;
  readonly displayName: string;
  readonly showBadge: boolean;
}): string | null {
  return props.showBadge &&
    props.provider === "acpRegistry" &&
    resolveOfficialAcpRegistryIconUrl(props.iconUrl) === null
    ? props.displayName
    : null;
}
