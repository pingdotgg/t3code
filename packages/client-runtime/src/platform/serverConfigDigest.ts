import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  type ServerConfig,
  type ServerProvider,
  serverConfigSnapshotDigest,
} from "@t3tools/contracts/server";
import * as Schema from "effect/Schema";

/** Whether a stored digest can be sent. A damaged one would fail the whole config request. */
export const isServerConfigDigest = Schema.is(TrimmedNonEmptyString);

const digests = new WeakMap<ServerConfig, string>();
const stored = new WeakSet<ServerConfig>();

/**
 * `serverConfigSnapshotDigest`, computed once per config. Every connect sends the digest of the
 * cached config, and hashing all of them delays a launch with many machines.
 */
export function serverConfigDigest(config: ServerConfig): string {
  let digest = digests.get(config);
  if (digest === undefined) {
    digest = serverConfigSnapshotDigest(config);
    digests.set(config, digest);
  }
  return digest;
}

/** Records the digest stored with a config. It is the digest of what the server sent. */
export function rememberServerConfigDigest(config: ServerConfig, digest: string): void {
  digests.set(config, digest);
  stored.add(config);
}

/** False for a cached config from an app version that did not store digests yet. */
export const hasStoredServerConfigDigest = (config: ServerConfig): boolean => stored.has(config);

/** Whether both have the same values by reference, apart from the keys in `ignored`. */
function sameExcept<A extends object>(
  previous: A,
  next: A,
  ignored: ReadonlyArray<keyof A>,
): boolean {
  if (previous === next) return true;
  return [...new Set([...Object.keys(previous), ...Object.keys(next)] as Array<keyof A>)].every(
    (key) => ignored.includes(key) || previous[key] === next[key],
  );
}

const sameStamped = <A extends { readonly checkedAt: unknown }>(
  previous: A | undefined,
  next: A | undefined,
) =>
  previous === next ||
  (previous !== undefined && next !== undefined && sameExcept(previous, next, ["checkedAt"]));

const sameDigestedProvider = (previous: ServerProvider, next: ServerProvider) =>
  sameExcept(previous, next, [
    "checkedAt",
    "loadedCatalogDigest",
    "usageLimits",
    "versionAdvisory",
    ...(next.catalogDigest === undefined ? [] : (["slashCommands", "skills"] as const)),
  ]) &&
  sameStamped(previous.usageLimits, next.usageLimits) &&
  sameStamped(previous.versionAdvisory, next.versionAdvisory);

/**
 * Gives `next` the digest of `previous` when only fields that `serverConfigSnapshotDigest` leaves
 * out changed. Hosts re-stamp `checkedAt` all the time, and each of those configs is saved with its
 * digest: hashing one takes thousands of `JSON.stringify` calls.
 */
export function carryServerConfigDigest(previous: ServerConfig, next: ServerConfig): void {
  const digest = digests.get(previous);
  if (digest === undefined || digests.has(next)) return;
  const same =
    sameExcept(previous, next, [
      "serverTime",
      "lastEventLoopStall",
      "environmentThemes",
      "usageLimitSources",
      "hostPressure",
      "providers",
    ]) &&
    previous.providers.length === next.providers.length &&
    previous.providers.every((provider, index) =>
      sameDigestedProvider(provider, next.providers[index]!),
    );
  if (same) digests.set(next, digest);
}
