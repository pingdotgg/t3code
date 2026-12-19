import type { AssetResource, EnvironmentId } from "@t3tools/contracts";

export interface HostMediaSource {
  readonly environmentId: EnvironmentId;
  readonly resource: AssetResource;
}

interface HostMediaCopy {
  readonly uri: string;
  readonly bytes: number;
  readonly downloadedAt: number;
}

// The native cache drops copies after a day; stop handing one out well before that.
const COPY_MAX_AGE_MS = 12 * 60 * 60_000;

/**
 * Complete local copies of host files for Save and Share. The host authorizes every call; a copy
 * is downloaded once and reused while the host reports the same file revision.
 *
 * Resolves "unauthorized" when the host does not sign a URL, "too-large" when the file is over
 * `maxBytes` (0 for no limit), and null when the host reports no revision, so nothing can be reused.
 */
export function createHostMediaCopies(native: {
  readonly authorize: (
    source: HostMediaSource,
  ) => Promise<{ readonly url: string; readonly fileRevision?: string | undefined } | null>;
  /** Resolves the copy's file URL, or "" when the body is larger than `maxBytes`. */
  readonly download: (url: string, fileName: string, maxBytes: number) => Promise<string>;
  /** -1 when the file is no longer there: the OS can reclaim cache files at any time. */
  readonly fileSize: (uri: string) => number;
  readonly now: () => number;
}) {
  const copies = new Map<string, HostMediaCopy>();
  return async (
    source: HostMediaSource,
    fileName: string,
    maxBytes: number,
  ): Promise<HostMediaCopy | "unauthorized" | "too-large" | null> => {
    const authorized = await native.authorize(source);
    if (authorized === null) return "unauthorized";
    if (authorized.fileRevision === undefined) return null;
    const key = JSON.stringify([source.environmentId, authorized.fileRevision, fileName]);
    const kept = copies.get(key);
    if (kept !== undefined) {
      if (
        native.now() - kept.downloadedAt < COPY_MAX_AGE_MS &&
        native.fileSize(kept.uri) === kept.bytes
      ) {
        return maxBytes > 0 && kept.bytes > maxBytes ? "too-large" : kept;
      }
      copies.delete(key);
    }
    const uri = await native.download(authorized.url, fileName, maxBytes);
    if (uri === "") return "too-large";
    const copy = { uri, bytes: native.fileSize(uri), downloadedAt: native.now() };
    copies.set(key, copy);
    return copy;
  };
}
