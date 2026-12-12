import { DEFAULT_CLIENT_SETTINGS, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Component } from "effect/ui";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { I18n } from "../../i18n/I18n.ts";
import { COMMENT_ANNOTATION_ATTRIBUTE, RenderCommentableReviewDiff } from "../../lib/pierreDiff.ts";
import {
  AddReviewComment,
  DraftReviewComments,
  RelocateReviewComments,
  RemoveReviewComment,
  threadReviewCommentsKey,
} from "../composer/reviewComments.ts";
import { FocusCommentField, DiffPanelMessage, DiffPanelNoDeps } from "./DiffPanel.ts";
import { DiffWhitespaceOverride } from "./diffSession.ts";
import {
  buildFileReviewComment,
  reviewCommentContextLabel,
  type ReviewCommentContext,
} from "./reviewCommentContext.ts";

const props = {
  cwd: "/repo/codething-mvp",
  threadId: ThreadId.make("thread-review"),
  turnCount: 1,
  environmentId: EnvironmentId.make("build-box"),
  timelineFiles: [],
  theme: "dark",
} as const;
const key = threadReviewCommentsKey(props.environmentId, props.threadId);

const comment = (id: string, line: number, text: string): ReviewCommentContext => ({
  id,
  sectionId: "branch",
  sectionTitle: "Branch",
  filePath: "src/a.ts",
  startIndex: line - 1,
  endIndex: line - 1,
  rangeLabel: `+${line}`,
  text,
  diff: `@@ -0,0 +${line},1 @@\n+line ${line}`,
  fenceLanguage: "diff",
  selection: { start: line, side: "additions", end: line, endSide: "additions" },
});

const preview = {
  files: [
    {
      path: "src/a.ts",
      previousPath: null,
      changeType: "modified",
      additions: 3,
      deletions: 0,
      diffStr: "@@ -0,0 +1,3 @@\n+line 1\n+line 2\n+line 3\n",
    },
  ],
  truncated: false,
  patchesDeferred: false,
  fileStats: true,
  baseRef: "main",
  headRef: "feature",
  mergeBase: "abc123",
  completionToken: null,
  revision: "1",
  untrackedFailed: false,
} as const;

const openFiles = {
  wordWrap: false,
  ignoreWhitespace: DEFAULT_CLIENT_SETTINGS.diffIgnoreWhitespace,
  timestampFormat: "locale",
  diffLayout: "stacked",
  filesCollapsed: false,
} as const;

const argsOf = (
  s: { readonly pending: ReadonlyArray<{ readonly command: { readonly name: string } }> },
  name: string,
) => {
  const issued = s.pending.find(({ command }) => command.name === name)?.command;
  return issued !== undefined && "args" in issued ? issued.args : undefined;
};

const slot = (line: number) => Locator.attr("slot", `annotation-additions-${line}`);

it.effect("comments sit under their lines, a gutter press drafts one there, and each deletes", () =>
  Effect.gen(function* () {
    const saved = comment("saved-1", 1, "Rename this");
    const s = yield* HtmlScene.make(DiffPanelNoDeps, props);
    s.shared(I18n, { locale: "en" })
      .shared(DiffWhitespaceOverride, null)
      .shared(DraftReviewComments, [saved])
      .keepPending("context")
      .keepPending("vcsStatus")
      .loaded("gitDiff", preview)
      // The client's settings arrive with files open; they start collapsed by default.
      .subscription("diffSettings", DiffPanelMessage.ChangedDiffSettings(openFiles));

    // The draft's comment is projected into Pierre's slot under line 1, as apps/web's annotation.
    s.expect(Locator.inside(slot(1), Locator.text("Rename this"))).toExist();

    // A gutter press on line 3 opens a draft under that line; its field focuses itself on mount.
    const draft = comment("draft-1", 3, "");
    s.mounted(RenderCommentableReviewDiff, { _tag: "Began", comment: draft }).mounted(
      FocusCommentField,
    );
    const field = HtmlLocator.label("Comment on lines +3");
    s.expect(Locator.inside(slot(3), field)).toExist();
    s.type(field, "  Check the bounds  ")
      .keydown(field, "Enter", { meta: true, shift: true })
      .expectIgnored()
      .keydown(field, "Enter", { ctrl: true, alt: true })
      .expectIgnored();
    // As apps/web, Shift or Alt with the send shortcut leaves the draft unsent.
    assert.isUndefined(argsOf(s, AddReviewComment.name));
    s.keydown(field, "Enter", { meta: true });
    assert.deepStrictEqual(argsOf(s, AddReviewComment.name), {
      key,
      comment: { ...draft, text: "Check the bounds" },
    });
    s.resolve(AddReviewComment, Component.noop);
    s.expect(field).toBeAbsent();

    // The composer owns the comments: Delete asks it to drop this one and its reference.
    s.click(Locator.inside(slot(1), HtmlLocator.role("button", { name: "Delete comment" })));
    assert.deepStrictEqual(argsOf(s, RemoveReviewComment.name), { key, id: "saved-1" });
    s.resolve(RemoveReviewComment, Component.noop);
  }),
);

it.effect("Escape cancels a draft without asking the composer for anything", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(DiffPanelNoDeps, props);
    s.shared(I18n, { locale: "en" })
      .shared(DiffWhitespaceOverride, null)
      .shared(DraftReviewComments, [])
      .keepPending("context")
      .keepPending("vcsStatus")
      .loaded("gitDiff", preview)
      // The client's settings arrive with files open; they start collapsed by default.
      .subscription("diffSettings", DiffPanelMessage.ChangedDiffSettings(openFiles));
    s.mounted(RenderCommentableReviewDiff, {
      _tag: "Began",
      comment: comment("draft-2", 2, ""),
    }).mounted(FocusCommentField);
    const field = HtmlLocator.label("Comment on lines +2");
    // The annotation hears Escape from its field and its buttons alike, so pressing it on the
    // Comment button cancels too, rather than closing the panel's sheet underneath.
    const annotation = Locator.inside(slot(2), Locator.attr(COMMENT_ANNOTATION_ATTRIBUTE, ""));
    s.type(field, "Never mind").keydown(annotation, "Escape");
    s.expect(field).toBeAbsent();
    assert.isUndefined(argsOf(s, AddReviewComment.name));
  }),
);

const RTL_COMMENT_WITH_CODE = "استخدم `const user = await fetchUser(id)` هنا";

it.effect(
  "a right-to-left comment or draft with inline code reads right to left, as apps/web (#54121)",
  () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(DiffPanelNoDeps, props);
      s.shared(I18n, { locale: "en" })
        .shared(DiffWhitespaceOverride, null)
        .shared(DraftReviewComments, [comment("saved-rtl", 1, RTL_COMMENT_WITH_CODE)])
        .keepPending("context")
        .keepPending("vcsStatus")
        .loaded("gitDiff", preview)
        .subscription("diffSettings", DiffPanelMessage.ChangedDiffSettings(openFiles));
      s.expect(Locator.inside(slot(1), Locator.text(RTL_COMMENT_WITH_CODE))).toHaveAttribute(
        "dir",
        "rtl",
      );
      s.mounted(RenderCommentableReviewDiff, {
        _tag: "Began",
        comment: comment("draft-rtl", 3, ""),
      }).mounted(FocusCommentField);
      const field = HtmlLocator.label("Comment on lines +3");
      s.type(field, RTL_COMMENT_WITH_CODE);
      s.expect(field).toHaveAttribute("dir", "rtl");
    }),
);

it.effect(
  "a refreshed diff keeps the draft and queued comments on the lines they quote, as apps/web (#51340, #51484)",
  () =>
    Effect.gen(function* () {
      const saved = comment("saved-1", 1, "Rename this");
      const s = yield* HtmlScene.make(DiffPanelNoDeps, props);
      s.shared(I18n, { locale: "en" })
        .shared(DiffWhitespaceOverride, null)
        .shared(DraftReviewComments, [saved])
        .keepPending("context")
        .keepPending("vcsStatus")
        .loaded("gitDiff", preview)
        .subscription("diffSettings", DiffPanelMessage.ChangedDiffSettings(openFiles));
      const draft = comment("draft-1", 3, "");
      s.mounted(RenderCommentableReviewDiff, { _tag: "Began", comment: draft }).mounted(
        FocusCommentField,
      );
      s.type(HtmlLocator.label("Comment on lines +3"), "Check the bounds");
      // Two lines were added above: both comments now quote lines 3 and 5.
      const movedSaved = { ...saved, startIndex: 2, endIndex: 2, rangeLabel: "+3" };
      const movedDraft = {
        ...draft,
        startIndex: 4,
        endIndex: 4,
        rangeLabel: "+5",
        selection: { start: 5, side: "additions", end: 5, endSide: "additions" },
      } as const;
      s.mounted(RenderCommentableReviewDiff, {
        _tag: "Relocated",
        comments: [movedSaved, movedDraft],
      });
      assert.deepStrictEqual(argsOf(s, RelocateReviewComments.name), {
        key,
        comments: [movedSaved],
      });
      s.resolve(RelocateReviewComments, Component.noop).mounted(FocusCommentField);
      const field = HtmlLocator.label("Comment on lines +5");
      s.expect(Locator.inside(slot(5), field)).toExist();
      s.keydown(field, "Enter", { meta: true });
      assert.deepStrictEqual(argsOf(s, AddReviewComment.name), {
        key,
        comment: { ...movedDraft, text: "Check the bounds" },
      });
      s.resolve(AddReviewComment, Component.noop);
    }),
);

it("labels a comment on unchanged diff lines with L line numbers, as apps/web", () => {
  const label = (rangeLabel: string) =>
    reviewCommentContextLabel({ rangeLabel, sectionId: "turn:2", filePath: "src/app.ts" });
  assert.strictEqual(label("3"), "app.ts L3");
  assert.strictEqual(label("3 to 4"), "app.ts L3 to L4");
  assert.strictEqual(label("+2"), "app.ts L2");
});

it("quotes the right lines of a file with lone CR line endings, as apps/web (#50381)", () => {
  const comment = buildFileReviewComment({
    id: "comment-cr",
    filePath: "src/old.txt",
    startLine: 2,
    endLine: 3,
    text: "Check this.",
    contents: "one\rtwo\rthree\rfour",
  });
  assert.strictEqual(comment.diff, "two\nthree");
});
