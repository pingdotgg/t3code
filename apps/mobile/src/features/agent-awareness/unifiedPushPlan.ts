/**
 * Which UnifiedPush instances (one per environment id) to register or drop.
 * `handled` holds the environments registered during their current connection.
 */
export function planUnifiedPushSync<Id extends string>(input: {
  readonly enabled: boolean;
  readonly catalogReady: boolean;
  readonly savedEnvironmentIds: ReadonlyArray<string>;
  readonly connectedEnvironmentIds: ReadonlyArray<Id>;
  readonly handled: ReadonlySet<string>;
  readonly nativeInstances: ReadonlyArray<string>;
}) {
  if (!input.enabled) {
    const stale = new Set([...input.nativeInstances, ...input.handled]);
    return {
      register: [] as Id[],
      unregisterServers: input.connectedEnvironmentIds.filter((id) => stale.has(id)),
      unregisterNative: [...stale],
      handled: new Set<string>(),
    };
  }
  const saved = new Set(input.savedEnvironmentIds);
  return {
    register: input.connectedEnvironmentIds.filter((id) => !input.handled.has(id)),
    unregisterServers: [] as Id[],
    // An unloaded catalog lists no environments; that must not drop every registration.
    unregisterNative: input.catalogReady
      ? input.nativeInstances.filter((id) => !saved.has(id))
      : [],
    handled: new Set<string>(input.connectedEnvironmentIds),
  };
}
