import {
  type FaviconColorScheme,
  resolveSvgColorScheme,
} from "@t3tools/shared/projectFaviconColorScheme";
import * as Base64 from "effect/encoding/Base64";
import { memo } from "react";
import { Image } from "nitro-ui-renderer";
import { ImageLoader } from "nitro-ui-renderer/hybrids";

import { decodeDataImageUri, decodeInlineSvgDataUrl, isInlineSvgDataUrl } from "./dataImageUri.ts";
import { rasterizeSvg } from "./uikit.ts";

// Nitro's Image takes no URL, only bytes or bundled images, so remote and data URLs are loaded here.
// One loader per URL: rows that scroll back in reuse it, and native code caches its decode.
const loaders = new Map<string, ImageLoader>();
const svgLoaders = new Map<string, ImageLoader>();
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
    { allowCaching: true },
  );
  loaders.set(url, loader);
  return loader;
}

async function readSvg(url: string): Promise<string> {
  if (isInlineSvgDataUrl(url)) {
    const svg = decodeInlineSvgDataUrl(url);
    if (svg === null || svg.trim().length === 0) {
      throw new Error("Invalid inline SVG data URI");
    }
    return svg;
  }
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Image request failed with ${response.status}`);
  return response.text();
}

function forScheme(svg: string, scheme: FaviconColorScheme | undefined) {
  return scheme === undefined || !svg.includes("<style") ? svg : resolveSvgColorScheme(svg, scheme);
}

/**
 * The full-screen viewers rasterize an SVG natively from its URL, knowing no color scheme. For
 * a file that styles itself by one, this is the file resolved for `scheme` as a data URL;
 * for any other, or one that cannot be read here, it is `url`.
 */
export async function svgViewerUrl(url: string, scheme: FaviconColorScheme): Promise<string> {
  try {
    const svg = await readSvg(url);
    const resolved = forScheme(svg, scheme);
    return resolved === svg ? url : `data:image/svg+xml;base64,${Base64.encode(resolved)}`;
  } catch {
    return url;
  }
}

/**
 * UIImage and Android BitmapFactory cannot decode SVG, so SVG sources are rasterized first.
 * The rasterizers know no color scheme: pass `scheme` for an image that may style itself by one.
 */
export function svgImageLoaderFor(
  url: string,
  options: { readonly pixelSize?: number; readonly scheme?: FaviconColorScheme } = {},
): ImageLoader {
  const { pixelSize = SVG_PIXEL_SIZE, scheme } = options;
  const key = `${pixelSize}:${scheme ?? ""}:${url}`;
  const cached = svgLoaders.get(key);
  if (cached !== undefined) return cached;
  if (svgLoaders.size >= MAX_SVG_LOADERS) svgLoaders.delete(svgLoaders.keys().next().value!);
  const loader = new ImageLoader(
    async () => rasterizeSvg(forScheme(await readSvg(url), scheme), pixelSize),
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
