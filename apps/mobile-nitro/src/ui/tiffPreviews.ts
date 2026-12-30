import { drawsTiffAsPng, makeTiffPreviews } from "@t3tools/client-runtime/tiff-preview";
import { Platform } from "nitro-ui-core";
import { useEffect, useState } from "react";

import { pngDataUrl } from "./dataImageUri.ts";

const tiffPreview = makeTiffPreviews({
  download: async (url) => {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Image request failed with ${response.status}`);
    return response.arrayBuffer();
  },
  store: pngDataUrl,
});

type ConvertedUrls = ReadonlyMap<string, string | null>;
const NONE: ConvertedUrls = new Map();

/**
 * For URLs given to a native view that fetches and decodes by itself: the PNG of each TIFF among
 * them, null for one that cannot be read. Read it with {@linkcode drawableImageUrl}.
 */
export function useConvertedImageUrls(urls: ReadonlyArray<string>): ConvertedUrls {
  const tiffs =
    Platform.OS === "android"
      ? urls.filter((url) => drawsTiffAsPng(url, "android")).join("\n")
      : "";
  const [converted, setConverted] = useState(NONE);
  useEffect(() => {
    if (tiffs === "") return;
    let live = true;
    for (const url of tiffs.split("\n")) {
      const keep = (png: string | null) => {
        if (live) setConverted((known) => new Map(known).set(url, png));
      };
      tiffPreview(url).then(keep, () => keep(null));
    }
    return () => {
      live = false;
    };
  }, [tiffs]);
  return converted;
}

/** The URL to draw: undefined while a TIFF converts, null when it cannot be read. */
export const drawableImageUrl = (converted: ConvertedUrls, url: string) =>
  drawsTiffAsPng(url, Platform.OS) ? converted.get(url) : url;
