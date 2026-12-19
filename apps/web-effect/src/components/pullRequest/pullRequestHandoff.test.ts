import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { assert, it } from "@effect/vitest";

import { reviewCommentContextId } from "../panel/reviewCommentContext.ts";
import {
  addRemark,
  addSelectionToAgentHandoff,
  appendHandoff,
  askAboutGuideStopHandoff,
  askAboutPullRequestHandoff,
  explainPullRequestHandoff,
  handoffDraftText,
  pullRequestReferenceChip,
} from "./pullRequestHandoff.ts";

const pullRequest = {
  number: 142,
  title: "Fix the sidebar",
  url: "https://github.com/pingdotgg/t3code/pull/142",
  headBranch: "fix/sidebar",
  baseBranch: "main",
  state: "open",
  isDraft: false,
} as const;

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

it("the header's asks carry apps/web's prompts: none to ask, one to explain", () => {
  assert.strictEqual(askAboutPullRequestHandoff(pullRequest).prompt, "");
  assert.strictEqual(explainPullRequestHandoff(pullRequest).prompt, "Explain this pull request.");
});

it("an ask joins a composer's draft after its text, and asking again adds nothing, as apps/web", () => {
  const explain = explainPullRequestHandoff(pullRequest);
  const once = appendHandoff({ text: "Before merging:", reviewComments: [] }, explain);
  assert.isTrue(once.text.startsWith("Before merging:\n\n"));
  assert.isTrue(once.text.endsWith("Explain this pull request."));
  assert.deepStrictEqual(
    collectComposerContextReferences(once.text).map((reference) => reference.contextId),
    [reviewCommentContextId(explain.reviewComments[0]?.id ?? "")],
  );
  assert.deepStrictEqual(appendHandoff(once, explain), once);
  // A same-id chip takes the newer copy, unless that would turn a plain chip into an answer-only one.
  const ask = askAboutPullRequestHandoff(pullRequest);
  assert.deepStrictEqual(appendHandoff(once, ask), { ...once, reviewComments: ask.reviewComments });
  const plain = addSelectionToAgentHandoff({
    ...pullRequest,
    request: "",
    comment: {
      id: "c1",
      sectionId: "s",
      sectionTitle: "Review guide",
      filePath: "src/a.ts",
      startIndex: 0,
      endIndex: 0,
      rangeLabel: "L1",
      text: "",
      diff: "",
    },
  }).reviewComments.slice(0, 1);
  assert.deepStrictEqual(
    appendHandoff({ text: "", reviewComments: plain }, ask).reviewComments,
    plain,
  );
});

it("a long field is cut on a whole flag, not half of one, as apps/web (#56048)", () => {
  const title = `${"a".repeat(995)}🇺🇸${"b".repeat(10)}`;
  const text = askAboutPullRequestHandoff({ ...pullRequest, title }).reviewComments[0]?.text ?? "";
  assert.include(text, `titled \`${"a".repeat(995)}...\``);
  assert.notInclude(text, "🇺...");
});

it("Add to chat cites a remark at the draft's end, with its pull request once, as apps/web", () => {
  const remark = {
    id: `pr-comment:${pullRequest.url}:comment:c1`,
    sectionId: "pull-request:142",
    sectionTitle: "PR #142 conversation",
    filePath: "@octocat",
    startIndex: 0,
    endIndex: 0,
    rangeLabel: "comment",
    text: "octocat: Why?",
    diff: "",
  };
  const incoming = {
    prompt: "",
    reviewComments: [pullRequestReferenceChip(pullRequest), remark],
    remark: true,
  };
  const first = addRemark({ text: "Look at", reviewComments: [] }, incoming);
  const cited = (text: string) =>
    collectComposerContextReferences(text).map((reference) => reference.contextId);
  assert.deepStrictEqual(cited(first.text), [
    reviewCommentContextId(`pull-request-context:${pullRequest.url}`),
    reviewCommentContextId(remark.id),
  ]);
  assert.isTrue(first.text.startsWith("Look at "));
  // Again, the draft keeps one reference each and the remark's newer text.
  const again = addRemark(first, {
    ...incoming,
    reviewComments: [
      pullRequestReferenceChip(pullRequest),
      { ...remark, text: "octocat: Why not?" },
    ],
  });
  assert.strictEqual(again.text, first.text);
  assert.deepStrictEqual(
    again.reviewComments.map((comment) => comment.text.slice(0, 17)),
    [first.reviewComments[0]?.text.slice(0, 17), "octocat: Why not?"],
  );
  // A draft that already cites the pull request, by an ask, keeps that chip as it is.
  const ask = askAboutPullRequestHandoff(pullRequest).reviewComments;
  const asked = addRemark({ text: "", reviewComments: ask }, incoming);
  assert.deepStrictEqual(asked.reviewComments, [...ask, remark]);
});
