import { expect, it, vi } from "vite-plus/test";

vi.mock("../platform/native.ts", () => ({
  t3Platform: () => ({
    readCacheFile: async () => undefined,
    writeCacheFile: async () => {},
  }),
}));

const { clearComposerDraft, readComposerDraft, restoreComposerDraft, setComposerDraftText } =
  await import("./composerDrafts.ts");

it("keeps text typed while a send was pending when that send fails", () => {
  const key = "env:thread";
  setComposerDraftText(key, "first message");
  clearComposerDraft(key);
  setComposerDraftText(key, "new unsent draft");

  restoreComposerDraft(key, "first message", []);

  expect(readComposerDraft(key).text).toContain("new unsent draft");
  expect(readComposerDraft(key).text).toContain("first message");
});
