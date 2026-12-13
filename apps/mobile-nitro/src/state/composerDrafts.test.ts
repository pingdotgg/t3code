import { COMPOSER_CONTEXT_MAX_RECORDS, EnvironmentId, ThreadId } from "@t3tools/contracts";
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

it("drops records whose chips were removed only once the draft hits the context limit", () => {
  const records = Array.from({ length: COMPOSER_CONTEXT_MAX_RECORDS }, (_, index) =>
    threadContextRecord({ ...ref, threadId: ThreadId.make(`thread-${index}`) }, `${index}`),
  );
  const chips = records.map(formatComposerContextReference);
  const extra = threadContextRecord({ ...ref, threadId: ThreadId.make("extra") }, "Extra");

  setComposerDraftText("limit", chips.slice(1).join(" "));
  for (const record of records) addComposerDraftRecord("limit", record);
  expect(readComposerDraft("limit").records).toEqual(records);

  setComposerDraftText("limit", chips.join(" "));
  expect(addComposerDraftRecord("limit", extra)).toBe(false);

  setComposerDraftText("limit", chips.slice(1).join(" "));
  expect(addComposerDraftRecord("limit", extra)).toBe(true);
  expect(readComposerDraft("limit").records).toEqual([...records.slice(1), extra]);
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
