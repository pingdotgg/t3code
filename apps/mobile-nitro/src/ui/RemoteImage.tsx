import { memo } from "react";
import { Image } from "nitro-ui-renderer";
import { ImageLoader } from "nitro-ui-renderer/hybrids";

import { t3Platform } from "../platform/native.ts";
import { decodeDataImageUri, decodeInlineSvgDataUrl, isInlineSvgDataUrl } from "./dataImageUri.ts";
import { rasterizeSvg } from "./uikit.ts";

// Nitro's Image takes no URL, only bytes or bundled images, so remote and data URLs are loaded here.
// One loader per URL: rows that scroll back in reuse it, and native code caches its decode.
const loaders = new Map<string, ImageLoader>();
const svgLoaders = new Map<string, ImageLoader>();
const ICO_URL =
  /^data:image\/(?:x-icon|vnd\.microsoft\.icon|ico)[;,]|^https?:[^?#]*\.ico(?:$|[?#])/i;
const MAX_LOADERS = 300;
const MAX_SVG_LOADERS = 100;
// Enough for a full-width inline embed at 3x without blowing memory.
const SVG_PIXEL_SIZE = 960;

const layoutBySize = new Map<
  number,
  { readonly width: number; readonly height: number; readonly overflow: "hidden" }
>();
const styleByRadius = new Map<number, { readonly cornerRadius: number }>();

function imageLayout(size: number) {
  let layout = layoutBySize.get(size);
  if (layout === undefined) {
    layout = { width: size, height: size, overflow: "hidden" };
    layoutBySize.set(size, layout);
  }
  return layout;
}

function imageStyle(radius: number) {
  let style = styleByRadius.get(radius);
  if (style === undefined) {
    style = { cornerRadius: radius };
    styleByRadius.set(radius, style);
  }
  return style;
}

export async function downloadImage(url: string): Promise<ArrayBuffer> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Image request failed with ${response.status}`);
  return response.arrayBuffer();
}

export function imageLoaderFor(url: string): ImageLoader {
  const cached = loaders.get(url);
  if (cached !== undefined) return cached;
  if (loaders.size >= MAX_LOADERS) loaders.delete(loaders.keys().next().value!);
  const loader = new ImageLoader(
    async () => {
      if (/^data:/i.test(url)) {
        const bytes = decodeDataImageUri(url);
        if (bytes === null || bytes.byteLength === 0) {
          throw new Error("Invalid data image URI");
        }
        return bytes;
      }
      return downloadImage(url);
    },
    // iOS can't prepare a palette .ico off the main thread, and the loader then fails; it does draw.
    { allowCaching: true, decodeOnLoad: !ICO_URL.test(url) },
  );
  loaders.set(url, loader);
  return loader;
}

async function fetchSvg(url: string): Promise<string> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Image request failed with ${response.status}`);
  return response.text();
}

const SAVED_SVG_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** Draws the saved copy at once. The URLs are mutable, so an old copy is replaced for the next launch. */
async function rasterizeSavedSvg(url: string, pixelSize: number): Promise<ArrayBuffer> {
  const path = `svg-icons/${url.replace(/[^a-zA-Z0-9.-]/g, "_")}`;
  // Rasterized before it is saved, so a broken response never replaces a good copy.
  const save = async (svg: string) => {
    const png = await rasterizeSvg(svg, pixelSize);
    void t3Platform()
      .writeCacheFile(path, `${Date.now()}\n${svg}`)
      .catch(() => undefined);
    return png;
  };
  const saved = await t3Platform()
    .readCacheFile(path)
    .catch(() => undefined);
  if (saved !== undefined) {
    try {
      const lineEnd = saved.indexOf("\n");
      const png = await rasterizeSvg(saved.slice(lineEnd + 1), pixelSize);
      if (Date.now() - Number(saved.slice(0, lineEnd)) > SAVED_SVG_MAX_AGE_MS) {
        void fetchSvg(url)
          .then(save)
          .catch(() => undefined);
      }
      return png;
    } catch {
      // An unreadable copy is downloaded again.
    }
  }
  return save(await fetchSvg(url));
}

/**
 * UIImage and Android BitmapFactory cannot decode SVG, so SVG sources are rasterized first.
 * `saved` keeps the SVG in the app's cache folder: only for public images, never thread content.
 */
export function svgImageLoaderFor(
  url: string,
  pixelSize = SVG_PIXEL_SIZE,
  options?: { readonly saved: boolean },
): ImageLoader {
  const key = `${pixelSize}:${url}`;
  const cached = svgLoaders.get(key);
  if (cached !== undefined) {
    // Most recently used last, so a thread full of SVGs does not evict the provider icons.
    svgLoaders.delete(key);
    svgLoaders.set(key, cached);
    return cached;
  }
  if (svgLoaders.size >= MAX_SVG_LOADERS) svgLoaders.delete(svgLoaders.keys().next().value!);
  const loader = new ImageLoader(
    async () => {
      if (isInlineSvgDataUrl(url)) {
        const svg = decodeInlineSvgDataUrl(url);
        if (svg === null || svg.trim().length === 0) {
          throw new Error("Invalid inline SVG data URI");
        }
        return rasterizeSvg(svg, pixelSize);
      }
      if (options?.saved) return rasterizeSavedSvg(url, pixelSize);
      return rasterizeSvg(await fetchSvg(url), pixelSize);
    },
    { allowCaching: true },
  );
  svgLoaders.set(key, loader);
  return loader;
}

/** A remote image, e.g. an avatar, as a round square of `size`. */
export const RemoteImage = memo(function RemoteImage(props: {
  readonly url: string;
  readonly size: number;
  readonly cornerRadius?: number;
}) {
  return (
    <Image
      image={imageLoaderFor(props.url)}
      resizeMode="cover"
      layout={imageLayout(props.size)}
      style={imageStyle(props.cornerRadius ?? props.size / 2)}
    />
  );
});
