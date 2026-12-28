import { retryImageLoad } from "@t3tools/client-runtime/state/image-load-retry";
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

/** Nothing asks a loader again after it fails, so a dropped connection is retried here. */
async function download<A>(url: string, read: (response: Response) => Promise<A>): Promise<A> {
  const result = await retryImageLoad(async () => {
    const response = await fetch(url);
    // The host answered, so asking again would not help.
    return response.ok
      ? { ok: true as const, body: await read(response) }
      : { ok: false as const, status: response.status };
  });
  if (!result.ok) throw new Error(`Image request failed with ${result.status}`);
  return result.body;
}

export const downloadImage = (url: string): Promise<ArrayBuffer> =>
  download(url, (response) => response.arrayBuffer());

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
      return rasterizeSvg(await download(url, (response) => response.text()), pixelSize);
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
