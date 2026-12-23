import { resolveOfficialAcpRegistryIconUrl } from "@t3tools/contracts/acpRegistry";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";

import type { EnvironmentThreadShell } from "./models.ts";
import {
  normalizeProviderAccentColor,
  providerInstanceBadges,
  resolveProviderInstanceDisplayName,
} from "./providerInstanceDisplay.ts";
import type { ThreadListProvider } from "./threadListEnvironments.ts";

/** The provider instance a thread row shows: its driver, custom name, accent and icon. */
export interface ThreadRowProviderInstance {
  readonly driverKind: ProviderDriverKind;
  readonly displayName: string;
  readonly accentColor?: string | undefined;
  readonly showBadge: boolean;
  readonly badgeText?: string | undefined;
}

/** Scope by environment; default instance ids name different accounts on different servers. */
export function resolveThreadProviderInstance(
  providers: ReadonlyArray<ThreadListProvider> | undefined,
  thread: EnvironmentThreadShell,
): ThreadRowProviderInstance | null {
  if (providers === undefined) return null;
  const instanceId = thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
  const snapshot = providers.find((provider) => provider.instanceId === instanceId);
  if (!snapshot) return null;
  const entry = {
    driverKind: snapshot.driver,
    displayName: resolveProviderInstanceDisplayName(snapshot),
    accentColor: normalizeProviderAccentColor(snapshot.accentColor),
  };
  const badgeText = threadListBadges(providers).get(instanceId);
  return { ...entry, showBadge: badgeText !== undefined, badgeText };
}

const badgesByProviders = new WeakMap<
  ReadonlyArray<ThreadListProvider>,
  ReadonlyMap<string, string>
>();

function threadListBadges(providers: ReadonlyArray<ThreadListProvider>) {
  const cached = badgesByProviders.get(providers);
  if (cached) return cached;
  const badges = providerInstanceBadges(
    providers.map((provider) => ({
      instanceId: provider.instanceId,
      displayName: resolveProviderInstanceDisplayName(provider),
      driverKind: provider.driver,
      accentColor: provider.accentColor,
      enabled: provider.enabled,
      acpRegistryAgentId: provider.acpRegistryAgentId,
    })),
  );
  badgesByProviders.set(providers, badges);
  return badges;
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
