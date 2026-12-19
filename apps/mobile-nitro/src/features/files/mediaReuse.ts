import type { AssetResource, EnvironmentId } from "@t3tools/contracts";

import { t3Platform } from "../../platform/native.ts";
import { refreshAssetUrlState } from "../../state/assets.ts";

/** Where a host file's URL is minted, so Save and Share can reauthorize it and reuse its bytes. */
export interface MediaReuseSource {
  readonly environmentId: EnvironmentId;
  readonly resource: AssetResource;
}

const DIRECTORY = "reused-media";
const BUDGET_BYTES = 256 * 1024 * 1024;
const kept = new Map<
  string,
  { readonly directory: string; readonly path: string; readonly uri: string; readonly size: number }
>();
let cleared: Promise<void> | undefined;
let sequence = 0;

/**
 * Mints the URL of a host media file again, as each action must, and the key its bytes are kept
 * under: its revision is the file's stat identity, so it changes whenever the bytes may have. Null
 * for any other resource, whose caller keeps using the URL it shows.
 */
export async function remintForReuse(source: MediaReuseSource) {
  if (source.resource._tag !== "media-file") return null;
  // A download mint is its own URL query, so the URL a player or image shows stays as it is.
  const state = await refreshAssetUrlState(source.environmentId, {
    ...source.resource,
    disposition: "attachment",
  });
  if (state === null) return null;
  const key =
    state.fileRevision === undefined ? undefined : `${source.environmentId}\n${state.fileRevision}`;
  return { url: state.url, key };
}

/** Bodies too large to keep, so Save streams them without first starting a download it drops. */
const tooLarge = new Set<string>();

export function isTooLargeToKeep(key: string): boolean {
  return tooLarge.has(key);
}

export function markTooLargeToKeep(key: string): void {
  tooLarge.add(key);
}

function touch(key: string) {
  const entry = kept.get(key);
  if (entry === undefined) return undefined;
  kept.delete(key);
  kept.set(key, entry);
  return entry;
}

function drop(key: string) {
  const entry = kept.get(key);
  if (entry === undefined) return;
  kept.delete(key);
  void t3Platform()
    .removeCacheFiles(entry.directory)
    .catch(() => {});
}

/** A `file:` URI of the bytes kept for `key`, for native Save. */
export function keptMediaUri(key: string): string | undefined {
  return touch(key)?.uri;
}

/** The bytes kept for `key`, or null when there are none or they exceed `maxBytes`. */
export async function keptMediaBytes(key: string, maxBytes: number): Promise<Uint8Array | null> {
  const entry = touch(key);
  if (entry === undefined || entry.size > maxBytes) return null;
  try {
    return new Uint8Array(await t3Platform().readCacheFileBytes(entry.path));
  } catch {
    drop(key);
    return null;
  }
}

/** Keeps a downloaded body for `key` and returns its `file:` URI, or undefined when it cannot. */
export async function keepMediaBytes(
  key: string,
  bytes: Uint8Array,
  fileName: string,
): Promise<string | undefined> {
  const existing = touch(key);
  if (existing !== undefined) return existing.uri;
  if (bytes.byteLength > BUDGET_BYTES) return undefined;
  // Files kept by an earlier launch have no entry here, so they go on first use.
  cleared ??= t3Platform()
    .removeCacheFiles(DIRECTORY)
    .catch(() => {});
  await cleared;
  const directory = `${DIRECTORY}/${++sequence}`;
  const path = `${directory}/${fileName.replace(/[\\/]/g, "_")}`;
  const buffer =
    bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? bytes.buffer
      : bytes.slice().buffer;
  try {
    // Writing gives no URI and native Save needs one, so the body is written once and copied into place.
    await t3Platform().writeCacheFileBytes(`${directory}/download`, buffer as ArrayBuffer);
    const uri = await t3Platform().copyCacheFile(`${directory}/download`, path);
    void t3Platform()
      .removeCacheFiles(`${directory}/download`)
      .catch(() => {});
    kept.set(key, { directory, path, uri, size: bytes.byteLength });
  } catch {
    void t3Platform()
      .removeCacheFiles(directory)
      .catch(() => {});
    return undefined;
  }
  let total = 0;
  for (const entry of kept.values()) total += entry.size;
  for (const oldest of kept.keys()) {
    if (total <= BUDGET_BYTES) break;
    total -= kept.get(oldest)?.size ?? 0;
    drop(oldest);
  }
  return kept.get(key)?.uri;
}
