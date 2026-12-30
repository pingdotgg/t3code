import type { T3Platform } from "app-t3platform";

type Files = Pick<
  T3Platform,
  "readDocumentFile" | "writeDocumentFile" | "readCacheFile" | "removeCacheFiles"
>;

/** Reads a documents file, moving it once from the cache directory, where earlier builds kept it. */
export async function readDocumentFileMovedFromCache(
  platform: Files,
  name: string,
): Promise<string | undefined> {
  const text = await platform.readDocumentFile(name);
  if (text !== undefined) return text;
  const cached = await platform.readCacheFile(name);
  if (cached === undefined) return undefined;
  try {
    await platform.writeDocumentFile(name, cached);
    await platform.removeCacheFiles(name);
  } catch {
    // The caller still gets the text, and the next launch tries the move again.
  }
  return cached;
}
