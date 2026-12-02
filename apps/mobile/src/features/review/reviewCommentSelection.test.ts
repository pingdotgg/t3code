import { decodeOptions, mFallback } from "gt-react-native";
import { describe, expect, it } from "vite-plus/test";
import {
  isUserAuthoredReviewComment,
  upgradeLegacyContextMessage,
} from "@t3tools/shared/composerContextLegacy";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";

import { pullRequestComposerContext } from "../../lib/composerContext";

import {
  clearReviewCommentTarget,
  completeReviewCommentRange,
  formatReviewCommentContext,
  formatReviewSelectedRangeLabel,
  getReviewCommentSelection,
  reviewCommentSelectionScope,
  selectReviewCommentSelection,
  setReviewCommentTarget,
  startReviewCommentRange,
  parseReviewCommentMessageSegments,
  reviewCommentChipLabel,
  parseReviewInlineComments,
  type ReviewCommentTarget,
} from "./reviewCommentSelection";
import { buildReviewParsedDiff, type ReviewRenderableLineRow } from "./reviewModel";
import { setReviewSelectedSectionId } from "./reviewState";

function makeTarget(): ReviewCommentTarget {
  return {
    sectionId: "section-1",
    sectionTitle: "Working tree",
    filePath: "apps/demo/src/main.ts",
    startIndex: 0,
    endIndex: 1,
    lines: [
      {
        kind: "line",
        id: "line-1",
        change: "delete",
        oldLineNumber: 7,
        newLineNumber: null,
        oldPosition: 7,
        newPosition: 7,
        content: "const retryLimit = 2;",
        additionTokenIndex: null,
        deletionTokenIndex: 0,
        comparison: null,
      },
      {
        kind: "line",
        id: "line-2",
        change: "add",
        oldLineNumber: null,
        newLineNumber: 7,
        oldPosition: 8,
        newPosition: 7,
        content: "const retryLimit = 4;",
        additionTokenIndex: 0,
        deletionTokenIndex: null,
        comparison: null,
      },
    ],
  };
}

describe("review comment serialization", () => {
  it("excludes a linked pull request chip from draft review comments", () => {
    const record = pullRequestComposerContext(
      {
        number: 42,
        title: "Fix checkout",
        url: "https://github.com/example/repo/pull/42",
        headBranch: "fix-checkout",
        baseBranch: "main",
        state: "open",
        isDraft: false,
      },
      "pr-42",
    );

    expect(
      parseReviewInlineComments(formatComposerContextReference(record), {
        version: 1,
        records: [record],
      }),
    ).toEqual([]);
  });

  it("reads an added review comment after the composer upgrades it to a context chip", () => {
    const upgraded = upgradeLegacyContextMessage(
      formatReviewCommentContext(makeTarget(), "Please keep this configurable."),
    );
    const comments = parseReviewInlineComments(upgraded.text, {
      version: 1,
      records: upgraded.records,
    });

    expect(comments).toEqual([
      {
        id: upgraded.records[0]!.contextId,
        sectionId: "section-1",
        sectionTitle: "Working tree",
        filePath: "apps/demo/src/main.ts",
        startIndex: 0,
        endIndex: 1,
        rangeLabel: "7",
        text: "Please keep this configurable.",
        diff: "@@ -7,1 +7,1 @@\n-const retryLimit = 2;\n+const retryLimit = 4;",
        fenceLanguage: "diff",
      },
    ]);
  });

  it("keeps legacy comments and counts a typed comment only while its chip is present", () => {
    const upgraded = upgradeLegacyContextMessage(
      formatReviewCommentContext(makeTarget(), "Typed comment"),
    );
    const context = { version: 1, records: upgraded.records } as const;
    const legacy = formatReviewCommentContext(makeTarget(), "Legacy comment");
    const comments = parseReviewInlineComments(
      `${legacy}\n${upgraded.text}\n${upgraded.text}`,
      context,
    );

    expect(comments.map((comment) => comment.text)).toEqual(["Legacy comment", "Typed comment"]);
    expect(parseReviewInlineComments(legacy, context).map((comment) => comment.text)).toEqual([
      "Legacy comment",
    ]);
    expect(parseReviewInlineComments("", context)).toEqual([]);
    expect(
      parseReviewInlineComments(upgraded.text.replace("/review-comment/", "/mention/"), context),
    ).toEqual([]);
  });

  it("keeps closing-tag text inside a chip label within a real review body", () => {
    const body = "Before [</review_comment>](t3-context://v1/mention/context-1) after";
    const serialized = `<review_comment sectionId="s" filePath="app.ts" startIndex="0" endIndex="0">${body}</review_comment>`;
    const segments = parseReviewCommentMessageSegments(`${serialized} tail`);
    expect(segments).toEqual([
      { kind: "review-comment", comment: expect.objectContaining({ text: body }) },
      { kind: "text", id: `review-comment-text:${serialized.length}`, text: " tail" },
    ]);
  });

  it("treats legacy markup inside a context label as opaque text", () => {
    const text =
      '[<review_comment sectionId="s" filePath="app.ts" startIndex="0" endIndex="0">Review this</review_comment>](t3-context://v1/mention/context-1)';
    expect(parseReviewCommentMessageSegments(text)).toEqual([
      { kind: "text", id: "review-comment-text:0", text },
    ]);
  });

  it("splits chat text into review comment segments", () => {
    const serialized = `Before\n${formatReviewCommentContext(makeTarget(), "Please keep this configurable.")}\nAfter`;
    const segments = parseReviewCommentMessageSegments(serialized);

    expect(segments).toHaveLength(3);
    expect(segments[0]).toEqual(expect.objectContaining({ kind: "text", text: "Before\n" }));
    expect(segments[1]).toEqual(
      expect.objectContaining({
        kind: "review-comment",
        comment: expect.objectContaining({
          filePath: "apps/demo/src/main.ts",
          text: "Please keep this configurable.",
          diff: expect.stringContaining("+const retryLimit = 4;"),
        }),
      }),
    );
    expect(segments[2]).toEqual(expect.objectContaining({ kind: "text", text: "\nAfter" }));
  });

  it("parses a review block after prose that mentions the tag", () => {
    const review =
      '<review_comment sectionId="s" filePath="f.ts" startIndex="1" endIndex="1">note</review_comment>';
    const longPath = `<review_comment sectionId="s" filePath="${"x".repeat(2049)}" startIndex="1" endIndex="1">`;
    for (const mention of ["<review_comment>", "<review_comment", longPath]) {
      const text = `Handle ${mention} tags:\n\n${review}`;
      expect(parseReviewCommentMessageSegments(text)).toMatchObject([
        { kind: "text", text: `Handle ${mention} tags:\n\n` },
        { kind: "review-comment", comment: { filePath: "f.ts", text: "note" } },
      ]);
      expect(parseReviewInlineComments(text)).toMatchObject([{ filePath: "f.ts", text: "note" }]);
    }
  });

  it("keeps inline triple backticks in a legacy review comment note", () => {
    const text =
      '<review_comment sectionId="s" filePath="f.ts" startIndex="1" endIndex="1">\nUse ```ts``` here\n```diff\n+x\n```\n</review_comment>';
    const comment = { text: "Use ```ts``` here", diff: "+x", fenceLanguage: "diff" };
    expect(parseReviewCommentMessageSegments(text)).toMatchObject([
      { kind: "review-comment", comment },
    ]);
    expect(parseReviewInlineComments(text)).toMatchObject([comment]);
  });

  it("keeps literal closing tags inside a fenced legacy review comment diff", () => {
    const text = [
      "Before",
      '<review_comment sectionId="s" filePath="f.ts" startIndex="1" endIndex="1">',
      "Check this",
      "```diff",
      "+</review_comment>",
      "```",
      "</review_comment>",
      "After",
    ].join("\n");
    const comment = {
      filePath: "f.ts",
      text: "Check this",
      diff: "+</review_comment>",
      fenceLanguage: "diff",
    };
    expect(parseReviewCommentMessageSegments(text)).toMatchObject([
      { kind: "text", text: "Before\n" },
      { kind: "review-comment", comment },
      { kind: "text", text: "\nAfter" },
    ]);
    expect(parseReviewInlineComments(text)).toMatchObject([comment]);
  });

  it("ignores review comment markup inside other legacy context blocks", () => {
    for (const tag of ["terminal_context", "element_context", "preview_annotation"]) {
      const text = [
        `<${tag}>`,
        '<review_comment sectionId="s" filePath="f.ts" startIndex="1" endIndex="1">ignored</review_comment>',
        `</${tag}>`,
      ].join("\n");
      expect(parseReviewCommentMessageSegments(text)).toEqual([
        { kind: "text", id: "review-comment-text:0", text },
      ]);
      expect(parseReviewInlineComments(text)).toEqual([]);
    }
  });

  it("parses source-language review comments created by the web file viewer", () => {
    const [segment] = parseReviewCommentMessageSegments(
      [
        '<review_comment sectionId="file:docs/plan.md" sectionTitle="File comment" filePath="docs/plan.md" startIndex="0" endIndex="1" rangeLabel="L1 to L2">',
        "Clarify this.",
        "```md",
        "# Plan",
        "- Step one",
        "```",
        "</review_comment>",
      ].join("\n"),
    );

    expect(segment).toEqual(
      expect.objectContaining({
        kind: "review-comment",
        comment: expect.objectContaining({
          filePath: "docs/plan.md",
          fenceLanguage: "md",
          diff: "# Plan\n- Step one",
        }),
      }),
    );
  });

  it("shows a review comment's line range in the app language", () => {
    // Like the real catalogue lookup: only an encoded message keeps the context its key needs.
    const french = ((message: string, options?: Record<string, unknown>) => {
      const vars = decodeOptions(message);
      return vars?.$_source === "{start} to {end}" &&
        vars.$context === "a range of lines in a file or diff"
        ? `${String(vars.start)} à ${String(vars.end)}`
        : mFallback(message, options);
    }) as NonNullable<Parameters<typeof parseReviewCommentMessageSegments>[1]>;
    const [segment] = parseReviewCommentMessageSegments(
      [
        '<review_comment sectionId="section-1" sectionTitle="Working tree" filePath="src/app.ts" startIndex="0" endIndex="1" rangeLabel="+12 to +13">',
        "Rename this.",
        "```diff",
        "+one",
        "+two",
        "```",
        "</review_comment>",
      ].join("\n"),
      french,
    );

    expect(segment).toEqual(
      expect.objectContaining({
        kind: "review-comment",
        comment: expect.objectContaining({ rangeLabel: "+12 à +13" }),
      }),
    );
    expect(reviewCommentChipLabel("app.ts +12 to +13", "+12 to +13", french)).toBe(
      "app.ts +12 à +13",
    );
  });

  it("keeps fenced examples in comment prose separate from the context fence", () => {
    const [segment] = parseReviewCommentMessageSegments(
      [
        '<review_comment sectionId="section-1" sectionTitle="Working tree" filePath="src/app.ts" startIndex="0" endIndex="0" rangeLabel="+1">',
        "Try this:",
        "```ts",
        "const value = 1;",
        "```",
        "Then retry.",
        "```diff",
        "@@ -0,0 +1,1 @@",
        "+one",
        "```",
        "</review_comment>",
      ].join("\n"),
    );

    expect(segment).toEqual(
      expect.objectContaining({
        kind: "review-comment",
        comment: expect.objectContaining({
          text: ["Try this:", "```ts", "const value = 1;", "```", "Then retry."].join("\n"),
          diff: "@@ -0,0 +1,1 @@\n+one",
        }),
      }),
    );
  });

  it("round-trips greater-than signs in review attributes", () => {
    const serialized = formatReviewCommentContext(
      { ...makeTarget(), sectionTitle: "Changes > 5" },
      "Check this.",
    );
    const [comment] = parseReviewInlineComments(serialized);

    expect(serialized).toContain('sectionTitle="Changes &gt; 5"');
    expect(comment?.sectionTitle).toBe("Changes > 5");
  });

  it("recognizes user-authored comments after local-record and legacy PR parsing", () => {
    const localDraft = upgradeLegacyContextMessage(
      formatReviewCommentContext(makeTarget(), "Keep $x^2$ literal"),
    );
    const prSelectionTarget: ReviewCommentTarget = {
      ...makeTarget(),
      sectionId: "pull-request:42",
      sectionTitle: "PR #42 review",
    };
    const [legacyPrSegment] = parseReviewCommentMessageSegments(
      formatReviewCommentContext(prSelectionTarget, "Keep $x^2$ literal"),
    );
    const [localComment] = parseReviewInlineComments(localDraft.text, {
      version: 1,
      records: localDraft.records,
    });
    expect(localComment).toBeDefined();
    expect(isUserAuthoredReviewComment(localComment!)).toBe(true);
    expect(legacyPrSegment?.kind).toBe("review-comment");
    if (legacyPrSegment?.kind === "review-comment") {
      expect(isUserAuthoredReviewComment(legacyPrSegment.comment)).toBe(true);
    }
    const generatedPr = pullRequestComposerContext(
      {
        number: 42,
        title: "Keep $x^2$ literal",
        url: "https://github.com/org/repo/pull/42",
        headBranch: "fix/math",
        baseBranch: "main",
        state: "open",
        isDraft: false,
      },
      "550e8400-e29b-41d4-a716-446655440001",
    );
    expect(isUserAuthoredReviewComment(generatedPr)).toBe(false);
  });
});

describe("review comment excerpt", () => {
  it("starts a new hunk header where a selection skips unloaded lines", () => {
    const parsed = buildReviewParsedDiff(
      [
        "diff --git a/notes.txt b/notes.txt",
        "--- a/notes.txt",
        "+++ b/notes.txt",
        "@@ -1,3 +1,3 @@",
        " Line 1",
        "-Line 2",
        "+First change",
        " Line 3",
        "@@ -21,3 +21,3 @@",
        " Line 21",
        "-Line 22",
        "+Second change",
        " Line 23",
      ].join("\n"),
      "review-comment-across-hunks",
    );
    if (parsed.kind !== "files") throw new Error("Expected a parsed diff");
    const lines = parsed.files[0]!.rows.filter(
      (row): row is ReviewRenderableLineRow => row.kind === "line",
    );
    const formatted = formatReviewCommentContext(
      { ...makeTarget(), lines, startIndex: 2, endIndex: 6 },
      "Review both.",
    );

    expect(parseReviewInlineComments(formatted)[0]?.diff).toBe(
      [
        "@@ -3,1 +2,2 @@",
        "+First change",
        " Line 3",
        "@@ -21,2 +21,2 @@",
        " Line 21",
        "-Line 22",
        "+Second change",
      ].join("\n"),
    );
  });
});

describe("review selected range label", () => {
  it("falls back to line count when unified endpoints decrease across old and new numbers", () => {
    expect(
      formatReviewSelectedRangeLabel({
        ...makeTarget(),
        lines: [
          {
            kind: "line",
            id: "line-1",
            change: "context",
            oldLineNumber: 10,
            newLineNumber: 13,
            oldPosition: 10,
            newPosition: 13,
            content: "line 10 of the original file",
            additionTokenIndex: null,
            deletionTokenIndex: null,
            comparison: null,
          },
          {
            kind: "line",
            id: "line-2",
            change: "delete",
            oldLineNumber: 11,
            newLineNumber: null,
            oldPosition: 11,
            newPosition: 14,
            content: "line 11 of the original file",
            additionTokenIndex: null,
            deletionTokenIndex: 0,
            comparison: null,
          },
        ],
      }),
    ).toBe("2 lines");
  });
});

describe("review comment selection store", () => {
  const changes = { id: "git:branch-range", content: "hash-1" };
  const scope = reviewCommentSelectionScope(1, "env:thread", changes)!;
  const otherScope = reviewCommentSelectionScope(1, "env:thread", {
    id: "turn:2",
    content: "diff",
  })!;
  const target = makeTarget();
  const pending = {
    sectionId: target.sectionId,
    sectionTitle: target.sectionTitle,
    filePath: target.filePath,
    lines: target.lines,
    lineIndex: 0,
    rowId: "row-1",
  };

  it("keeps a long-pressed range start when replacing an earlier target", () => {
    setReviewCommentTarget(scope, target);
    startReviewCommentRange(scope, pending);

    expect(getReviewCommentSelection()).toEqual({ scope, target: null, pending });
  });

  it("keeps the range start after a same-line range end and drops it on a plain tap", () => {
    startReviewCommentRange(scope, pending);
    const sameLine = { ...target, startIndex: 0, endIndex: 0 };
    completeReviewCommentRange(scope, sameLine);
    expect(getReviewCommentSelection().pending).toEqual(pending);

    setReviewCommentTarget(scope, sameLine);
    expect(getReviewCommentSelection().pending).toBeNull();
  });

  it("clears the target and the range start together", () => {
    startReviewCommentRange(scope, pending);
    clearReviewCommentTarget();

    expect(getReviewCommentSelection()).toEqual({ scope: null, target: null, pending: null });
  });

  it("reads as empty from another thread or section", () => {
    setReviewCommentTarget(scope, target);

    expect(selectReviewCommentSelection(getReviewCommentSelection(), scope).target).toBe(target);
    expect(selectReviewCommentSelection(getReviewCommentSelection(), otherScope).target).toBeNull();
    expect(selectReviewCommentSelection(getReviewCommentSelection(), null).target).toBeNull();
  });

  it("reads as empty in a reopened review sheet", () => {
    setReviewCommentTarget(scope, target);
    const reopenedScope = reviewCommentSelectionScope(2, "env:thread", changes);

    expect(
      selectReviewCommentSelection(getReviewCommentSelection(), reopenedScope).target,
    ).toBeNull();
  });

  it("reads as empty when the section disappears and comes back over a different diff", () => {
    setReviewCommentTarget(scope, target);
    // The working tree went clean, so the default showed; the section later returns.
    const returned = reviewCommentSelectionScope(1, "env:thread", {
      ...changes,
      content: "hash-2",
    });
    const unchanged = reviewCommentSelectionScope(1, "env:thread", { ...changes });

    expect(selectReviewCommentSelection(getReviewCommentSelection(), returned).target).toBeNull();
    expect(selectReviewCommentSelection(getReviewCommentSelection(), unchanged).target).toBe(
      target,
    );
  });

  it("drops the selection when the section changes, so switching back starts empty", () => {
    setReviewCommentTarget(scope, target);
    setReviewSelectedSectionId("env:thread", "turn:2");
    setReviewSelectedSectionId("env:thread", "git:branch-range");

    expect(selectReviewCommentSelection(getReviewCommentSelection(), scope).target).toBeNull();
  });
});
