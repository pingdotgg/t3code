import { assetImageCacheKey } from "@t3tools/client-runtime/state/asset-image-cache-key";
import type { AssetResource, EnvironmentId } from "@t3tools/contracts";
import { isRasterImagePreviewBytes } from "@t3tools/shared/mediaPreview";
import { File, FileMode } from "expo-file-system";
import { Image } from "expo-image";

/** The viewer tells a stored file's format from its bytes, which it cannot for an SVG. */
async function isRasterImage(uri: string): Promise<boolean> {
  const reader = new File(uri).open(FileMode.ReadOnly);
  try {
    return isRasterImagePreviewBytes(await reader.readBytes(16));
  } finally {
    reader.close();
  }
}

/**
 * The original that an inline image left in the image cache under `fileRevision`, as a file URI,
 * or null when it has to be downloaded. `key` names the revision that was looked up, to compare
 * with the one a later mint reports.
 */
export function cachedAssetImage(
  environmentId: EnvironmentId,
  resource: AssetResource,
  fileRevision: string | undefined,
): { readonly key: string; readonly uri: Promise<string | null> } | null {
  const key = assetImageCacheKey(environmentId, resource, fileRevision);
  if (key === undefined) return null;
  const uri = (async () => {
    const path = await Image.getCachePathAsync(key);
    if (!path) return null;
    // iOS names the file after the key, with its quotes and brackets.
    const uri = `file://${path.split("/").map(encodeURIComponent).join("/")}`;
    return (await isRasterImage(uri)) ? uri : null;
  })().catch(() => null);
  return { key, uri };
}
