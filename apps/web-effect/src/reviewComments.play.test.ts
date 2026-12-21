import { ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { Component } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AtomRegistry } from "effect/reactivity";

import { Composer, ComposerProps } from "./components/Composer.ts";
import { DraftReviewComments, ReviewCommentInbox } from "./components/composer/reviewComments.ts";
import {
  MountPromptEditor,
  type PromptEditorEvent,
} from "./components/composer/promptEditor/PromptEditor.ts";
import { RenderPierreFile } from "./lib/pierreDiff.ts";
import {
  buildFileReviewComment,
  reviewCommentContextId,
  reviewCommentContextRecord,
  reviewCommentContextReference,
  type ReviewCommentContext,
} from "./components/panel/reviewCommentContext.ts";
import type { SendPromptInput } from "./domain/composer/composerSchemas.ts";
import { I18n } from "./i18n/I18n.ts";
import * as ComposerApi from "./services/ComposerApi.ts";
import * as ComposerApiFixtures from "./services/ComposerApi.test-fixtures.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";
import { memoryEnvironmentId } from "./services/T3Server.test-fixtures.ts";
import { Confirmations } from "./ui/Confirmations.ts";
import { ImageLightbox } from "./ui/ImageLightbox.ts";
import { Toast } from "./ui/index.ts";

const HostedComposer = Html.component({
  name: "HostedComposer",
  props: ComposerProps,
  model: Schema.Null,
  message: Schema.Never,
})
  .make({
    init: () => null,
    update: ($) => $.model,
    view: (h) =>
      I18n(h, {
        props: {},
        view: () =>
          Toast.Provider(h, {
            children: [
              Toast.ScopedOwner(h, {
                props: { scope: null },
                view: () => Composer(h, { props: h.props }),
              }),
            ],
          }),
      }),
  })
  .pipe(Component.provide([Confirmations.layer, ImageLightbox.layer]));

const threadId = ThreadId.make("thread-1");
const key = threadKey({ environmentId: memoryEnvironmentId, threadId });

const props = {
  threadId,
  environmentId: memoryEnvironmentId,
  cwd: "/workspace/codething-mvp",
  isRunning: false,
  isSending: false,
  provider: ProviderInstanceId.make("codex"),
  model: "gpt-5",
  interactionMode: "default",
  modelOptions: [],
  sendsDirectly: true,
  projectId: ProjectId.make("proj-1"),
} as const;

const edited = (value: string): PromptEditorEvent => ({
  _tag: "Edited",
  value,
  cursor: value.length,
  textChanged: true,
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

it.effect(
  "a panel's review comment is cited in the draft, leaves with its chip, and is sent",
  () => {
    const sent: Array<SendPromptInput> = [];
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, props);
      const registry = yield* AtomRegistry.AtomRegistry;
      const comments = () => registry.get(DraftReviewComments.family(key));
      const draftText = Effect.map(
        Effect.flatMap(ComposerApi.ComposerApi, (api) => api.loadDraft(key)),
        Option.match({ onNone: () => "", onSome: (draft) => draft.text }),
      );
      yield* play.mounted(MountPromptEditor, edited("Look at this"));

      const inbox = yield* ReviewCommentInbox;
      assert.isTrue(yield* inbox.deliver(key, { _tag: "Add", comment }));
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      const cited = `Look at this ${formatComposerContextReference(reviewCommentContextReference(comment))} `;
      assert.strictEqual(yield* draftText, cited);
      assert.deepStrictEqual(comments(), [comment]);

      // Deleting the chip in the prompt takes the comment out of the draft, and so off the diff.
      yield* play.mounted(MountPromptEditor, edited("Look at this "));
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      assert.deepStrictEqual(comments(), []);
      // An undo brings the reference back, and its comment with it.
      yield* play.mounted(MountPromptEditor, edited(cited));
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      assert.deepStrictEqual(comments(), [comment]);

      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      assert.deepStrictEqual(sent[0]?.annotations, [reviewCommentContextRecord(comment)]);
      assert.deepStrictEqual(comments(), []);
    }).pipe(
      Effect.provide(
        LayersFixtures.makeTestWith(
          { url: "/threads/thread-1" },
          ComposerApiFixtures.makeMemory({ onSend: (input) => sent.push(input) }),
        ),
      ),
    );
  },
);

it.effect(
  "a queued comment a refreshed diff moved keeps its record and chip on the new lines (#51484)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, props);
      const registry = yield* AtomRegistry.AtomRegistry;
      const inbox = yield* ReviewCommentInbox;
      yield* play.mounted(MountPromptEditor, edited("Fix"));
      yield* inbox.deliver(key, { _tag: "Add", comment });
      yield* play.expect(HtmlLocator.label("Message")).toExist();

      const moved: ReviewCommentContext = {
        ...comment,
        startIndex: 4,
        endIndex: 4,
        rangeLabel: "+5",
        diff: "@@ -0,0 +5,1 @@\n+line 3",
        selection: { start: 5, side: "additions", end: 5, endSide: "additions" },
      };
      yield* inbox.deliver(key, { _tag: "Relocate", comments: [moved] });
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      const api = yield* ComposerApi.ComposerApi;
      const draft = yield* api.loadDraft(key);
      assert.strictEqual(
        Option.getOrThrow(draft).text,
        `Fix ${formatComposerContextReference(reviewCommentContextReference(moved))} `,
      );
      assert.deepStrictEqual(registry.get(DraftReviewComments.family(key)), [moved]);
    }).pipe(
      Effect.provide(
        LayersFixtures.makeTestWith(
          { url: "/threads/thread-1" },
          ComposerApiFixtures.makeMemory({}),
        ),
      ),
    ),
);

it.effect("a panel's Delete takes the comment and its reference out of the draft", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, props);
    const registry = yield* AtomRegistry.AtomRegistry;
    const inbox = yield* ReviewCommentInbox;
    yield* play.mounted(MountPromptEditor, edited("Fix"));
    yield* inbox.deliver(key, { _tag: "Add", comment });
    yield* play.expect(HtmlLocator.label("Message")).toExist();

    yield* inbox.deliver(key, { _tag: "Remove", id: comment.id });
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    const api = yield* ComposerApi.ComposerApi;
    const draft = yield* api.loadDraft(key);
    assert.strictEqual(Option.getOrThrow(draft).text, "Fix ");
    assert.deepStrictEqual(registry.get(DraftReviewComments.family(key)), []);
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith({ url: "/threads/thread-1" }, ComposerApiFixtures.makeMemory({})),
    ),
  ),
);

it.effect(
  "a file comment's chip shows its details, highlighting the lines in the file's language (#50398)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, { ...props, theme: "dark" });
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
      yield* play.expect(Locator.text("File comment · L2")).toExist();
      yield* play.expectMount(
        RenderPierreFile({
          fileName: "review.ts",
          contents: "const b = 2;",
          theme: "dark",
          wrap: false,
        }),
      );
    }).pipe(
      Effect.provide(
        LayersFixtures.makeTestWith(
          { url: "/threads/thread-1" },
          ComposerApiFixtures.makeMemory({}),
        ),
      ),
    ),
);
