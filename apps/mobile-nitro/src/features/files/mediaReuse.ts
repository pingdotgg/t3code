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
 * Mints the URL again, as each action must, and for a host media file the key its bytes are kept
 * under: its revision is the file's stat identity, so it changes whenever the bytes may have.
 */
export async function remintForReuse(source: MediaReuseSource) {
  const state = await refreshAssetUrlState(source.environmentId, source.resource);
  if (state === null) return null;
  const key =
    source.resource._tag === "media-file" && state.fileRevision !== undefined
      ? `${source.environmentId}\n${state.fileRevision}`
      : undefined;
  return { url: state.url, key };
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

export async function keptMediaBytes(key: string): Promise<Uint8Array | null> {
  const entry = touch(key);
  if (entry === undefined) return null;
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
