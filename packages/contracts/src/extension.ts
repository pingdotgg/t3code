import { extensionContracts } from "@t3tools/extension/contracts";
import { extensionRpcPrefix, type ExtensionContracts } from "@t3tools/extension-api";
import type * as RpcGroup from "effect/rpc/RpcGroup";

import {
  extensionRpcScope,
  installContracts,
  registry,
  type InstalledAddon,
} from "./extensionRegistry.ts";

/**
 * The extension this process runs (docs/internals/19_runtime-addon.md): installed once, by the
 * build-time slot or by the add-on host (`@t3tools/contracts/extensionHost`, the only writer).
 * Readers consult it when they run, never a copy taken at import.
 */
export { extensionRpcScope, type InstalledAddon };

// The build-time slot. Invalid contracts throw here, at import, so a broken extension fails the
// build's first test rather than a user's session.
if (extensionContracts !== null) {
  installContracts(extensionContracts, null);
  registry.installedAtBuild = true;
}

/** The installed extension's contracts, or null when this process runs none. */
export const installedExtension = (): ExtensionContracts | null => registry.installed;

/** Whether the installed extension came with the build rather than as a downloaded add-on. */
export const isBuildExtension = (): boolean => registry.installedAtBuild;

/** The runtime add-on's manifest digest and app version, when the extension is one. */
export const installedAddon = (): InstalledAddon | null => registry.addon;

/**
 * Whether the installed extension may be used now. A runtime add-on whose person lost access stays
 * loaded (modules cannot be unloaded) but is unavailable: its entry points refuse and clients hide it.
 */
export const isExtensionAvailable = (): boolean =>
  registry.installed !== null && registry.available && (registry.gate?.() ?? true);

/** Whether `method` is one of the installed extension's RPCs. */
export const isExtensionRpcMethod = (method: string) =>
  registry.installed !== null &&
  method.startsWith(extensionRpcPrefix(registry.installed.id)) &&
  extensionRpcScope(method) !== undefined;

/**
 * Adds the installed extension's RPCs to a group without changing its static type: the built-in
 * group is near TypeScript's instantiation limit. `WsRpcGroup` applies this when it is built, so a
 * runtime add-on's RPCs arrive later through `lateExtensionRpcGroup`.
 */
export const withExtensionRpcs = <G extends RpcGroup.Any>(group: G): G =>
  registry.installed === null
    ? group
    : ((group as unknown as RpcGroup.RpcGroup<never>).merge(
        registry.installed.rpcs as unknown as RpcGroup.RpcGroup<never>,
      ) as unknown as G);

/**
 * The installed extension's RPCs when `group` was built without them (a runtime add-on, installed
 * after the socket groups were made), else null. Sockets add these per connection.
 */
export const lateExtensionRpcGroup = (group: {
  readonly requests: ReadonlyMap<string, unknown>;
}): RpcGroup.RpcGroup<never> | null => {
  const installed = registry.installed;
  if (installed === null) return null;
  const tags = [...installed.rpcs.requests.keys()];
  if (tags.every((tag) => group.requests.has(tag))) return null;
  return installed.rpcs as unknown as RpcGroup.RpcGroup<never>;
};
