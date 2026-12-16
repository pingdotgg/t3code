import {
  resolveOfficialAcpRegistryIconUrl,
  type EnvironmentId,
  type ProviderDriverKind,
} from "@t3tools/contracts";

import type { EnvironmentThreadShell } from "./models.ts";
import {
  normalizeProviderAccentColor,
  resolveProviderInstanceDisplayName,
  resolveProviderInstanceInitials,
  shouldShowInstanceBadge,
} from "./providerInstanceDisplay.ts";
import type { ThreadListProvider } from "./threadListEnvironments.ts";

/** The provider instance a thread row shows: its driver, custom name, accent and icon. */
export interface ThreadRowProviderInstance {
  readonly driverKind: ProviderDriverKind;
  readonly displayName: string;
  readonly accentColor?: string | undefined;
  readonly showBadge: boolean;
  /** Initials that differ from every sibling's; set when `showBadge` is. */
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
  // Letters come from what the thread's project picker offers, as its badges do.
  const withIdentity = (provider: ThreadListProvider) => ({
    instanceId: provider.instanceId,
    driverKind: provider.driver,
    displayName: resolveProviderInstanceDisplayName(provider),
    enabled:
      provider.enabledByProjectId?.[thread.projectId] ??
      provider.machineEnabled ??
      provider.enabled,
    acpRegistryAgentId: provider.acpRegistryAgentId,
  });
  const own = withIdentity(snapshot);
  const siblings = providers.map(withIdentity);
  // Whether a row shows a badge stays per driver and server snapshot; only its letters differ.
  const showBadge = shouldShowInstanceBadge(
    { ...entry, enabled: snapshot.enabled },
    providers.map((provider) => ({ driverKind: provider.driver, enabled: provider.enabled })),
  );
  return {
    ...entry,
    showBadge,
    badgeText: showBadge ? resolveProviderInstanceInitials(own, siblings) : undefined,
  };
}

/** Cache per provider-list generation so fresh resolver objects cannot invalidate every memoized row. */
export function createThreadRowProviderInstanceResolver(
  providersByEnvironmentId: ReadonlyMap<EnvironmentId, ReadonlyArray<ThreadListProvider>>,
): (thread: EnvironmentThreadShell) => ThreadRowProviderInstance | null {
  const cache = new Map<string, ThreadRowProviderInstance | null>();
  return (thread) => {
    const instanceId = thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
    const cacheKey = `${thread.environmentId}|${thread.projectId}|${instanceId ?? ""}`;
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
