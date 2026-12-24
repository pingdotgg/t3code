import { memo } from "react";
import { Image } from "nitro-ui-renderer";
import { ImageLoader } from "nitro-ui-renderer/hybrids";

import { t3Platform } from "../platform/native.ts";
import { decodeDataImageUri, decodeInlineSvgDataUrl, isInlineSvgDataUrl } from "./dataImageUri.ts";
import { loadSavedSvg } from "./savedSvg.ts";
import { rasterizeSvg } from "./uikit.ts";

// Nitro's Image takes no URL, only bytes or bundled images, so remote and data URLs are loaded here.
// One loader per URL: rows that scroll back in reuse it, and native code caches its decode.
const loaders = new Map<string, ImageLoader>();
const svgLoaders = new Map<string, ImageLoader>();
const savedSvgLoaders = new Map<string, ImageLoader>();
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

/** UIImage and Android BitmapFactory cannot decode SVG, so SVG sources are rasterized first. */
export function svgImageLoaderFor(url: string, pixelSize = SVG_PIXEL_SIZE): ImageLoader {
  const key = `${pixelSize}:${url}`;
  const cached = svgLoaders.get(key);
  if (cached !== undefined) return cached;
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
      const response = await fetch(url);
      if (!response.ok) throw new Error(`Image request failed with ${response.status}`);
      return rasterizeSvg(await response.text(), pixelSize);
    },
    { allowCaching: true },
  );
  svgLoaders.set(key, loader);
  return loader;
}

/**
 * An SVG icon from a public URL, kept as a file in the cache folder: one loader for every view of
 * it, which draws the saved copy before the network answers. Not for a private image.
 */
export function savedSvgIconLoaderFor(url: string, pixelSize: number): ImageLoader {
  const cached = savedSvgLoaders.get(url);
  if (cached !== undefined) return cached;
  if (savedSvgLoaders.size >= MAX_SVG_LOADERS) {
    savedSvgLoaders.delete(savedSvgLoaders.keys().next().value!);
  }
  const path = `svg-icons/${encodeURIComponent(url)}`;
  const loader = new ImageLoader(
    () =>
      loadSavedSvg({
        read: () => t3Platform().readCacheFile(path),
        write: (svg) => t3Platform().writeCacheFile(path, svg),
        download: async () => {
          const response = await fetch(url);
          if (!response.ok) throw new Error(`Image request failed with ${response.status}`);
          const svg = await response.text();
          // A captive portal answers 200 with its own page, which must not replace the icon.
          if (!svg.includes("<svg")) throw new Error("Image response was not an SVG");
          return svg;
        },
        rasterize: (svg) => rasterizeSvg(svg, pixelSize),
      }),
    { allowCaching: true },
  );
  savedSvgLoaders.set(url, loader);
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
