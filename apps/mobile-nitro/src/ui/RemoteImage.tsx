import { memo } from "react";
import { Image } from "nitro-ui-renderer";
import { ImageLoader } from "nitro-ui-renderer/hybrids";

import { t3Platform } from "../platform/native.ts";
import { decodeDataImageUri, decodeInlineSvgDataUrl, isInlineSvgDataUrl } from "./dataImageUri.ts";
import { rasterizeSvg } from "./uikit.ts";

// Nitro's Image takes no URL, only bytes or bundled images, so remote and data URLs are loaded here.
// One loader per URL: rows that scroll back in reuse it, and native code caches its decode.
interface PendingSvgRevalidation {
  readonly url: string;
  readonly cachedSvg: string;
  readonly pixelSize: number;
}

const loaders = new Map<string, ImageLoader>();
const svgLoaders = new Map<string, ImageLoader>();
const svgTextInFlight = new Map<string, Promise<string>>();
const svgDiskRevalidated = new Set<string>();
const svgDiskRevalidationPending = new Map<string, PendingSvgRevalidation>();
const ICO_URL =
  /^data:image\/(?:x-icon|vnd\.microsoft\.icon|ico)[;,]|^https?:[^?#]*\.ico(?:$|[?#])/i;
const MAX_LOADERS = 300;
const MAX_SVG_LOADERS = 100;
// Enough for a full-width inline embed at 3x without blowing memory.
const SVG_PIXEL_SIZE = 960;

export interface SvgImageLoaderOptions {
  /** Cache public remote SVG text in the app cache dir so cold restarts avoid a network fetch. */
  readonly diskCache?: boolean;
}

/** Deterministic 64-bit FNV-1a hex path under the app cache directory for a public SVG URL. */
function svgDiskCachePath(url: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < url.length; i += 1) {
    const c = url.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ ((c + i) & 0xff), 0x01000193);
  }
  const hex = `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
  return `svg-icons/${hex}.svg`;
}

function fetchSvgText(url: string): Promise<string> {
  const existing = svgTextInFlight.get(url);
  if (existing !== undefined) return existing;
  const request = fetch(url)
    .then(async (response) => {
      if (!response.ok) throw new Error(`Image request failed with ${response.status}`);
      const svg = await response.text();
      if (svg.trim().length === 0) throw new Error("Empty SVG response");
      return svg;
    })
    .finally(() => {
      svgTextInFlight.delete(url);
    });
  svgTextInFlight.set(url, request);
  return request;
}

async function readCachedSvg(path: string): Promise<string | undefined> {
  try {
    const cached = await t3Platform().readCacheFile(path);
    return cached && cached.trim().length > 0 ? cached : undefined;
  } catch {
    return undefined;
  }
}

function hasDiskSvgLoaderForUrl(url: string): boolean {
  for (const entryKey of svgLoaders.keys()) {
    if (!entryKey.startsWith("disk:")) continue;
    const urlStart = entryKey.indexOf(":", 5);
    if (urlStart !== -1 && entryKey.slice(urlStart + 1) === url) return true;
  }
  return false;
}

function markSvgDiskRevalidated(cachePath: string): void {
  svgDiskRevalidated.delete(cachePath);
  if (svgDiskRevalidated.size >= MAX_SVG_LOADERS) {
    svgDiskRevalidated.delete(svgDiskRevalidated.values().next().value!);
  }
  svgDiskRevalidated.add(cachePath);
}

function recordPendingSvgRevalidation(cachePath: string, entry: PendingSvgRevalidation): void {
  if (!hasDiskSvgLoaderForUrl(entry.url)) return;
  svgDiskRevalidationPending.delete(cachePath);
  if (svgDiskRevalidationPending.size >= MAX_SVG_LOADERS) {
    svgDiskRevalidationPending.delete(svgDiskRevalidationPending.keys().next().value!);
  }
  svgDiskRevalidationPending.set(cachePath, entry);
}

/**
 * Stale-while-revalidate for persistent SVGs at mutable URLs (e.g. `/registry/v1/latest/*.svg`).
 * Runs at most once per cache path per app session without blocking the immediate cached decode.
 */
function scheduleSvgDiskRevalidation(
  url: string,
  cachePath: string,
  cachedSvg: string,
  pixelSize: number,
): void {
  if (svgDiskRevalidated.has(cachePath)) return;
  markSvgDiskRevalidated(cachePath);
  svgDiskRevalidationPending.delete(cachePath);
  void (async () => {
    try {
      const freshSvg = await fetchSvgText(url);
      if (freshSvg === cachedSvg) return;
      // Validate and rasterize in memory before persisting so a bad upstream response never
      // replaces a good cached icon, and in-memory refresh stays independent of disk-write success.
      const freshPng = await rasterizeSvg(freshSvg, pixelSize);
      void t3Platform()
        .writeCacheFile(cachePath, freshSvg)
        .catch(() => undefined);
      const targets: Array<{
        readonly key: string;
        readonly existing: ImageLoader;
        readonly targetPixelSize: number;
      }> = [];
      for (const [entryKey, existing] of svgLoaders.entries()) {
        if (!entryKey.startsWith("disk:")) continue;
        const urlStart = entryKey.indexOf(":", 5);
        if (urlStart === -1 || entryKey.slice(urlStart + 1) !== url) continue;
        const targetPixelSize = Number(entryKey.slice(5, urlStart));
        if (Number.isFinite(targetPixelSize) && targetPixelSize > 0) {
          targets.push({ key: entryKey, existing, targetPixelSize });
        }
      }
      let allWarmed = true;
      await Promise.all(
        targets.map(async ({ key, existing, targetPixelSize }) => {
          const replacement = new ImageLoader(
            async () =>
              targetPixelSize === pixelSize ? freshPng : rasterizeSvg(freshSvg, targetPixelSize),
            { allowCaching: true },
          );
          try {
            await replacement.loadImage();
          } catch {
            allWarmed = false;
            return;
          }
          // Retain the ready loader until its replacement is warm, then swap in place.
          if (svgLoaders.get(key) === existing) {
            svgLoaders.set(key, replacement);
          }
        }),
      );
      if (!allWarmed) {
        svgDiskRevalidated.delete(cachePath);
        recordPendingSvgRevalidation(cachePath, { url, cachedSvg, pixelSize });
      }
    } catch {
      svgDiskRevalidated.delete(cachePath);
      recordPendingSvgRevalidation(cachePath, { url, cachedSvg, pixelSize });
    }
  })();
}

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

/** UIImage and Android BitmapFactory cannot decode SVG, so SVG sources are rasterized first. */
export function svgImageLoaderFor(
  url: string,
  pixelSize = SVG_PIXEL_SIZE,
  options?: SvgImageLoaderOptions,
): ImageLoader {
  const diskCache = options?.diskCache === true && !isInlineSvgDataUrl(url);
  const key = `${diskCache ? "disk:" : ""}${pixelSize}:${url}`;
  const cached = svgLoaders.get(key);
  if (cached !== undefined) {
    // Refresh LRU order so frequently used icons (e.g. ACP providers) aren't evicted by thread SVGs.
    svgLoaders.delete(key);
    svgLoaders.set(key, cached);
    if (diskCache) {
      const cachePath = svgDiskCachePath(url);
      const pending = svgDiskRevalidationPending.get(cachePath);
      if (pending !== undefined) {
        scheduleSvgDiskRevalidation(pending.url, cachePath, pending.cachedSvg, pending.pixelSize);
      }
    }
    return cached;
  }
  if (svgLoaders.size >= MAX_SVG_LOADERS) {
    const evictedKey = svgLoaders.keys().next().value!;
    svgLoaders.delete(evictedKey);
    if (evictedKey.startsWith("disk:")) {
      const urlStart = evictedKey.indexOf(":", 5);
      if (urlStart !== -1) {
        const evictedUrl = evictedKey.slice(urlStart + 1);
        if (!hasDiskSvgLoaderForUrl(evictedUrl)) {
          svgDiskRevalidationPending.delete(svgDiskCachePath(evictedUrl));
        }
      }
    }
  }
  const loader = new ImageLoader(
    async () => {
      if (isInlineSvgDataUrl(url)) {
        const svg = decodeInlineSvgDataUrl(url);
        if (svg === null || svg.trim().length === 0) {
          throw new Error("Invalid inline SVG data URI");
        }
        return rasterizeSvg(svg, pixelSize);
      }
      if (diskCache) {
        const cachePath = svgDiskCachePath(url);
        const cachedSvg = await readCachedSvg(cachePath);
        if (cachedSvg !== undefined) {
          try {
            const png = await rasterizeSvg(cachedSvg, pixelSize);
            scheduleSvgDiskRevalidation(url, cachePath, cachedSvg, pixelSize);
            return png;
          } catch {
            await t3Platform()
              .removeCacheFiles(cachePath)
              .catch(() => undefined);
          }
        }
        const svg = await fetchSvgText(url);
        const png = await rasterizeSvg(svg, pixelSize);
        markSvgDiskRevalidated(cachePath);
        svgDiskRevalidationPending.delete(cachePath);
        void t3Platform()
          .writeCacheFile(cachePath, svg)
          .catch(() => undefined);
        return png;
      }
      return rasterizeSvg(await fetchSvgText(url), pixelSize);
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
