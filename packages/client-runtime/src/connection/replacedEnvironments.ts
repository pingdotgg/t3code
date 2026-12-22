import type { EnvironmentId } from "@t3tools/contracts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import type { ConnectionCatalogEntry } from "./catalog.ts";
import { connectionRoutes, findRouteToSameAddress, isLearned, routeAddressKey } from "./routes.ts";

/** Whether every address `old` was paired at is also an address of `next`. */
function coversPairedAddresses(old: ConnectionCatalogEntry, next: ConnectionCatalogEntry): boolean {
  // Learned addresses move between machines with DHCP, and T3 Connect has no address.
  const paired = connectionRoutes(old).filter(
    (route) => !isLearned(route) && routeAddressKey(route) !== null,
  );
  const taken = connectionRoutes(next);
  return (
    paired.length > 0 && paired.every((route) => findRouteToSameAddress(taken, route) !== undefined)
  );
}

/**
 * Saved environments whose machine is gone, each with the environment that took over its name and
 * paired addresses: a reinstalled server has a new environment id. One that is connected is not
 * gone. When neither is, the one saved later is the replacement.
 */
export function findReplacedEnvironments(
  entries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>,
  isConnected: (environmentId: EnvironmentId) => boolean,
): ReadonlyMap<EnvironmentId, EnvironmentId> {
  const byLabel = new Map<string, Array<readonly [EnvironmentId, ConnectionCatalogEntry]>>();
  for (const saved of entries) {
    const label = saved[1].target.label;
    const sameName = byLabel.get(label);
    if (sameName === undefined) byLabel.set(label, [saved]);
    else sameName.push(saved);
  }
  const replaced = new Map<EnvironmentId, EnvironmentId>();
  for (const sameName of byLabel.values()) {
    if (sameName.length === 1) continue;
    for (const [index, [oldId, old]] of sameName.entries()) {
      const successor = sameName.findLast(
        ([nextId, next], nextIndex) =>
          nextId !== oldId &&
          coversPairedAddresses(old, next) &&
          (nextIndex > index || isConnected(nextId)),
      );
      if (successor !== undefined && !isConnected(oldId)) replaced.set(oldId, successor[0]);
    }
  }
  return replaced;
}

/** The name to show. The mark comes first because narrow rows cut the end off. */
export function environmentDisplayLabel(
  label: string,
  replaced: boolean,
  resolve: M = mSource,
): string {
  return replaced ? resolve(msg`Replaced: ${{ environment: label }}`) : label;
}

export function replaceEnvironmentQuestion(label: string, resolve: M = mSource) {
  return {
    title: resolve(msg`Replace the old ${{ environment: label }}?`),
    message: resolve(
      msg`This address now runs a new T3 Code install. Replacing the old one forgets it and its cached threads on this device.`,
    ),
  };
}
