import { drawsTiffAsPng, makeTiffPreviews } from "@t3tools/client-runtime/tiff-preview";
import { Directory, File, Paths } from "expo-file-system";
import { fetch } from "expo/fetch";
import { useEffect, useState } from "react";
import { Platform } from "react-native";

let directory: Directory | undefined;

/**
 * The URL of a PNG made from the TIFF at `url`, which Android cannot decode. `key` names the
 * file's bytes where its URL changes when it is signed again.
 */
export const tiffPreview = makeTiffPreviews({
  download: async (url) => {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Image request failed with ${response.status}`);
    return response.arrayBuffer();
  },
  store: async (png, index) => {
    if (directory === undefined) {
      directory = new Directory(Paths.cache, "tiff-previews");
      // The last run's pictures: nothing shows them any more.
      if (directory.exists) directory.delete();
      directory.create({ intermediates: true });
    }
    const file = new File(directory, `${index}.png`);
    await file.write(png);
    return file.uri;
  },
  discard: (uri) => {
    const file = new File(uri);
    if (file.exists) file.delete();
  },
});

/** The URI to draw from: the file's own, or a PNG of it where the platform cannot decode it. */
export const drawableImageUri = (uri: string, key?: string): Promise<string> =>
  drawsTiffAsPng(uri, Platform.OS) ? tiffPreview(uri, key) : Promise.resolve(uri);

type ConvertedUris = ReadonlyMap<string, string | null>;
const NONE: ConvertedUris = new Map();

/**
 * The PNG of each TIFF among `uris`, null for one that cannot be read. Read it with
 * {@linkcode drawableUri}. `key` applies to a single URI.
 */
export function useConvertedImageUris(
  uris: ReadonlyArray<string | null | undefined>,
  key?: string,
): ConvertedUris {
  const tiffs =
    Platform.OS === "android"
      ? uris.filter((uri) => typeof uri === "string" && drawsTiffAsPng(uri, "android")).join("\n")
      : "";
  const [converted, setConverted] = useState(NONE);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- downloads and converts the pictures, which is asynchronous
  useEffect(() => {
    if (tiffs === "") return;
    let live = true;
    for (const uri of tiffs.split("\n")) {
      const keep = (png: string | null) => {
        if (live) setConverted((known) => new Map(known).set(uri, png));
      };
      tiffPreview(uri, key).then(keep, () => keep(null));
    }
    return () => {
      live = false;
    };
  }, [tiffs, key]);
  return converted;
}

/** The URI to draw: undefined while a TIFF converts, null when it cannot be read. */
export const drawableUri = (converted: ConvertedUris, uri: string) =>
  drawsTiffAsPng(uri, Platform.OS) ? converted.get(uri) : uri;
