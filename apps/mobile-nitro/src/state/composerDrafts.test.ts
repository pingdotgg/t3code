import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  formatComposerContextReference,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const platform = vi.hoisted(() => ({
  readCacheFile: async (_path: string): Promise<string | undefined> => undefined,
  writeCacheFile: async (_path: string, _contents: string) => {},
}));
vi.mock("../platform/native.ts", () => ({ t3Platform: () => platform }));
vi.mock("./registry.ts", () => ({ appAtomRegistry: AtomRegistry.make() }));

const {
  addComposerDraftRecord,
  clearComposerDraft,
  composerDraftContext,
  readComposerDraft,
  restoreComposerDraft,
  setComposerDraftText,
} = await import("./composerDrafts.ts");

const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };

it("sends the renamed thread's record for a chip written before the rename", () => {
  const before = threadContextRecord(ref, "Old title");
  addComposerDraftRecord("renamed", before);
  const text = `see ${formatComposerContextReference(before)}`;

  const after = threadContextRecord(ref, "New title");
  addComposerDraftRecord("renamed", after);

  expect(composerDraftContext("renamed", text)).toEqual([after]);
});

it("does not send a record whose chip sits inside a fenced code block", () => {
  const record = threadContextRecord(ref, "Title");
  addComposerDraftRecord("fenced", record);
  const text = `\`\`\`\n${formatComposerContextReference(record)}\n\`\`\``;

  expect(composerDraftContext("fenced", text)).toEqual([]);
});

it("keeps the follow-up typed while a failed send was pending", () => {
  setComposerDraftText("pending", "Check the build");
  clearComposerDraft("pending");
  setComposerDraftText("pending", "Also check the logs");

  restoreComposerDraft("pending", "Check the build", []);

  expect(readComposerDraft("pending").text).toBe("Check the build\n\nAlso check the logs");
});

it("keeps other threads' saved drafts when the first read of the file fails", async () => {
  const record = threadContextRecord(ref, "Title");
  const saved = JSON.stringify({
    version: 1,
    drafts: { A: { text: "draft A", context: { version: 1, records: [record] } } },
  });
  const reads = vi
    .spyOn(platform, "readCacheFile")
    .mockRejectedValueOnce(new Error("read failed"))
    .mockResolvedValue(saved);
  const written: Array<Record<string, unknown>> = [];
  const writes = vi
    .spyOn(platform, "writeCacheFile")
    .mockImplementation(async (_path, contents) => {
      written.push(JSON.parse(contents).drafts);
    });
  vi.useFakeTimers();
  try {
    vi.resetModules();
    const fresh = await import("./composerDrafts.ts");

    fresh.setComposerDraftText("B", "draft B");
    await vi.runAllTimersAsync();
    fresh.setComposerDraftText("B", "draft B, edited");
    await vi.runAllTimersAsync();

    for (const drafts of written) expect(drafts).toHaveProperty("A");
    expect(written.at(-1)).toEqual({
      A: { text: "draft A", context: { version: 1, records: [record] } },
      B: { text: "draft B, edited" },
    });
  } finally {
    vi.useRealTimers();
    reads.mockRestore();
    writes.mockRestore();
  }
});
