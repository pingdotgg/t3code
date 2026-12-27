import { expect, it } from "vite-plus/test";

import { readDocumentFileMovedFromCache } from "./documentFile.ts";

function disk(saved: { readonly document?: string; readonly cache?: string }) {
  let { document, cache } = saved;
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
  const files = disk({ cache: "typed offline" });
  expect(await readDocumentFileMovedFromCache(files, "drafts.json")).toBe("typed offline");
  files.purgeCache();
  expect(await readDocumentFileMovedFromCache(files, "drafts.json")).toBe("typed offline");
});

it("prefers the documents file to a cached copy left behind", async () => {
  const files = disk({ document: "newer", cache: "older" });
  expect(await readDocumentFileMovedFromCache(files, "drafts.json")).toBe("newer");
});

it("still returns the cached text, and keeps it, when the move fails", async () => {
  const files = disk({ cache: "typed offline" });
  files.fill();
  expect(await readDocumentFileMovedFromCache(files, "drafts.json")).toBe("typed offline");
  expect(files.cached()).toBe("typed offline");
});
