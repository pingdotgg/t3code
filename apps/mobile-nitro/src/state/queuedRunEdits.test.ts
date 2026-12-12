import { ComposerContextId } from "@t3tools/contracts";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import {
  buildReviewCommentContextRecord,
  type ReviewCommentTarget,
} from "@t3tools/shared/reviewCommentFormat";
import { expect, it } from "vite-plus/test";

import { queuedEditSaveContext } from "./queuedRunEdits.ts";

const target: ReviewCommentTarget = {
  sectionId: "git:working-tree",
  sectionTitle: "Working tree",
  filePath: "src/main.ts",
  startIndex: 0,
  endIndex: 0,
  lines: [
    {
      change: "add",
      oldLineNumber: null,
      newLineNumber: 7,
      oldPosition: 7,
      newPosition: 7,
      content: "const retryLimit = 4;",
    },
  ],
};
const quote = (id: string, text: string) =>
  buildReviewCommentContextRecord(target, text, ComposerContextId.make(id));

it("keeps a queued message's quotes its text still names next to the ones added in the edit", () => {
  const kept = quote("kept", "A");
  const removed = quote("removed", "gone");
  const added = quote("added", "B");

  const context = queuedEditSaveContext(
    { version: 1, records: [kept, removed] },
    `Edited\n\n${formatComposerContextReference(kept)}\n\n${formatComposerContextReference(added)}`,
    { version: 1, records: [added] },
  );

  expect(context?.records).toEqual([kept, added]);
});
