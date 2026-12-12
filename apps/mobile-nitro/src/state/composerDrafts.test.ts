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

const { addComposerDraftRecord, composerDraftContext } = await import("./composerDrafts.ts");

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

it("keeps the follow-up typed while a failed send was pending", async () => {
  const { clearComposerDraft, readComposerDraft, restoreComposerDraft, setComposerDraftText } =
    await import("./composerDrafts.ts");
  const key = "env:thread";
  setComposerDraftText(key, "Check the build");
  const sent = readComposerDraft(key);
  clearComposerDraft(key);
  setComposerDraftText(key, "Also check the logs");
  expect(readComposerDraft(key).text).toBe("Also check the logs");

  restoreComposerDraft(key, sent.text, sent.records);
  expect(readComposerDraft(key).text).toContain(sent.text);
  expect(readComposerDraft(key).text).toContain("Also check the logs");
});
