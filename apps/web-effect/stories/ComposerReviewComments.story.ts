import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { MountPromptEditor } from "../src/components/composer/promptEditor/PromptEditor.ts";
import {
  DraftReviewComments,
  ReviewCommentInbox,
} from "../src/components/composer/reviewComments.ts";
import {
  buildFileReviewComment,
  reviewCommentContextId,
  reviewCommentContextReference,
  type ReviewCommentContext,
} from "../src/components/panel/reviewCommentContext.ts";
import { RenderPierreFile } from "../src/lib/pierreDiff.ts";
import {
  edited,
  expectDraft,
  HostedComposer,
  playComposer,
  sentMessages,
  threadComposerProps,
} from "../testkit/ComposerHost.ts";
import { PRIMARY_ENVIRONMENT_ID } from "../testkit/PlayApp.ts";

const key = threadKey({
  environmentId: PRIMARY_ENVIRONMENT_ID,
  threadId: ThreadId.make("thread-1"),
});

const comment: ReviewCommentContext = {
  id: "diff-comment-1",
  sectionId: "branch",
  sectionTitle: "Changes",
  filePath: "src/a.ts",
  startIndex: 2,
  endIndex: 2,
  rangeLabel: "+3",
  text: "Check the bounds",
  diff: "@@ -0,0 +3,1 @@\n+line 3",
  fenceLanguage: "diff",
  selection: { start: 3, side: "additions", end: 3, endSide: "additions" },
};
/** The same comment after a refreshed diff moved its line down two. */
const moved: ReviewCommentContext = {
  ...comment,
  startIndex: 4,
  endIndex: 4,
  rangeLabel: "+5",
  diff: "@@ -0,0 +5,1 @@\n+line 3",
  selection: { start: 5, side: "additions", end: 5, endSide: "additions" },
};
const cite = (context: ReviewCommentContext) =>
  formatComposerContextReference(reviewCommentContextReference(context));

it.effect(
  "a panel's review comment is cited in the draft, leaves with its chip and comes back on undo, follows its moved lines, and is sent [#51484]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      const registry = yield* AtomRegistry.AtomRegistry;
      const comments = () => registry.get(DraftReviewComments.family(key));
      const inbox = yield* ReviewCommentInbox;
      yield* play.mounted(MountPromptEditor, edited("Look at this"));

      assert.isTrue(yield* inbox.deliver(key, { _tag: "Add", comment }));
      yield* expectDraft(play, `Look at this ${cite(comment)} `);
      assert.deepStrictEqual(comments(), [comment]);

      // Deleting the chip in the prompt takes the comment out of the draft, and so off the diff.
      yield* play.mounted(MountPromptEditor, edited("Look at this "));
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      assert.deepStrictEqual(comments(), []);
      // An undo brings the reference back, and its comment with it.
      yield* play.mounted(MountPromptEditor, edited(`Look at this ${cite(comment)} `));
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      assert.deepStrictEqual(comments(), [comment]);

      // A refreshed diff moved the line: the queued comment keeps its record and chip on it.
      yield* inbox.deliver(key, { _tag: "Relocate", comments: [moved] });
      yield* expectDraft(play, `Look at this ${cite(moved)} `);
      assert.deepStrictEqual(comments(), [moved]);

      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      const [sent] = yield* sentMessages;
      assert.deepInclude(sent?.context?.records[0], {
        kind: "review-comment",
        filePath: "src/a.ts",
      });
      assert.deepStrictEqual(comments(), []);
    }).pipe(Effect.provide(playComposer())),
);

it.effect("a panel's Delete takes the comment and its reference out of the draft", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    const registry = yield* AtomRegistry.AtomRegistry;
    const inbox = yield* ReviewCommentInbox;
    yield* play.mounted(MountPromptEditor, edited("Fix"));
    yield* inbox.deliver(key, { _tag: "Add", comment });
    yield* expectDraft(play, `Fix ${cite(comment)} `);
    yield* inbox.deliver(key, { _tag: "Remove", id: comment.id });
    yield* expectDraft(play, "Fix ");
    assert.deepStrictEqual(registry.get(DraftReviewComments.family(key)), []);
  }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "a file comment's chip shows its details, highlighting the lines in the file's language [#50398]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, { ...threadComposerProps, theme: "dark" });
      const inbox = yield* ReviewCommentInbox;
      const fileComment = buildFileReviewComment({
        id: "file-comment-1",
        filePath: "src/a.ts",
        startLine: 2,
        endLine: 2,
        text: "Name this better",
        contents: "const a = 1;\nconst b = 2;\n",
      });
      yield* play.mounted(MountPromptEditor, edited("See"));
      yield* inbox.deliver(key, { _tag: "Add", comment: fileComment });
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      yield* play.mounted(MountPromptEditor, {
        _tag: "PressedContextDetails",
        contextId: reviewCommentContextId(fileComment.id),
        anchorId: "composer-context-details-1",
      });
      yield* play.expect(Locator.text("File comment · L2", { exact: false })).toExist();
      yield* play.expectMount(
        RenderPierreFile({
          fileName: "review.ts",
          contents: "const b = 2;",
          theme: "dark",
          wrap: false,
        }),
      );
    }).pipe(Effect.provide(playComposer())),
);
