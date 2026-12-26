import { assetImageCacheKey } from "@t3tools/client-runtime/state/asset-image-cache-key";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { File, FileMode } from "expo-file-system";
import { Image } from "expo-image";

/** An SVG without an extension is known only by its response's type, which a stored file lacks. */
async function isKnownImage(uri: string): Promise<boolean> {
  const reader = new File(uri).open(FileMode.ReadOnly);
  try {
    return imageMimeTypeFromBytes(new Uint8Array(await reader.readBytes(16))) !== null;
  } finally {
    reader.close();
  }
}

/** The original that an inline image already downloaded, or null when it has to be downloaded. */
export async function cachedAssetImageUri(
  environmentId: EnvironmentId,
  resource: AssetResource,
  fileRevision: string | undefined,
): Promise<string | null> {
  const key = assetImageCacheKey(environmentId, resource, fileRevision);
  if (key === undefined) return null;
  try {
    const path = await Image.getCachePathAsync(key);
    if (!path) return null;
    // iOS names the file after the key, with its quotes and brackets.
    const uri = `file://${path.split("/").map(encodeURIComponent).join("/")}`;
    return (await isKnownImage(uri)) ? uri : null;
  } catch {
    return null;
  }
}
