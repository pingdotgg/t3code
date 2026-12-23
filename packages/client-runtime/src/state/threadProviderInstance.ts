import {
  resolveOfficialAcpRegistryIconUrl,
  type EnvironmentId,
  type ProviderDriverKind,
  type ProviderInstanceId,
} from "@t3tools/contracts";

import {
  resolveRunningSubagents,
  type EnvironmentThreadShell,
  type RunningSubagents,
} from "./models.ts";
import {
  normalizeProviderAccentColor,
  resolveProviderInstanceDisplayName,
  shouldShowInstanceBadge,
} from "./providerInstanceDisplay.ts";
import type { ThreadListProvider } from "./threadListEnvironments.ts";

/** The provider instance a thread row shows: its driver, custom name, accent and icon. */
export interface ThreadRowProviderInstance {
  readonly driverKind: ProviderDriverKind;
  readonly displayName: string;
  readonly accentColor?: string | undefined;
  readonly showBadge: boolean;
}

/** Scope by environment; default instance ids name different accounts on different servers. */
export function resolveThreadProviderInstance(
  providers: ReadonlyArray<ThreadListProvider> | undefined,
  thread: EnvironmentThreadShell,
): ThreadRowProviderInstance | null {
  return resolveRowProviderInstance(
    providers,
    thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId,
  );
}

/** What a thread row's running subagents badge shows. */
export type ThreadRowSubagents = RunningSubagents<
  ThreadRowProviderInstance & { readonly iconUrl: string | undefined }
>;

export function resolveThreadRowSubagents(
  providers: ReadonlyArray<ThreadListProvider> | undefined,
  thread: EnvironmentThreadShell,
): ThreadRowSubagents {
  return resolveRunningSubagents(thread, (instanceId) => {
    const instance = resolveRowProviderInstance(providers, instanceId);
    return (
      instance && {
        ...instance,
        iconUrl: providers?.find((provider) => provider.instanceId === instanceId)?.iconUrl,
      }
    );
  });
}

function resolveRowProviderInstance(
  providers: ReadonlyArray<ThreadListProvider> | undefined,
  instanceId: ProviderInstanceId,
): ThreadRowProviderInstance | null {
  const snapshot = providers?.find((provider) => provider.instanceId === instanceId);
  if (!providers || !snapshot) return null;
  const entry = {
    driverKind: snapshot.driver,
    displayName: resolveProviderInstanceDisplayName(snapshot),
    accentColor: normalizeProviderAccentColor(snapshot.accentColor),
  };
  return {
    ...entry,
    showBadge: shouldShowInstanceBadge(
      { ...entry, enabled: snapshot.enabled, acpRegistryAgentId: snapshot.acpRegistryAgentId },
      providers.map((provider) => ({
        driverKind: provider.driver,
        enabled: provider.enabled,
        acpRegistryAgentId: provider.acpRegistryAgentId,
      })),
    ),
  };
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
