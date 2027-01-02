import { type EnvironmentId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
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
 * The newest config of each environment that its host named. A host of another version has
 * another digest for it than this app. Found by content, since configs are copied on their way
 * to storage.
 */
interface HostNamedConfig {
  /** Held only until the digests are known. */
  config?: ServerConfig | undefined;
  sentSettings?: unknown;
  digest: string | undefined;
  /** This app's `serverConfigSnapshotDigest` of the same config. */
  own: string | undefined;
}
const hostNamed = new Map<EnvironmentId, HostNamedConfig>();
const sentSettings = new WeakMap<object, unknown>();
/** This app's own digest of each config whose digest in `digests` is its host's other one. */
const ownDigests = new WeakMap<ServerConfig, string>();

function hostDigestOf(named: HostNamedConfig) {
  if (named.digest === undefined && named.config !== undefined) {
    named.digest = serverConfigSnapshotDigest(named.config, named.sentSettings);
    named.sentSettings = undefined;
  }
  return named.digest;
}

function resolveDigest(config: ServerConfig, own: string) {
  let digest = own;
  const named = hostNamed.get(config.environment.environmentId);
  const host = named && hostDigestOf(named);
  if (named !== undefined && host !== undefined) {
    if (named.config !== undefined) {
      // Equal digests need no lookup: hosts of this app's version agree with it.
      if (host !== own) {
        named.own =
          named.config === config || sameDigestedConfig(named.config, config)
            ? own
            : serverConfigSnapshotDigest(named.config);
      }
      named.config = undefined;
    }
    if (named.own === own) digest = host;
  }
  digests.set(config, digest);
  if (digest === own) ownDigests.delete(config);
  else ownDigests.set(config, own);
  return digest;
}

/**
 * The digest to send for a config, computed once: its host's when that differs, or else
 * `serverConfigSnapshotDigest`. Every connect sends the digest of the cached config, and hashing
 * all of them delays a launch with many machines.
 */
export function serverConfigDigest(config: ServerConfig): string {
  return digests.get(config) ?? resolveDigest(config, serverConfigSnapshotDigest(config));
}

/** `serverConfigSnapshotDigest` of a config, also when its host calls it something else. */
export function ownServerConfigDigest(config: ServerConfig): string {
  const digest = serverConfigDigest(config);
  return ownDigests.get(config) ?? digest;
}

/** Records the digest stored with a config. It is the digest of what the server sent. */
export function rememberServerConfigDigest(
  config: ServerConfig,
  digest: string,
  own: string = digest,
): void {
  digests.set(config, digest);
  if (own === digest) {
    ownDigests.delete(config);
  } else {
    ownDigests.set(config, own);
    const { environmentId } = config.environment;
    if (!hostNamed.has(environmentId)) hostNamed.set(environmentId, { digest, own });
  }
  stored.add(config);
}

/** False for a cached config from an app version that did not store digests yet. */
export const hasStoredServerConfigDigest = (config: ServerConfig): boolean => stored.has(config);

/** Keeps the settings JSON that `settings` was decoded from, for a host that sent no digest. */
export function keepSentServerSettings(settings: object, sent: unknown): void {
  sentSettings.set(settings, sent);
}

/**
 * Records what a host calls the snapshot `config`: the digest it sent, or the one that an older
 * host computes from the settings it sent. Hashes nothing yet.
 */
export function nameServerConfig(config: ServerConfig, digest: string | undefined): void {
  const sent = sentSettings.get(config.settings);
  if (digest === undefined && sent === undefined) return;
  sentSettings.delete(config.settings);
  hostNamed.set(config.environment.environmentId, {
    config,
    sentSettings: sent,
    digest,
    own: undefined,
  });
}

/**
 * Whether `next`, which holds the same as the saved `previous`, goes by the same digest. False
 * when a host of another version has since named that content.
 */
export function keepsServerConfigDigest(previous: ServerConfig, next: ServerConfig): boolean {
  if (hostNamed.size === 0) return true;
  const named = hostNamed.get(next.environment.environmentId);
  if (named === undefined) return true;
  const saved = serverConfigDigest(previous);
  // Same content, same own digest: timestamp-only updates come often and must not hash again.
  return (
    hostDigestOf(named) === saved ||
    resolveDigest(next, ownDigests.get(previous) ?? saved) === saved
  );
}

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

/** Whether both differ at most in fields that `serverConfigSnapshotDigest` leaves out. */
const sameDigestedConfig = (previous: ServerConfig, next: ServerConfig) =>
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

/**
 * Gives `next` the digest of `previous` when only fields that `serverConfigSnapshotDigest` leaves
 * out changed. Hosts re-stamp `checkedAt` all the time, and each of those configs is saved with its
 * digest: hashing one takes thousands of `JSON.stringify` calls.
 */
export function carryServerConfigDigest(previous: ServerConfig, next: ServerConfig): void {
  const digest = digests.get(previous);
  if (digest === undefined || digests.has(next)) return;
  if (sameDigestedConfig(previous, next)) {
    resolveDigest(next, ownDigests.get(previous) ?? digest);
  }
}
