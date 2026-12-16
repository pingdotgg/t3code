import type { ProviderInstanceId, ServerProvider, ServerSettings } from "@t3tools/contracts";

export function providerInstanceNames(
  providers: ReadonlyArray<ServerProvider> | null | undefined,
  instanceIds: ReadonlyArray<ProviderInstanceId>,
): ReadonlyArray<string> {
  return instanceIds.map((instanceId) => {
    const provider = providers?.find((candidate) => candidate.instanceId === instanceId);
    return provider?.displayName ?? instanceId;
  });
}

function settingValue(
  instances: ServerSettings["providerInstances"] | undefined,
  instanceId: ProviderInstanceId,
  setting: string,
): string {
  const config = instances?.[instanceId]?.config;
  const value =
    config !== null && typeof config === "object"
      ? (config as Record<string, unknown>)[setting]
      : undefined;
  return typeof value === "string" ? value.trim() : "";
}

/** Instances of this driver whose sign-in folder setting already has this value; empty is the default folder. */
export function instancesUsingSignInHome(
  providers: ReadonlyArray<ServerProvider> | null | undefined,
  instances: ServerSettings["providerInstances"] | undefined,
  driver: ServerProvider["driver"],
  setting: string,
  value: string,
): ReadonlyArray<ServerProvider> {
  const target = value.trim();
  return (providers ?? []).filter(
    (provider) =>
      provider.driver === driver &&
      settingValue(instances, provider.instanceId, setting) === target,
  );
}
