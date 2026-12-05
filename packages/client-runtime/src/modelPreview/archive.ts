import JSZip from "jszip";

import { boundedZip } from "../zip/boundedZip.ts";

const MODEL_ARCHIVE_MAX_EXPANDED_BYTES = 192 * 1024 * 1024;

/**
 * Re-packs a 3MF within the archive limits as an uncompressed ZIP, which ThreeMFLoader then
 * reads on the thread that owns the DOM. Web runs this in a worker; it is pure, so it runs anywhere.
 */
export async function unpackModelArchive(
  bytes: ArrayBuffer,
  signal?: AbortSignal,
): Promise<ArrayBuffer> {
  const entries = await boundedZip(bytes, MODEL_ARCHIVE_MAX_EXPANDED_BYTES, {
    totalLimit: MODEL_ARCHIVE_MAX_EXPANDED_BYTES,
    signal,
  });
  const archive = new JSZip();
  for (const [path, entry] of entries) {
    if (!entry.directory) archive.file(path, entry.bytes, { createFolders: false });
  }
  return archive.generateAsync({ type: "arraybuffer", compression: "STORE" });
}
