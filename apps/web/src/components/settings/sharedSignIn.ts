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

/**
 * A filled-in folder wins over any environment override, so an equal one is a definite collision.
 * A blank one resolves through environment overrides the client cannot see, so it only gets guidance.
 */
export function signInHomeCollision(
  providers: ReadonlyArray<ServerProvider> | null | undefined,
  instances: ServerSettings["providerInstances"] | undefined,
  driver: ServerProvider["driver"],
  setting: string,
  value: string,
):
  | { readonly kind: "shared"; readonly with: ReadonlyArray<ServerProvider> }
  | { readonly kind: "default" }
  | null {
  const target = value.trim();
  const sameDriver = (providers ?? []).filter((provider) => provider.driver === driver);
  if (target.length === 0) return sameDriver.length > 0 ? { kind: "default" } : null;
  const shared = sameDriver.filter(
    (provider) => settingValue(instances, provider.instanceId, setting) === target,
  );
  return shared.length > 0 ? { kind: "shared", with: shared } : null;
}
