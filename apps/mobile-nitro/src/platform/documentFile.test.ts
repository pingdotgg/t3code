import { expect, it } from "vite-plus/test";

import { readDocumentFileMovedFromCache } from "./documentFile.ts";

function diskWithCached(text: string) {
  let document: string | undefined;
  let cache: string | undefined = text;
  let full = false;
  return {
    fill: () => void (full = true),
    purgeCache: () => void (cache = undefined),
    cached: () => cache,
    readDocumentFile: async () => document,
    writeDocumentFile: async (_name: string, contents: string) => {
      if (full) throw new Error("disk full");
      document = contents;
    },
    readCacheFile: async () => cache,
    removeCacheFiles: async () => void (cache = undefined),
  };
}

it("keeps what an earlier build saved in the cache once the OS purges it", async () => {
  const files = diskWithCached("typed offline");
  expect(await readDocumentFileMovedFromCache(files, "drafts.json")).toBe("typed offline");
  files.purgeCache();
  expect(await readDocumentFileMovedFromCache(files, "drafts.json")).toBe("typed offline");
});

it("still returns the cached text, and keeps it, when the move fails", async () => {
  const files = diskWithCached("typed offline");
  files.fill();
  expect(await readDocumentFileMovedFromCache(files, "drafts.json")).toBe("typed offline");
  expect(files.cached()).toBe("typed offline");
});
