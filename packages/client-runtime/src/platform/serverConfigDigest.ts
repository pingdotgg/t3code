import { type ServerConfig, serverConfigSnapshotDigest } from "@t3tools/contracts/server";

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
