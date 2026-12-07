import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { assert, it } from "@effect/vitest";

import { reviewCommentContextId } from "../panel/reviewCommentContext.ts";
import { askAboutGuideStopHandoff, handoffDraftText } from "./pullRequestHandoff.ts";

it("a guide stop's ask drafts the question citing the pull request and the stop, as apps/web", () => {
  const handoff = askAboutGuideStopHandoff({
    number: 142,
    title: "Fix the sidebar",
    url: "https://github.com/pingdotgg/t3code/pull/142",
    headBranch: "fix/sidebar",
    baseBranch: "main",
    state: "open",
    isDraft: false,
    index: 1,
    question: "Why is this safe?",
    stop: {
      title: "The new cache",
      summary: "Keys by thread.",
      attention: null,
      excerpts: [{ path: "src/cache.ts", side: "new", start: 3, end: 9, caption: "" }],
      files: [],
      notes: [],
      questions: [],
    },
  });
  const text = handoffDraftText(handoff);
  assert.isTrue(text.endsWith("Why is this safe?"));
  // The composer keeps only the chips its text cites.
  assert.deepStrictEqual(
    collectComposerContextReferences(text).map((reference) => reference.contextId),
    handoff.reviewComments.map((comment) => reviewCommentContextId(comment.id)),
  );
  assert.include(handoff.reviewComments[1]?.text ?? "", "- src/cache.ts lines 3-9");
});
