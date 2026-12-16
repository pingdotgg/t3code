import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  formatComposerContextReference,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

vi.mock("../platform/native.ts", () => ({
  t3Platform: () => ({ readCacheFile: async () => undefined, writeCacheFile: async () => {} }),
}));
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

it("preserves other threads' drafts when a failed read recovers", async () => {
  const saved = { text: "Check the build" };
  let file = JSON.stringify({ version: 1, drafts: { first: saved } });
  let readable = false;
  vi.useFakeTimers();
  vi.resetModules();
  vi.doMock("../platform/native.ts", () => ({
    t3Platform: () => ({
      readCacheFile: async () => {
        if (!readable) throw new Error("Read failed");
        return file;
      },
      writeCacheFile: async (_path: string, contents: string) => {
        file = contents;
      },
    }),
  }));
  try {
    const drafts = await import("./composerDrafts.ts");
    drafts.setComposerDraftText("second", "Review");
    await vi.runOnlyPendingTimersAsync();
    expect(JSON.parse(file).drafts).toEqual({ first: saved });

    readable = true;
    drafts.setComposerDraftText("second", "Review the logs");
    await vi.runOnlyPendingTimersAsync();
    expect(JSON.parse(file).drafts).toEqual({ first: saved, second: { text: "Review the logs" } });
  } finally {
    vi.doUnmock("../platform/native.ts");
    vi.useRealTimers();
  }
});
