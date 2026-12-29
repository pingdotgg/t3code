import { mediaMimeType } from "@t3tools/shared/mediaPreview";
import { isTiff, tiffToPng } from "@t3tools/shared/tiffPng";

const CAPACITY = 24;

/**
 * Android has no TIFF decoder, so its clients draw a PNG made from the file's bytes. Saving and
 * sharing keep the file's own URL.
 */
export const drawsTiffAsPng = (url: string, platform: string) =>
  platform === "android" && mediaMimeType(url) === "image/tiff";

/** Bytes an Android image view can decode: a TIFF becomes a PNG, anything else stays as it is. */
export async function androidDrawableImageBytes(bytes: ArrayBuffer): Promise<ArrayBuffer> {
  const file = new Uint8Array(bytes);
  return isTiff(file) ? (await tiffToPng(file)).buffer : bytes;
}

/**
 * Returns the URL to draw the picture at `url` from: a PNG made from it when its bytes are a
 * TIFF, converting each file once, and `url` itself when the server sent another format under a
 * TIFF name. `key` names the file's bytes where its URL changes when it is signed again. A failed
 * file is tried again the next time it is asked for.
 */
export function makeTiffPreviews(options: {
  readonly download: (url: string) => Promise<ArrayBuffer>;
  /** Keeps the PNG where the platform's image views can read it; `index` is unique per call. */
  readonly store: (png: Uint8Array<ArrayBuffer>, index: number) => Promise<string> | string;
  /** Frees what `store` kept for a picture that left the cache. */
  readonly discard?: (stored: string) => void;
}) {
  // Null for bytes that are no TIFF: those draw from the URL of whoever asks, which may be newer.
  const previews = new Map<string, Promise<string | null>>();
  const finished = new Map<Promise<string | null>, string | null>();
  let stored = 0;
  const forget = (name: string, preview: Promise<string | null>) => {
    previews.delete(name);
    // A picture is named by its key and its URL; it goes with the last of them.
    if ([...previews.values()].includes(preview)) return;
    const drawn = finished.get(preview);
    finished.delete(preview);
    if (drawn) options.discard?.(drawn);
  };
  return async (url: string, key = url): Promise<string> => {
    const known = previews.get(key) ?? previews.get(url);
    if (known) return (await known) ?? url;
    // Oldest first, and only finished ones: a caller still waiting is about to draw its picture.
    for (const [name, old] of previews) {
      if (previews.size + 2 <= CAPACITY) break;
      if (finished.has(old)) forget(name, old);
    }
    const preview: Promise<string | null> = options.download(url).then(async (bytes) => {
      const file = new Uint8Array(bytes);
      const drawn = isTiff(file) ? await options.store(await tiffToPng(file), stored++) : null;
      finished.set(preview, drawn);
      return drawn;
    });
    // Under its URL too, for a view that has only that, such as the full-screen one.
    for (const name of new Set([key, url])) previews.set(name, preview);
    preview.catch(() => {
      for (const name of [key, url]) if (previews.get(name) === preview) previews.delete(name);
    });
    return (await preview) ?? url;
  };
}
