import type { ServerProvider, ServerSettings } from "@t3tools/contracts";

const CLAUDE_DRIVER = "claudeAgent";

export function providerInstanceName(provider: ServerProvider): string {
  return provider.displayName ?? provider.instanceId;
}

// Claude's continuation group key is also its credential key: one login per resolved CLAUDE_CONFIG_DIR.
export function claudeInstancesSharingSignIn(
  providers: ReadonlyArray<ServerProvider> | null | undefined,
  provider: ServerProvider,
): ReadonlyArray<ServerProvider> {
  const groupKey = provider.continuation?.groupKey;
  if (provider.driver !== CLAUDE_DRIVER || !groupKey) return [];
  return (providers ?? []).filter(
    (other) =>
      other.instanceId !== provider.instanceId &&
      other.driver === CLAUDE_DRIVER &&
      other.continuation?.groupKey === groupKey,
  );
}

function configuredHomePath(
  instances: ServerSettings["providerInstances"] | undefined,
  provider: ServerProvider,
): string {
  const config = instances?.[provider.instanceId]?.config;
  const homePath =
    config !== null && typeof config === "object"
      ? (config as Record<string, unknown>).homePath
      : undefined;
  return typeof homePath === "string" ? homePath.trim() : "";
}

/** Claude instances already configured with this CLAUDE_CONFIG_DIR; an empty path is the default directory. */
export function claudeInstancesUsingConfigDir(
  providers: ReadonlyArray<ServerProvider> | null | undefined,
  instances: ServerSettings["providerInstances"] | undefined,
  configDir: string,
): ReadonlyArray<ServerProvider> {
  const target = configDir.trim();
  return (providers ?? []).filter(
    (provider) =>
      provider.driver === CLAUDE_DRIVER && configuredHomePath(instances, provider) === target,
  );
}
