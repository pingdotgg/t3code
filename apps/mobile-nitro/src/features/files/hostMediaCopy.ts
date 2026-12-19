import type { AssetResource, EnvironmentId } from "@t3tools/contracts";

export interface HostMediaSource {
  readonly environmentId: EnvironmentId;
  readonly resource: AssetResource;
}

export interface HostMediaCopy {
  /** The cache directory that holds only this copy. */
  readonly directory: string;
  /** The copy's cache path, for reading its bytes. */
  readonly path: string;
  /** The copy's file URL, for native code that takes one. */
  readonly uri: string;
  readonly bytes: number;
}

const KEPT_COPIES_MAX_BYTES = 256 * 1024 * 1024;

/**
 * Complete local copies of host files for Save and Share. The host authorizes every call; a copy
 * is downloaded once and reused while the host reports the same file revision.
 *
 * Resolves "unavailable" when the host does not sign a URL, "too-large" when the file is over the
 * download's size limit, and null when the host reports no revision, so nothing can be reused.
 */
export function createHostMediaCopies(native: {
  readonly authorize: (
    source: HostMediaSource,
  ) => Promise<{ readonly url: string; readonly fileRevision?: string | undefined } | null>;
  /** Resolves null when the body is larger than the copies may be. */
  readonly download: (url: string, fileName: string) => Promise<HostMediaCopy | null>;
  /** False once the OS has reclaimed the cache directory, which it can do at any time. */
  readonly exists: (directory: string) => Promise<boolean>;
  readonly remove: (directory: string) => void;
}) {
  // Least recently used first.
  const copies = new Map<string, HostMediaCopy>();
  return async (
    source: HostMediaSource,
    fileName: string,
  ): Promise<HostMediaCopy | "unavailable" | "too-large" | null> => {
    const authorized = await native.authorize(source);
    if (authorized === null) return "unavailable";
    if (authorized.fileRevision === undefined) return null;
    const key = JSON.stringify([source.environmentId, authorized.fileRevision, fileName]);
    const kept = copies.get(key);
    if (kept !== undefined) {
      copies.delete(key);
      if (await native.exists(kept.directory)) {
        copies.set(key, kept);
        return kept;
      }
    }
    const copy = await native.download(authorized.url, fileName);
    if (copy === null) return "too-large";
    const replaced = copies.get(key);
    if (replaced !== undefined) native.remove(replaced.directory);
    copies.delete(key);
    copies.set(key, copy);
    let total = 0;
    for (const entry of copies.values()) total += entry.bytes;
    for (const [oldKey, old] of copies) {
      if (total <= KEPT_COPIES_MAX_BYTES || old === copy) break;
      copies.delete(oldKey);
      total -= old.bytes;
      native.remove(old.directory);
    }
    return copy;
  };
}
