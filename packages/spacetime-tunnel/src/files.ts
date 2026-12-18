// oxlint-disable effecttsgo/global-fetch -- Fetches through the tunnel's stand-in fetch.
// STUB: stands in for SpacetimeDB File Storage (proposal `00XX-file-storage-api.md`) until it
// ships. Replace `makeStubTunnelFiles` with one backed by it; nothing else should change.
// What File Storage gives us, the stub's limits, and how to replace it: ../README.md.
import { tunnelDatabase } from "./protocol.ts";

/**
 * In File Storage, a U256 written in hex (`file_id` in the low 128 bits, `read_secret` in the high
 * 128). In the stub, a key into this page's blob URLs.
 */
export type FileRef = string & { readonly FileRef: unique symbol };

/** The part of File Storage's client API (`conn.files()`) that T3 uses, named after it. */
export interface TunnelFiles {
  /** Stores the file the host serves at `assetUrl`. File Storage: the host's `upload`. */
  readonly publish: (assetUrl: string) => Promise<FileRef>;
  /** A URL the page can load the file from directly. File Storage: `url`, a local operation. */
  readonly url: (fileRef: FileRef) => string;
}

// Each blob holds a whole file in memory, so the oldest go once this many are kept.
const STUB_MAX_FILES = 300;

/** STUB: keeps whole files as `blob:` URLs in this page. See ../README.md. */
export const makeStubTunnelFiles = (): TunnelFiles => {
  const blobUrls = new Map<FileRef, string>();
  let nextRef = 0;
  return {
    publish: async (assetUrl) => {
      const response = await fetch(assetUrl);
      if (!response.ok) throw new Error(`The host answered ${response.status} for a file.`);
      const fileRef = `stub-${nextRef++}` as FileRef;
      blobUrls.set(fileRef, URL.createObjectURL(await response.blob()));
      for (const [oldest, blobUrl] of blobUrls) {
        if (blobUrls.size <= STUB_MAX_FILES) break;
        blobUrls.delete(oldest);
        URL.revokeObjectURL(blobUrl);
      }
      return fileRef;
    },
    url: (fileRef) => {
      const blobUrl = blobUrls.get(fileRef);
      if (blobUrl === undefined) throw new Error(`The file ${fileRef} is no longer kept.`);
      return blobUrl;
    },
  };
};

/**
 * The URL a page should load for an asset: the asset's own URL, or for a tunnel origin's asset, the
 * file `files` stores for it.
 */
export const loadableAssetUrl = (files: TunnelFiles) => async (assetUrl: string) =>
  tunnelDatabase(new URL(assetUrl).hostname) === undefined
    ? assetUrl
    : files.url(await files.publish(assetUrl));
