import { isWholeImage } from "@t3tools/shared/image";
import { memo } from "react";
import { Image } from "nitro-ui-renderer";
import { ImageLoader } from "nitro-ui-renderer/hybrids";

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

const failureListeners = new Map<string, Set<() => void>>();

/** Calls `listener` when the image of `url` cannot be shown, which Nitro's Image does not report. */
export function onImageLoadFailure(url: string, listener: () => void): () => void {
  const listeners = failureListeners.get(url) ?? new Set();
  failureListeners.set(url, listeners.add(listener));
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && failureListeners.get(url) === listeners) {
      failureListeners.delete(url);
    }
  };
}

function reportLoadFailure(url: string) {
  for (const listener of failureListeners.get(url) ?? []) listener();
}

export function imageLoaderFor(url: string): ImageLoader {
  const cached = loaders.get(url);
  if (cached !== undefined) return cached;
  if (loaders.size >= MAX_LOADERS) loaders.delete(loaders.keys().next().value!);
  const loader: ImageLoader = new ImageLoader(
    async () => {
      if (/^data:/i.test(url)) {
        const bytes = decodeDataImageUri(url);
        if (bytes === null || bytes.byteLength === 0) {
          throw new Error("Invalid data image URI");
        }
        return bytes;
      }
      let bytes: ArrayBuffer;
      try {
        bytes = await downloadImage(url);
      } catch (error) {
        reportLoadFailure(url);
        throw error;
      }
      // loadImage() decodes at full size and keeps the bitmap, so only a doubtful file takes it.
      if (failureListeners.has(url) && !isWholeImage(new Uint8Array(bytes))) {
        loader.loadImage().catch(() => reportLoadFailure(url));
      }
      return bytes;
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

/** The loader for an icon of either kind, an SVG rasterized at `pixelSize`. */
export function iconImageLoaderFor(url: string, pixelSize: number): ImageLoader {
  return isInlineSvgDataUrl(url) || /\.svg(?:$|[?#])/i.test(url)
    ? svgImageLoaderFor(url, pixelSize)
    : imageLoaderFor(url);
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
