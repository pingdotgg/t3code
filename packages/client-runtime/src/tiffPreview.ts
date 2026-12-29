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
 * Returns the URL of a PNG made from the TIFF at `url`, converting each file once. `key` names
 * the file's bytes where its URL changes when it is signed again. A failed file is tried again
 * the next time it is asked for.
 */
export function makeTiffPreviews(options: {
  readonly download: (url: string) => Promise<ArrayBuffer>;
  /** Keeps the PNG where the platform's image views can read it; `index` is unique per call. */
  readonly store: (png: Uint8Array<ArrayBuffer>, index: number) => Promise<string> | string;
}) {
  const previews = new Map<string, Promise<string>>();
  let stored = 0;
  return (url: string, key = url): Promise<string> => {
    const known = previews.get(key) ?? previews.get(url);
    if (known) return known;
    if (previews.size >= CAPACITY) previews.delete(previews.keys().next().value!);
    const preview = options
      .download(url)
      .then((bytes) => tiffToPng(new Uint8Array(bytes)))
      .then((png) => options.store(png, stored++));
    // Under its URL too, for a view that has only that, such as the full-screen one.
    for (const name of new Set([key, url])) previews.set(name, preview);
    preview.catch(() => {
      for (const name of [key, url]) if (previews.get(name) === preview) previews.delete(name);
    });
    return preview;
  };
}
