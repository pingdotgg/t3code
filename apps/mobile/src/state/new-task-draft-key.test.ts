import { expect, it } from "vite-plus/test";

import { newTaskDraftKey, threadComposerDraftKey } from "./new-task-draft-key";

it("keeps a new-task composer off the thread it will create until its draft exists", () => {
  const threadKey = "environment:thread";
  const draftKey = newTaskDraftKey("draft");

  expect(threadComposerDraftKey({ isDraft: true, draftKey: undefined, threadKey })).toBeNull();
  expect(threadComposerDraftKey({ isDraft: true, draftKey, threadKey })).toBe(draftKey);
  expect(threadComposerDraftKey({ isDraft: false, draftKey: undefined, threadKey })).toBe(
    threadKey,
  );
});
