// Adapted from opencode (MIT). Copyright (c) 2025 opencode. See LICENSE.opencode.
import type { ImageResolver } from "@betteroffice/docx/layout/render";
import type { YrsMediaSource } from "@betteroffice/docx/yrs";
import { officeImageBitmap } from "./image-bitmap";
import {
  intrinsicTileScale,
  type VectorBitmap,
  type VectorRequest,
  type VectorSize,
} from "./vector-pictures";

/** An embedded image's source, which names a part of the package the session reads. */
const mediaToken = /^media:(0|[1-9]\d*)$/u;

const intrinsicPrefix = "intrinsic:";

/** The source a tiled fill draws from: tiles repeat at the bitmap's own size, so an SVG keeps one at its own size. */
export function intrinsicSource(source: string) {
  return `${intrinsicPrefix}${source}`;
}

/** How many bytes of decoded images stay for repaints; the least recently drawn go first past it. */
const budget = 256 * 1024 * 1024;

type Size = VectorSize;

type Decoded = {
  image: Promise<CanvasImageSource | null>;
  /** The decoded image once it is one; the shared placeholder is never closed. */
  bitmap: ImageBitmap | undefined;
  /**
   * An SVG picture, which the window rasterizes into `bitmap` (sized) or `intrinsic` (tiled); `failed` and
   * `intrinsicFailed` once that variant could not be rasterized and has no bitmap to fall back on.
   */
  vector:
    | {
        readonly blob: Blob;
        failed: boolean;
        intrinsic: ImageBitmap | undefined;
        intrinsicSize: Size | undefined;
        intrinsicFailed: boolean;
      }
    | undefined;
};

/**
 * Resolves the display list's images in a worker: `media:{n}` sources decode from the session's bytes, `data:` and
 * `blob:` ones in place, and nothing else, so painting never makes a request. Undecodable parts paint a grey box. SVG
 * pictures, which the engine converts WMF and EMF ones to, need the window: `vectors` lists them, `provide` takes them.
 */
export function createBitmapImageResolver(media: (token: string) => YrsMediaSource | null) {
  const cache = new Map<string, Decoded>();
  const placeholder = greyBox();
  // The SVG pictures the paint since the last `vectors` drew.
  const drawn = new Set<string>();

  const decode = (source: string, entry: Decoded): Promise<CanvasImageSource | null> => {
    const token = mediaToken.test(source);
    const found = token ? media(source) : undefined;

    if (token && !found) return Promise.resolve(placeholder);

    const blob = found
      ? Promise.resolve(new Blob([new Uint8Array(found.bytes)], { type: found.mimeType }))
      : fetch(source).then((response) => response.blob());

    return blob.then((decoded) => {
      if (decoded.type === "image/svg+xml") {
        entry.vector = {
          blob: decoded,
          failed: false,
          intrinsic: undefined,
          intrinsicSize: undefined,
          intrinsicFailed: false,
        };

        return null;
      }

      return officeImageBitmap(decoded).then(
        (bitmap): CanvasImageSource => bitmap,
        () => (token ? placeholder : null),
      );
    });
  };

  const resolve: ImageResolver = (key) => {
    const intrinsic = key.startsWith(intrinsicPrefix);
    const source = intrinsic ? key.slice(intrinsicPrefix.length) : key;

    if (!mediaToken.test(source) && !source.startsWith("blob:") && !source.startsWith("data:"))
      return null;

    const cached = cache.get(source);

    if (cached) {
      // Map order is drawing order: the least recently drawn come first.
      cache.delete(source);
      cache.set(source, cached);

      if (cached.vector) {
        drawn.add(key);

        const bitmap = intrinsic ? cached.vector.intrinsic : cached.bitmap;
        const failed = intrinsic ? cached.vector.intrinsicFailed : cached.vector.failed;

        return Promise.resolve(bitmap ?? (failed ? placeholder : null));
      }

      return cached.image;
    }

    const entry: Decoded = { image: Promise.resolve(null), bitmap: undefined, vector: undefined };

    entry.image = decode(source, entry).then((decoded) => {
      if (decoded instanceof ImageBitmap) entry.bitmap = decoded;

      if (entry.vector) drawn.add(key);

      return decoded;
    });
    cache.set(source, entry);

    return entry.image;
  };

  return {
    resolve,
    /**
     * The SVG pictures the paints since the last call drew without a bitmap, or with one smaller than `sizes` asks, at
     * the size to rasterize them; a picture absent from `sizes`, or drawn as a tile, rasterizes at its own size.
     */
    vectors(sizes: ReadonlyMap<string, Size>): VectorRequest[] {
      const requests = [...drawn].flatMap<VectorRequest>((key) => {
        const intrinsic = key.startsWith(intrinsicPrefix);
        const source = intrinsic ? key.slice(intrinsicPrefix.length) : key;
        const entry = cache.get(source);
        const size = sizes.get(source);

        if (!entry?.vector) return [];

        if (intrinsic)
          return entry.vector.intrinsic || entry.vector.intrinsicFailed
            ? []
            : [{ asset: key, blob: entry.vector.blob, size: undefined }];

        if (entry.vector.failed || (entry.bitmap && (!size || covers(entry.bitmap, size))))
          return [];

        return [{ asset: source, blob: entry.vector.blob, size }];
      });

      drawn.clear();

      return requests;
    },
    /** Keeps the window's rasterized SVG pictures in place of coarser ones. */
    provide(bitmaps: readonly VectorBitmap[]) {
      for (const { asset, bitmap, size } of bitmaps) {
        const intrinsic = asset.startsWith(intrinsicPrefix);
        const source = intrinsic ? asset.slice(intrinsicPrefix.length) : asset;
        const entry = cache.get(source);

        if (!entry?.vector) {
          bitmap?.close();
          continue;
        }

        if (!bitmap) {
          if (intrinsic) entry.vector.intrinsicFailed = true;
          else entry.vector.failed = !entry.bitmap;
          continue;
        }

        if (intrinsic) {
          if (entry.vector.intrinsic) {
            bitmap.close();
            continue;
          }

          entry.vector.intrinsic = bitmap;
          entry.vector.intrinsicSize = size;
          continue;
        }

        if (entry.bitmap && covers(entry.bitmap, bitmap)) {
          bitmap.close();
          continue;
        }

        entry.bitmap?.close();
        entry.bitmap = bitmap;
      }
    },
    /** Restores intrinsic tile dimensions when an SVG tile bitmap was capped at `maxImageSide`. */
    tileScale(key: string) {
      const source = key.startsWith(intrinsicPrefix) ? key.slice(intrinsicPrefix.length) : key;
      const vector = cache.get(source)?.vector;

      return intrinsicTileScale(vector?.intrinsicSize, vector?.intrinsic);
    },
    /** Closes the least recently drawn images past the budget. Call it between paints, never during one. */
    trim() {
      const size = (entry: Decoded) =>
        bitmapBytes(entry.bitmap) + bitmapBytes(entry.vector?.intrinsic);

      [...cache].reduce(
        (total, [source, entry]) => {
          if (total <= budget || (!entry.bitmap && !entry.vector?.intrinsic)) return total;

          const freed = size(entry);

          entry.bitmap?.close();
          entry.vector?.intrinsic?.close();
          cache.delete(source);

          return total - freed;
        },
        [...cache.values()].reduce((total, entry) => total + size(entry), 0),
      );
    },
  };
}

function bitmapBytes(bitmap: ImageBitmap | undefined) {
  return bitmap ? bitmap.width * bitmap.height * 4 : 0;
}

function covers(bitmap: Size, size: Size) {
  return bitmap.width >= size.width && bitmap.height >= size.height;
}

/** The grey box a missing image paints: one pixel the painter stretches over the image's place. */
function greyBox() {
  const canvas = new OffscreenCanvas(1, 1);
  const context = canvas.getContext("2d");

  if (!context) return null;

  context.fillStyle = "#e6e6e6";
  context.fillRect(0, 0, 1, 1);

  return canvas;
}
