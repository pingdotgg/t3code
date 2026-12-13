import { COMPOSER_CONTEXT_MAX_RECORDS, EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  formatComposerContextReference,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const platform = vi.hoisted(() => ({
  readCacheFile: async (_name: string): Promise<string | undefined> => undefined,
  writeCacheFile: async (_name: string, _contents: string) => {},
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

it("saves every draft when a failed send restores past the send cap", async () => {
  vi.useFakeTimers();
  const write = vi.spyOn(platform, "writeCacheFile");
  try {
    setComposerDraftText("other", "Unrelated draft");
    const pending = threadContextRecord({ ...ref, threadId: ThreadId.make("pending") }, "Pending");
    addComposerDraftRecord("full", pending);
    const sent = Array.from({ length: COMPOSER_CONTEXT_MAX_RECORDS }, (_, index) =>
      threadContextRecord({ ...ref, threadId: ThreadId.make(`sent-${index}`) }, `Sent ${index}`),
    );
    restoreComposerDraft("full", "Retry", sent);
    await vi.runAllTimersAsync();

    const saved: {
      drafts?: Record<string, { text?: string; context?: { records?: unknown[] } }>;
    } = JSON.parse(write.mock.lastCall?.[1] ?? "{}");
    expect(saved.drafts?.other?.text).toBe("Unrelated draft");
    expect(saved.drafts?.full?.context?.records).toHaveLength(COMPOSER_CONTEXT_MAX_RECORDS + 1);
    expect(readComposerDraft("full").records).toEqual([...sent, pending]);
  } finally {
    clearComposerDraft("full");
    clearComposerDraft("other");
    write.mockRestore();
    vi.useRealTimers();
  }
});
