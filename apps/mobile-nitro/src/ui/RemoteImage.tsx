import { memo } from "react";
import { Image } from "react-nitro-renderer";
import { ImageLoader } from "react-nitro-renderer/hybrids";

// Nitro's Image takes no URL, only bytes or bundled images, so remote images are fetched here.
// One loader per URL: rows that scroll back in reuse it, and native code caches its decode.
const loaders = new Map<string, ImageLoader>();
const MAX_LOADERS = 300;

const layoutBySize = new Map<number, { readonly width: number; readonly height: number }>();
const styleByRadius = new Map<number, { readonly cornerRadius: number }>();

function imageLayout(size: number) {
  let layout = layoutBySize.get(size);
  if (layout === undefined) {
    layout = { width: size, height: size };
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

export function imageLoaderFor(url: string): ImageLoader {
  const cached = loaders.get(url);
  if (cached !== undefined) return cached;
  if (loaders.size >= MAX_LOADERS) loaders.delete(loaders.keys().next().value!);
  const loader = new ImageLoader(
    async () => {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`Image request failed with ${response.status}`);
      return response.arrayBuffer();
    },
    { allowCaching: true },
  );
  loaders.set(url, loader);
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
