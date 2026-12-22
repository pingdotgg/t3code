import type { EnvironmentId } from "@t3tools/contracts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import type { ConnectionCatalogEntry } from "./catalog.ts";
import { connectionRoutes, findRouteToSameAddress, isLearned, routeAddressKey } from "./routes.ts";

const pairedRoutes = (entry: ConnectionCatalogEntry) =>
  connectionRoutes(entry).filter((route) => !isLearned(route) && routeAddressKey(route) !== null);

/**
 * Whether `next` has the name of `old` and answers at every address `old` was paired at. A server
 * also reports private addresses of its own network, where another machine may use the same one, so
 * learned routes count only beside an address both were paired at.
 */
export function tookOverEnvironment(
  old: ConnectionCatalogEntry,
  next: ConnectionCatalogEntry,
): boolean {
  if (old.target.label !== next.target.label) return false;
  const paired = pairedRoutes(old);
  const nextPaired = pairedRoutes(next);
  const nextRoutes = connectionRoutes(next);
  return (
    paired.some((route) => findRouteToSameAddress(nextPaired, route) !== undefined) &&
    paired.every((route) => findRouteToSameAddress(nextRoutes, route) !== undefined)
  );
}

/**
 * Saved environments that may be gone, each with the next one saved at its name and paired
 * addresses. Only a guess: a reinstalled server gets a new environment id, but two machines on
 * separate networks can also share a name and a private address. A connected one is not gone.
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
      const successor = sameName.find(
        ([nextId, next], nextIndex) =>
          nextId !== oldId &&
          tookOverEnvironment(old, next) &&
          (nextIndex > index || isConnected(nextId)),
      );
      if (successor !== undefined && !isConnected(oldId)) replaced.set(oldId, successor[0]);
    }
  }
  return replaced;
}

/** The name to show, never to save or send. The mark comes first because narrow rows cut the end off. */
export function environmentDisplayLabel(
  label: string,
  replaced: boolean,
  resolve: M = mSource,
): string {
  return replaced ? resolve(msg`Maybe replaced: ${{ environment: label }}`) : label;
}

export function replaceEnvironmentQuestion(label: string, resolve: M = mSource) {
  return {
    title: resolve(msg`Replace the previous ${{ environment: label }}?`),
    message: resolve(
      msg(
        "Another saved environment has this name and address. If this is that machine after a reinstall, replace it to forget the old one and its cached threads on this device. If they are different machines, keep it.",
      ),
    ),
  };
}
