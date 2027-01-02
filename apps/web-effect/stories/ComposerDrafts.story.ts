import { type AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import { EnvironmentId, MessageId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as Locator from "effect/ui/testing/Locator";
import * as TestHost from "effect/ui/testing/TestHost";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as TestClock from "effect/testing/TestClock";

import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";

import {
  collectComposerContextReferences,
  formatComposerContextReference,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { formatComposerModelMention } from "@t3tools/client-runtime/composer-model-mentions";
import { ComposerEvents } from "../src/components/Composer.ts";
import { ComposerAsk } from "../src/components/composer/composerState.ts";

import { MountPromptEditor } from "../src/components/composer/promptEditor/PromptEditor.ts";
import { ReturnStashFocus } from "../src/components/composer/stashFocus.ts";
import { PreviewComposerInbox } from "../src/components/preview/PreviewComposerInbox.ts";
import { terminalContextRecord } from "../src/components/terminal/terminalContext.ts";
import * as ComposerApi from "../src/services/ComposerApi.ts";
import { DraftPendingKeys } from "../src/components/composer/pendingKeys.ts";
import { readDraftContext, writeDraftContext } from "../src/components/composer/draftContext.ts";
import { PlayServers, PRIMARY_ENVIRONMENT_ID } from "../testkit/PlayApp.ts";
import { refusal, thread, WORKSPACE_FILES } from "../testkit/FakeServer.ts";

import {
  BUILD_FAILURE,
  HostedComposer,
  answerQuote,
  commandTypes,
  edited,
  editorValue,
  expectDraft,
  longPaste,
  placePrompt,
  playComposer,
  playComposerWithCodex,
  queuedRows,
  sentMessages,
  submitRequested,
  threadComposerProps,
  composerApp,
  editorChips,
  ONE_PIXEL_PNG,
  pngFile,
  shownToast,
  surface,
} from "../testkit/ComposerHost.ts";
import {
  firePageEvent,
  localStorageWrites,
  setStorageRefuses,
  setStorageUnreadable,
  storedLocally,
  writeFromAnotherTab,
} from "../testkit/FakeBrowser.ts";
import {
  APPS_WEB_DRAFT_IMAGE_PREFIX,
  APPS_WEB_STASH_KEY,
  appsWebComposerDrafts,
  appsWebPromptStash,
  imageChip,
  withSavedPictures,
} from "../testkit/fixtures/AppsWebDrafts.ts";

const repliedCitation: AssistantCitation = {
  version: 1,
  environmentId: PRIMARY_ENVIRONMENT_ID,
  threadId: ThreadId.make("thread-1"),
  messageId: MessageId.make("msg-answer"),
  text: "Added clamp to src/math.ts.",
  start: 0,
  end: 27,
  prefix: "",
  suffix: "",
};

const handledRequests = (play: {
  readonly root: { readonly emitted: ReadonlyArray<{ readonly _tag: string }> };
}) => play.root.emitted.filter((event) => event._tag === "HandledRequest");

it.effect("terminal Add to chat cites the selection at the caret and sends it as context", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("Why did this fail?"));
    const record = terminalContextRecord({
      id: "selection-1",
      terminalId: "default",
      terminalLabel: "Terminal 1",
      lineStart: 3,
      lineEnd: 4,
      text: "\r\nnpm ERR! missing script: lint\r\n",
    });
    const inbox = yield* PreviewComposerInbox;
    assert.isTrue(yield* inbox.deliverTerminal(ThreadId.make("thread-1"), record));
    yield* expectDraft(play, `Why did this fail? ${formatComposerContextReference(record)} `);

    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    yield* expectDraft(play, "");
    const sent = yield* sentMessages;
    assert.deepStrictEqual(sent[0]?.context?.records, [record]);
    assert.strictEqual(record.label, "Terminal 1 lines 3-4");
    assert.strictEqual(record.text, "npm ERR! missing script: lint");
  }).pipe(Effect.provide(playComposer())),
);

it.effect("a send the server refuses puts its text back into the empty draft", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("Ship it"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    yield* expectDraft(play, "Ship it");
  }).pipe(
    Effect.provide(
      playComposer({
        commands: { decide: (command) => Effect.fail(refusal(command, "offline", "dispatch")) },
      }),
    ),
  ),
);

it.effect(
  "says the previous message is still sending when a draft is sent meanwhile, as apps/web [#56952]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        isSending: true,
      });
      yield* play.mounted(MountPromptEditor, edited("Carry on"));
      yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
      yield* play.mounted(MountPromptEditor, submitRequested(1, "Carry on"));
      yield* play
        .expect(Locator.text("Still sending your previous message.", { exact: false }))
        .toExist();
      assert.strictEqual((yield* sentMessages).length, 0);
      yield* TestClock.adjust("300 millis");
      yield* expectDraft(play, "Carry on");
    }).pipe(Effect.provide(playComposer())),
);

it.effect("Enter sends what the editor shows, even when its last edits arrive late", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("Ship"));
    // Under load the key press is handled before the editor's later edits are delivered.
    yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
    assert.strictEqual((yield* sentMessages).length, 0);
    yield* play.mounted(MountPromptEditor, edited("Ship the whole"));
    yield* play.mounted(MountPromptEditor, submitRequested(1, "Ship the whole thing"));
    assert.deepStrictEqual(
      (yield* sentMessages).map((message) => message.text),
      ["Ship the whole thing"],
    );
    yield* expectDraft(play, "");
  }).pipe(Effect.provide(playComposer())),
);

it.effect("a saved draft's image comes back with its thumbnail", () =>
  Effect.gen(function* () {
    const api = yield* ComposerApi.ComposerApi;
    const key = threadKey({
      environmentId: PRIMARY_ENVIRONMENT_ID,
      threadId: ThreadId.make("thread-1"),
    });
    yield* api.saveDraft(key, {
      text: "Look",
      attachments: [
        {
          type: "image",
          id: ChatAttachmentId.make("att-shot"),
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: 4,
        },
      ],
      previews: { "att-shot": "data:image/webp;base64,AAAA" },
    });
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.expect(HtmlLocator.role("button", { name: "Preview shot.png" })).toExist();
  }).pipe(Effect.provide(playComposer())),
);

it.effect("editing a queued message leaves the thread's saved draft alone", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      request: { seq: 1, ask: ComposerAsk.Replace({ id: "run-1", text: "Queued text" }) },
    });
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    assert.strictEqual(yield* editorValue, "Queued text");
    yield* play.mounted(MountPromptEditor, edited("Queued text, edited"));
    yield* TestClock.adjust("300 millis");
    yield* expectDraft(play, "");
  }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "an unsaved citation comment is in the saved draft another thread returns to [#47282]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      const citation: AssistantCitation = {
        version: 1,
        environmentId: PRIMARY_ENVIRONMENT_ID,
        threadId: ThreadId.make("thread-1"),
        messageId: MessageId.make("msg-answer"),
        text: "clamp",
        start: 6,
        end: 11,
        prefix: "Added ",
        suffix: " to src/math.ts.",
      };
      const inbox = yield* PreviewComposerInbox;
      yield* inbox.deliverCitation(ThreadId.make("thread-1"), citation);
      yield* play.mounted(MountPromptEditor, { _tag: "AnchoredCitation", start: 0 });
      yield* play.type(HtmlLocator.label("Comment on selected text"), "Why here?");

      // The composer remounts per thread, so the draft it reloads must already carry the comment.
      yield* expectDraft(
        play,
        `${serializeAssistantCitation({ ...citation, comment: "Why here?" })} `,
      );

      yield* play.click(HtmlLocator.role("button", { name: "Cancel" }));
      yield* play.click(HtmlLocator.role("button", { name: "Discard" }));
      yield* expectDraft(play, "");
    }).pipe(Effect.provide(playComposer())),
);

it.effect("Escape asks before discarding a citation comment, as apps/web [#51578]", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    const inbox = yield* PreviewComposerInbox;
    yield* inbox.deliverCitation(ThreadId.make("thread-1"), answerQuote);
    yield* play.mounted(MountPromptEditor, { _tag: "AnchoredCitation", start: 0 });
    const comment = HtmlLocator.label("Comment on selected text");
    yield* play.type(comment, "Why here?");
    yield* play.keydown(comment, "Escape");
    yield* play.expect(Locator.text("Discard your comment?", { exact: false })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Keep editing" })).toBeFocused();

    // Escape again keeps editing; the comment is still there.
    yield* play.keydown(HtmlLocator.role("button", { name: "Keep editing" }), "Escape");
    yield* play.expect(Locator.text("Discard your comment?", { exact: false })).toBeAbsent();
    yield* play.expect(comment).toHaveValue("Why here?");
    yield* play.expect(comment).toBeFocused();

    yield* play.keydown(comment, "Escape");
    yield* play.click(HtmlLocator.role("button", { name: "Discard" }));
    yield* play.expect(comment).toBeAbsent();
    yield* expectDraft(play, "");
  }).pipe(Effect.provide(playComposer())),
);

it.effect("typing saves the draft once it pauses", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("Dra"));
    yield* TestClock.adjust("200 millis");
    yield* play.mounted(MountPromptEditor, edited("Draft"));
    yield* TestClock.adjust("200 millis");
    yield* expectDraft(play, "");

    yield* TestClock.adjust("100 millis");
    yield* expectDraft(play, "Draft");
  }).pipe(Effect.provide(playComposer())),
);

it.effect("a printable key pressed with nothing focused goes into the prompt", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("Hi"));
    yield* play.press("!");
    yield* play.press("x", { editable: true });
    yield* play.expectIgnored();
    yield* TestClock.adjust("300 millis");
    yield* expectDraft(play, "Hi!");
  }).pipe(Effect.provide(playComposer())),
);

it.effect("Mod+S leaves the draft alone while a dialog or context menu is open [#46623]", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("Draft in composer"));
    yield* TestClock.adjust("300 millis");

    yield* play.press("s", { meta: true, modal: true });
    yield* expectDraft(play, "Draft in composer");

    yield* play.press("s", { meta: true });
    yield* expectDraft(play, "");
  }).pipe(Effect.provide(playComposer())),
);

it.effect("composer shortcuts do nothing while a modal dialog is open, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    const picker = HtmlLocator.role("button", { name: /^GPT-5/ });
    yield* play.press("m", { meta: true, shift: true, modal: true });
    yield* play.expectIgnored();
    yield* play.expect(picker).toHaveAttribute("aria-expanded", "false");
    yield* play.press("m", { meta: true, shift: true });
    yield* play.expect(picker).toHaveAttribute("aria-expanded", "true");
  }).pipe(Effect.provide(playComposer())),
);

it.effect("Mod+S typed in a field outside the composer leaves the draft alone [#46955]", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("Draft in composer"));
    yield* TestClock.adjust("300 millis");

    yield* play.press("s", { meta: true, editable: true });
    yield* play.expectIgnored();
    yield* expectDraft(play, "Draft in composer");
  }).pipe(Effect.provide(playComposer())),
);

it.effect("the stop shortcut shows Stop as Stopping, like a click, as apps/web [#57268]", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      isRunning: true,
      request: { seq: 1, ask: ComposerAsk.Stop() },
    });
    yield* play
      .expect(HtmlLocator.role("button", { name: "Stopping" }))
      .toHaveAttribute("disabled", "");
  }).pipe(Effect.provide(playComposer())),
);

it.effect("a staged file opens its preview with Remove, and a video gets a play tile", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    const notes = new File(["hello"], "notes.txt", { type: "text/plain" });
    const clip = new File([new Uint8Array(8)], "clip.mp4", { type: "video/mp4" });
    yield* play.drop(Locator.attr("data-chat-composer-surface", "true"), { files: [notes, clip] });
    yield* play.expect(HtmlLocator.role("button", { name: "Play clip.mp4" })).toExist();
    // A file the prompt shows inline has no tile, as in apps/web: its chip opens the preview.
    yield* play.expect(HtmlLocator.role("button", { name: "Remove notes.txt" })).toBeAbsent();
    const api = yield* ComposerApi.ComposerApi;
    const draft = yield* api.loadDraft(
      threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") }),
    );
    const text = Option.match(draft, { onNone: () => "", onSome: (d) => d.text });
    const chip = collectComposerContextReferences(text).find((ref) => ref.kind === "file");
    assert.isDefined(chip);
    yield* play.mounted(MountPromptEditor, {
      _tag: "PressedAttachment",
      contextId: chip!.contextId,
    });
    yield* play.click(HtmlLocator.role("button", { name: "Remove from draft" }));
    yield* play.expect(Locator.text("[notes.txt](t3-context:", { exact: false })).toBeAbsent();
    yield* play.expect(HtmlLocator.role("button", { name: "Play clip.mp4" })).toExist();
  }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "an app's message is queued after the turn on the thread's model, leaving the draft",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        isRunning: true,
        request: { seq: 1, ask: ComposerAsk.SendQueued({ text: "From the app" }) },
      });
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      const sent = yield* sentMessages;
      assert.strictEqual(sent.length, 1);
      assert.strictEqual(sent[0]?.text, "From the app");
      assert.deepStrictEqual(sent[0]?.dispatchMode, { type: "queue_after_active" });
      assert.strictEqual(sent[0]?.modelSelection?.model, "gpt-5");
      yield* expectDraft(play, "");
    }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "a reply names the response in a banner and sends it as context, linked from the text",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        request: {
          seq: 1,
          ask: ComposerAsk.ReplyTo({
            citation: repliedCitation,
            itemId: TurnItemId.make("item-answer"),
            subagents: [],
          }),
        },
      });
      yield* play.expect(Locator.text("Replying to", { exact: false })).toExist();
      yield* play.mounted(MountPromptEditor, edited("Why there?"));
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      yield* expectDraft(play, "");
      const [message] = yield* sentMessages;
      const [reply] = message?.context?.records ?? [];
      assert.strictEqual(reply?.kind, "response");
      assert.strictEqual(
        reply !== undefined && "citation" in reply ? reply.citation.messageId : null,
        "msg-answer",
      );
      // apps/web's wire format: the reply's reference leads the text, so its readers find it.
      assert.isDefined(reply);
      assert.strictEqual(
        message?.text,
        `${formatComposerContextReference({ kind: "response", contextId: reply.contextId, label: reply.label })} Why there?`,
      );
      yield* play.expect(Locator.text("Replying to", { exact: false })).toBeAbsent();
    }).pipe(Effect.provide(playComposer())),
);

it.effect("the stash badge sits in the banner dock and opens the stash over the prompt", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("Park this idea"));
    yield* play.press("s", { meta: true });
    const badge = HtmlLocator.role("button", { name: "Stashed prompts: 1. Open stash." });
    yield* play.click(badge);
    // apps/web gives focus back to what opened the stash once Escape closes it.
    yield* play.expectMount(ReturnStashFocus({}));
    yield* play
      .expect(HtmlLocator.role("button", { name: "Restore stashed prompt: Park this idea" }))
      .toExist();
    // Type-to-focus leaves Space to a clicked list that names it, so it scrolls.
    yield* play
      .expect(
        Locator.and(
          HtmlLocator.label("Stashed prompts"),
          Locator.attr("aria-keyshortcuts", "Space Shift+Space"),
        ),
      )
      .toExist();
  }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "the open stash's arrows move its highlight and Mod+Backspace, without Shift or Alt, deletes it [#49473]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited("First idea"));
      yield* play.press("s", { meta: true });
      yield* play.mounted(MountPromptEditor, edited("Second idea"));
      yield* play.press("s", { meta: true });
      yield* play.click(HtmlLocator.role("button", { name: "Stashed prompts: 2. Open stash." }));
      const prompt = HtmlLocator.label("Message");
      const highlighted = play.expect(Locator.attr("data-highlighted"));
      yield* highlighted.toHaveText(/Second idea/);
      yield* play.keydown(prompt, "ArrowDown");
      yield* play.expect(Locator.attr("data-highlighted")).toHaveText(/First idea/);
      yield* play.keydown(prompt, "ArrowDown");
      yield* play.expect(Locator.attr("data-highlighted")).toHaveText(/Second idea/);

      yield* play.keydown(prompt, "Backspace", { meta: true, shift: true });
      yield* play.expectIgnored();
      yield* play.keydown(prompt, "Backspace", { meta: true, alt: true });
      yield* play.expectIgnored();
      yield* play
        .expect(HtmlLocator.role("button", { name: "Restore stashed prompt: Second idea" }))
        .toExist();
      yield* play.keydown(prompt, "Backspace", { meta: true });
      yield* play
        .expect(HtmlLocator.role("button", { name: "Restore stashed prompt: Second idea" }))
        .toBeAbsent();
      yield* play
        .expect(HtmlLocator.role("button", { name: "Restore stashed prompt: First idea" }))
        .toExist();
    }).pipe(Effect.provide(playComposer())),
);

it.effect("a stashed prompt shows a listed model mention as its slug and leaves others raw", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(
      MountPromptEditor,
      edited(
        `Compare ${formatComposerModelMention("codex", "gpt-5")} with ${formatComposerModelMention("codex", "gone")}`,
      ),
    );
    yield* play.press("s", { meta: true });
    yield* play.click(HtmlLocator.role("button", { name: "Stashed prompts: 1. Open stash." }));
    yield* play
      .expect(
        HtmlLocator.role("button", {
          name: "Restore stashed prompt: Compare gpt-5 with model:codex/gone",
        }),
      )
      .toExist();
  }).pipe(Effect.provide(playComposerWithCodex({}))),
);

it.effect("a stashed Hebrew prompt opening with an English word reads right to left", () =>
  Effect.gen(function* () {
    const text = "PR נפתח עם תיקון חשוב.";
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited(text));
    yield* play.press("s", { meta: true });
    yield* play.click(HtmlLocator.role("button", { name: "Stashed prompts: 1. Open stash." }));
    yield* play.expect(Locator.text(text, { exact: false })).toHaveAttribute("dir", "rtl");
  }).pipe(Effect.provide(playComposer())),
);

it.effect("each stash replays the stash badge's pulse", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("Park this idea"));
    yield* play.press("s", { meta: true });
    yield* play
      .expect(HtmlLocator.role("button", { name: "Stashed prompts: 1. Open stash." }))
      .toHaveAttribute("class", /\banimate-stash-pulse-row\b/);
    yield* play.mounted(MountPromptEditor, edited("And this one"));
    yield* play.press("s", { meta: true });
    // The same row swaps to the twin keyframes, which restarts its animation.
    yield* play
      .expect(HtmlLocator.role("button", { name: "Stashed prompts: 2. Open stash." }))
      .toHaveAttribute("class", /\banimate-stash-pulse-row-alt\b/);
  }).pipe(Effect.provide(playComposer())),
);

// apps/web's /feedback on Codex: the session goes to OpenAI instead of the agent, and a banner
// reports it with the thread id to copy.
it.effect("/feedback on Codex uploads the session and shows the feedback thread id", () => {
  const uploads: Array<unknown> = [];
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("/feedback flaky tests"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    yield* play.expect(Locator.text("Feedback sent to OpenAI", { exact: false })).toExist();
    yield* play.expect(Locator.text("Thread ID: feedback-1", { exact: false })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Copy ID" })).toExist();
    yield* expectDraft(play, "");
    assert.strictEqual((yield* sentMessages).length, 0);
    assert.deepInclude(uploads[0], { threadId: "thread-1", reason: "flaky tests" });

    yield* play.click(HtmlLocator.role("button", { name: "Dismiss feedback notice" }));
    yield* play.expect(Locator.text("Feedback sent to OpenAI", { exact: false })).toBeAbsent();
  }).pipe(
    Effect.provide(
      playComposer({
        shell: {
          threads: [
            thread({
              id: "thread-1",
              projectId: "proj-1",
              activeProviderThreadId: "codex-thread-1",
            }),
          ],
        },
        answers: {
          [WS_METHODS.providerUploadFeedback]: (request) => {
            uploads.push(request);
            return { feedbackId: "feedback-1" };
          },
        },
      }),
    ),
  );
});

it.effect(
  "a :skill pick puts the skill file's instructions in the draft, as apps/web [#45126]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited("Then :read"));
      yield* play.click(HtmlLocator.role("option", { name: /readme/i }));
      yield* expectDraft(
        play,
        "Then # codething-mvp\n\nA minimal GUI for coding agents.\n\n## Getting started\n\nRun `vp i` and then `vp run dev`.\n",
      );
    }).pipe(
      Effect.provide(
        playComposerWithCodex(
          { skills: [{ name: "readme", path: "README.md", enabled: true }] },
          { workspace: { files: WORKSPACE_FILES } },
        ),
      ),
    ),
);

it.effect(
  "/secret adds a key from a dialog where it was typed, saved out of chat, as apps/web [#60929]",
  () => {
    const key = `sk-or-v1-${"0123456789abcdef".repeat(4)}`;
    return Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        previewFiles: {
          threadId: ThreadId.make("thread-1"),
          offered: false,
          operate: true,
          ready: true,
        },
        storesPastedSecrets: true,
      });
      // Not only at the start: the key goes where `/secret` was typed.
      yield* play.mounted(MountPromptEditor, edited("Use /sec"));
      yield* play.click(HtmlLocator.role("option", { name: /\/secret/ }));
      yield* play.expect(HtmlLocator.role("dialog", { name: "Add a secret" })).toExist();
      yield* expectDraft(play, "Use ");
      const add = HtmlLocator.role("button", { name: "Add to message" });
      yield* play.expect(add).toBeDisabled();
      // A pasted `NAME=value` line names the key, and saves only the value.
      const value = HtmlLocator.label("Value");
      yield* play.type(value, `OPENROUTER_API_KEY=${key}`);
      yield* play.expect(HtmlLocator.label("Name")).toHaveValue("OPENROUTER_API_KEY");
      // The value is masked until its reveal button is pressed.
      const reveal = HtmlLocator.role("button", { name: "Show Value" });
      yield* play.expect(value).toHaveAttribute("type", "password");
      yield* play.click(reveal);
      yield* play.expect(reveal).toHaveAttribute("aria-pressed", "true");
      yield* play.expect(value).toHaveAttribute("type", "text");
      yield* play.click(reveal);
      yield* play.expect(reveal).toHaveAttribute("aria-pressed", "false");
      yield* play.expect(value).toHaveAttribute("type", "password");
      yield* play.expect(value).toHaveValue(`OPENROUTER_API_KEY=${key}`);
      yield* play.click(add);
      yield* play.expect(HtmlLocator.role("dialog", { name: "Add a secret" })).toBeAbsent();
      yield* expectDraft(
        play,
        `Use OPENROUTER_API_KEY (saved in \`/state/secrets/files/${"1".padStart(32, "0")}\`; read it inside commands and never print it) `,
      );
      assert.deepStrictEqual(server.secrets.stored, [
        { threadId: ThreadId.make("thread-1"), value: key },
      ]);
    }).pipe(Effect.provide(playComposer()));
  },
);

it.effect(
  "Secure key stores a pasted key and puts only its file reference in the draft, as apps/web",
  () => {
    const key = `sk-or-v1-${"0123456789abcdef".repeat(4)}`;
    return Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        previewFiles: {
          threadId: ThreadId.make("thread-1"),
          offered: false,
          operate: true,
          ready: true,
        },
        storesPastedSecrets: true,
      });
      yield* play.mounted(MountPromptEditor, edited("Use it"));
      yield* play.mounted(MountPromptEditor, {
        _tag: "PastedSecrets",
        keys: [{ name: "OPENROUTER_API_KEY", value: Redacted.make(key), text: Redacted.make(key) }],
      });
      yield* play.expect(HtmlLocator.role("button", { name: "OPENROUTER_API_KEY" })).toExist();
      yield* play
        .expect(
          HtmlLocator.role("button", { name: "Secure or remove pending keys before sending." }),
        )
        .toBeDisabled();
      yield* play.press("s", { meta: true });
      yield* play
        .expect(Locator.text("Secure or remove pending keys before stashing.", { exact: false }))
        .toExist();
      yield* play
        .expect(HtmlLocator.role("button", { name: "Stashed prompts: 1. Open stash." }))
        .toBeAbsent();
      yield* play.click(HtmlLocator.role("button", { name: "Secure key" }));
      yield* play.expect(HtmlLocator.role("button", { name: "Secure key" })).toBeAbsent();
      yield* play
        .expect(
          Locator.text(
            `Use it OPENROUTER_API_KEY (saved in \`/state/secrets/files/${"1".padStart(32, "0")}\`; read it inside commands and never print it)`,
            { exact: false },
          ),
        )
        .toExist();
      yield* play.expect(Locator.text(key, { exact: false })).toBeAbsent();
      assert.deepStrictEqual(server.secrets.stored, [
        { threadId: ThreadId.make("thread-1"), value: key },
      ]);
      // The saved key's file is on this machine, so its stash entry restores only here.
      yield* play.press("s", { meta: true });
      yield* play
        .expect(HtmlLocator.role("button", { name: "Stashed prompts: 1. Open stash." }))
        .toExist();
      const [entry] = yield* (yield* ComposerApi.ComposerApi).listStash;
      assert.strictEqual(entry?.secretEnvironmentId, PRIMARY_ENVIRONMENT_ID);
    }).pipe(Effect.provide(playComposer()));
  },
);

it.effect("a parent's ask edits the draft once and is acknowledged by its seq", () =>
  Effect.gen(function* () {
    const request = { seq: 3, ask: ComposerAsk.Insert({ text: "Review this" }) };
    const play = yield* HtmlPlay.make(HostedComposer, { ...threadComposerProps, request });
    yield* TestClock.adjust("300 millis");
    yield* expectDraft(play, "Review this");
    assert.deepStrictEqual(
      play.root.emitted.filter((event) => event._tag === "HandledRequest"),
      [ComposerEvents.HandledRequest({ seq: 3 })],
    );
    // The same ask again, as a parent re-renders before it clears it, edits nothing more.
    play.root.setProps({ ...threadComposerProps, request });
    yield* TestClock.adjust("300 millis");
    yield* expectDraft(play, "Review this");
  }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "Edit from here puts a message's terminal excerpt back under its chip, which goes with the send, as apps/web",
  () =>
    Effect.gen(function* () {
      const terminal = terminalContextRecord({
        id: "t-1",
        terminalId: "term-1",
        terminalLabel: "Terminal 1",
        lineStart: 3,
        lineEnd: 3,
        text: "npm ERR!",
      });
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        request: {
          seq: 1,
          ask: ComposerAsk.Insert({
            text: `Why ${formatComposerContextReference(terminal)}`,
            context: [terminal],
          }),
        },
      });
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      assert.deepStrictEqual((yield* sentMessages)[0]?.context?.records, [terminal]);
    }).pipe(Effect.provide(playComposer())),
);

it.effect("a stash naming an unlinked machine's thread stays put, as apps/web", () =>
  Effect.gen(function* () {
    const api = yield* ComposerApi.ComposerApi;
    yield* api.saveStash({
      text: "Compare with that thread",
      attachments: [],
      context: {
        annotations: [],
        threadMentions: [
          {
            threadId: ThreadId.make("thread-far"),
            title: "Far",
            environmentId: EnvironmentId.make("env-elsewhere"),
          },
        ],
        replyTo: null,
      },
    });
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.click(HtmlLocator.role("button", { name: "Stashed prompts: 1. Open stash." }));
    yield* play.click(
      HtmlLocator.role("button", { name: "Restore stashed prompt: Compare with that thread" }),
    );
    yield* play
      .expect(
        Locator.text("Stashed thread mentions belong to another environment", { exact: false }),
      )
      .toExist();
    yield* expectDraft(play, "");
    assert.lengthOf(yield* api.listStash, 1);
  }).pipe(Effect.provide(playComposer())),
);

it.effect("a template's Use template adds its prompt once at the draft's end, as apps/web", () =>
  Effect.gen(function* () {
    const template = {
      artifactKind: "presentation" as const,
      displayName: "Q4 deck",
      skillDirectory: "/skills/deck",
      skillName: "artifact-template-deck",
    };
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("Hi"));
    const prompt = "Hi Create a presentation using the $artifact-template-deck template about…";
    play.root.setProps({
      ...threadComposerProps,
      request: { seq: 4, ask: ComposerAsk.UseArtifactTemplate({ template }) },
    });
    yield* TestClock.adjust("300 millis");
    yield* expectDraft(play, prompt);
    // Used again, the template is already at the end.
    play.root.setProps({
      ...threadComposerProps,
      request: { seq: 5, ask: ComposerAsk.UseArtifactTemplate({ template }) },
    });
    yield* TestClock.adjust("300 millis");
    yield* expectDraft(play, prompt);
    assert.deepStrictEqual(
      play.root.emitted.filter((event) => event._tag === "HandledRequest"),
      [ComposerEvents.HandledRequest({ seq: 4 }), ComposerEvents.HandledRequest({ seq: 5 })],
    );
  }).pipe(Effect.provide(playComposer())),
);

it.effect("a recalled message ending in a file chip gets the space that keeps it a chip", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      promptHistory: ["Check @README.md"],
    });
    yield* play.keydown(HtmlLocator.label("Message"), "ArrowUp");
    yield* TestClock.adjust("300 millis");
    yield* expectDraft(play, "Check @README.md ");
  }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "a linked prompt fills an empty draft, warning first about the hidden characters it lost",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        request: placePrompt(1, 2),
      });
      yield* play
        .expect(
          Locator.text("This prompt had hidden characters, it may be malicious", { exact: false }),
        )
        .toExist();
      yield* play
        .expect(
          Locator.text("T3 Code removed 2 hidden characters. Read the prompt before you send it.", {
            exact: false,
          }),
        )
        .toExist();
      yield* play.expect(Locator.text("Prompt added from a link", { exact: false })).toExist();
      yield* expectDraft(play, "Review the diff");
      assert.deepStrictEqual(handledRequests(play), [ComposerEvents.HandledRequest({ seq: 1 })]);
    }).pipe(Effect.provide(playComposer())),
);

it.effect("a link that failed to open says why and leaves the draft", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      request: { seq: 1, ask: ComposerAsk.LinkedPromptFailed({ message: "The link expired." }) },
    });
    yield* play
      .expect(Locator.text("Could not open the linked prompt", { exact: false }))
      .toExist();
    yield* play.expect(Locator.text("The link expired.", { exact: false })).toExist();
    yield* expectDraft(play, "");
    assert.deepStrictEqual(handledRequests(play), [ComposerEvents.HandledRequest({ seq: 1 })]);
  }).pipe(Effect.provide(playComposer())),
);

it.effect("the queue's Cancel ends a queued-message edit and brings the draft back", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("My draft"));
    yield* TestClock.adjust("300 millis");
    play.root.setProps({
      ...threadComposerProps,
      request: { seq: 1, ask: ComposerAsk.Replace({ id: "run-1", text: "Queued text" }) },
    });
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    assert.strictEqual(yield* editorValue, "Queued text");
    play.root.setProps({
      ...threadComposerProps,
      request: { seq: 2, ask: ComposerAsk.CancelReplacement() },
    });
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    assert.strictEqual(yield* editorValue, "My draft");
    assert.deepStrictEqual(
      play.root.emitted.filter(
        (event) => event._tag === "HandledRequest" || event._tag === "CancelledReplacement",
      ),
      [
        ComposerEvents.HandledRequest({ seq: 1 }),
        ComposerEvents.CancelledReplacement({ id: "run-1" }),
        ComposerEvents.HandledRequest({ seq: 2 }),
      ],
    );
  }).pipe(Effect.provide(playComposer())),
);

it.effect("a standalone command that fails says so and leaves the draft", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("half a thought"));
    play.root.setProps({
      ...threadComposerProps,
      request: {
        seq: 1,
        ask: ComposerAsk.SendCommand({
          text: "/goal resume",
          failureMessage: "Failed to resume goal.",
        }),
      },
    });
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    assert.deepStrictEqual(
      play.root.emitted.filter((event) => event._tag === "FailedSendCommand"),
      // The server's reason, when it gives one, says more than the command's fallback.
      [ComposerEvents.FailedSendCommand({ message: "offline" })],
    );
    assert.strictEqual(yield* editorValue, "half a thought");
  }).pipe(
    Effect.provide(
      playComposer({
        commands: { decide: (command) => Effect.fail(refusal(command, "offline", "dispatch")) },
      }),
    ),
  ),
);

it.effect.each([
  { why: "another send is on its way", props: { isSending: true } },
  { why: "the provider is gone", props: { provider: ProviderInstanceId.make("gone") } },
])("a standalone command sends nothing while $why", ({ props }) =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, { ...threadComposerProps, ...props });
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    play.root.setProps({
      ...threadComposerProps,
      ...props,
      request: {
        seq: 1,
        ask: ComposerAsk.SendCommand({
          text: "/goal clear",
          failureMessage: "Failed to clear goal.",
        }),
      },
    });
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    assert.deepStrictEqual(
      play.root.emitted.filter((event) => event._tag === "HandledRequest"),
      [ComposerEvents.HandledRequest({ seq: 1 })],
    );
    assert.deepStrictEqual(yield* commandTypes, []);
  }).pipe(Effect.provide(playComposer())),
);

// apps/web's sendStandaloneCommand returns while the composer has no provider to send on, and
// nothing retries it once the providers load.
it.effect(
  "a standalone command asked for before the providers load is dropped, as apps/web",
  () => {
    const loaded = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        request: {
          seq: 1,
          ask: ComposerAsk.SendCommand({
            text: "/goal clear",
            failureMessage: "Failed to clear goal.",
          }),
        },
      });
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      assert.deepStrictEqual(
        play.root.emitted.filter((event) => event._tag === "HandledRequest"),
        [ComposerEvents.HandledRequest({ seq: 1 })],
      );
      yield* Deferred.succeed(loaded, undefined);
      yield* play.expect(HtmlLocator.role("button", { name: "Submit message" })).toExist();
      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(yield* commandTypes, []);
      assert.deepStrictEqual(
        play.root.emitted.filter((event) => event._tag === "FailedSendCommand"),
        [],
      );
    }).pipe(
      Effect.provide(playComposer({ transport: (host) => host.setDeferInitialConfig(loaded) })),
    );
  },
);

it.effect("deleting the last stashed prompt closes the drawer, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("First idea"));
    yield* play.press("s", { meta: true });
    yield* play.mounted(MountPromptEditor, edited("Second idea"));
    yield* play.press("s", { meta: true });
    yield* play.click(HtmlLocator.role("button", { name: "Stashed prompts: 2. Open stash." }));
    const remove = HtmlLocator.role("button", { name: "Delete stashed prompt" });
    yield* play.click(Locator.inside(Locator.attr("data-highlighted"), remove));
    yield* play
      .expect(HtmlLocator.role("button", { name: "Restore stashed prompt: First idea" }))
      .toExist();
    yield* play.click(remove);
    yield* play
      .expect(HtmlLocator.role("button", { name: /^Restore stashed prompt/ }))
      .toBeAbsent();
    yield* play.expect(HtmlLocator.role("button", { name: /^Stashed prompts/ })).toBeAbsent();
  }).pipe(Effect.provide(playComposer())),
);

it.effect("deleting a stashed prompt keeps the next row highlighted, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    for (const idea of ["First idea", "Second idea", "Third idea"]) {
      yield* play.mounted(MountPromptEditor, edited(idea));
      yield* play.press("s", { meta: true });
    }
    yield* play.click(HtmlLocator.role("button", { name: "Stashed prompts: 3. Open stash." }));
    const prompt = HtmlLocator.label("Message");
    const highlighted = (idea: string) =>
      Locator.inside(
        Locator.attr("data-highlighted"),
        HtmlLocator.role("button", { name: `Restore stashed prompt: ${idea}` }),
      );
    yield* play.expect(highlighted("Third idea")).toExist();
    yield* play.keydown(prompt, "ArrowDown");
    yield* play.expect(highlighted("Second idea")).toExist();
    yield* play.keydown(prompt, "Backspace", { meta: true });
    yield* play.expect(highlighted("First idea")).toExist();
    // The last row deleted hands the highlight to the one before it.
    yield* play.keydown(prompt, "Backspace", { meta: true });
    yield* play.expect(highlighted("Third idea")).toExist();
  }).pipe(Effect.provide(playComposer())),
);

it.effect("every thread's composer shows the one stash, and closes it once emptied elsewhere", () =>
  Effect.gen(function* () {
    // apps/web keeps one stash store: a thread left in the background reads it as it changes.
    const here = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    const away = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      threadId: ThreadId.make("thread-2"),
    });
    const badge = HtmlLocator.role("button", { name: "Stashed prompts: 1. Open stash." });
    yield* here.mounted(MountPromptEditor, edited("Park this idea"));
    yield* here.press("s", { meta: true });
    yield* here.click(badge);
    yield* away.click(badge);

    yield* away.click(HtmlLocator.role("button", { name: "Delete stashed prompt" }));
    yield* here
      .expect(HtmlLocator.role("button", { name: /^Restore stashed prompt/ }))
      .toBeAbsent();
    yield* here.expect(HtmlLocator.role("button", { name: /^Stashed prompts/ })).toBeAbsent();
    yield* here.expect(Locator.attr("data-slot", "composer-stash-menu")).toBeAbsent();
  }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "a large paste in a queued-message edit gets its own filename, as apps/web [#53878]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        request: {
          seq: 1,
          ask: ComposerAsk.Replace({
            id: "run-1",
            text: "Queued text",
            attachments: [
              {
                type: "file",
                id: ChatAttachmentId.make("attachment-1"),
                name: "pasted-text.txt",
                mimeType: "text/plain",
                sizeBytes: 40_000,
              },
            ],
          }),
        },
      });
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      yield* play.mounted(MountPromptEditor, longPaste());
      yield* play
        .expect(Locator.text("[pasted-text-2.txt](t3-context:", { exact: false }))
        .toExist();
    }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "a standalone command shows as sent while it dispatches, and its failure is the thread's",
  () => {
    const refused = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      play.root.setProps({
        ...threadComposerProps,
        request: {
          seq: 1,
          ask: ComposerAsk.SendCommand({
            text: "/goal clear",
            failureMessage: "Failed to clear goal.",
          }),
        },
      });
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      assert.deepStrictEqual(yield* queuedRows, [{ text: "/goal clear", held: true }]);
      yield* Deferred.succeed(refused, undefined);
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      assert.deepStrictEqual(yield* queuedRows, []);
      assert.isTrue(play.root.emitted.some((event) => event._tag === "FailedSendCommand"));
    }).pipe(
      Effect.provide(
        playComposer({
          commands: {
            decide: (command) =>
              Deferred.await(refused).pipe(
                Effect.andThen(Effect.fail(refusal(command, "offline", "dispatch"))),
              ),
          },
        }),
      ),
    );
  },
);

it.effect("a stashed prompt keeps the context its chips cite, and brings it back", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    const inbox = yield* PreviewComposerInbox;
    yield* play.mounted(MountPromptEditor, edited("Look at this "));
    yield* inbox.deliverTerminal(ThreadId.make("thread-1"), BUILD_FAILURE);
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    yield* play.press("s", { meta: true });
    assert.strictEqual(yield* editorValue, "");
    yield* play.click(HtmlLocator.role("button", { name: /^Stashed prompts: 1/ }));
    yield* play.click(
      HtmlLocator.role("button", { name: /^Restore stashed prompt: Look at this/ }),
    );
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    const [sent] = (yield* PlayServers).primary.commands.messages();
    assert.deepStrictEqual(sent?.context?.records, [BUILD_FAILURE]);
  }).pipe(Effect.provide(playComposer())),
);

const toJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const SavedFile = Schema.fromJsonString(
  Schema.Struct({
    state: Schema.Struct({
      draftsByThreadKey: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
      entries: Schema.optional(Schema.Array(Schema.Unknown)),
    }),
  }),
);
const decodeSavedFile = Schema.decodeUnknownSync(SavedFile);
// apps/web's composer drafts and prompt stash, which both apps keep.
const DRAFTS_KEY = "t3code:composer-drafts:v1";
const THREAD_DRAFT = `${PRIMARY_ENVIRONMENT_ID}:thread-1`;
const savedDrafts = (drafts: Readonly<Record<string, unknown>>) =>
  toJson({
    state: {
      draftsByThreadKey: drafts,
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    },
    version: 9,
  });
const stashOf = (entries: ReadonlyArray<unknown>) => toJson({ version: 2, state: { entries } });
const stashEntry = (id: string, prompt: string) => ({
  id,
  createdAt: "2026-12-02T00:00:00.000Z",
  prompt,
  attachments: [],
  droppedImageNames: [],
});
const restoreButtons = HtmlLocator.role("button", { name: /^Restore stashed prompt: / });

it.effect(
  "the stash lists the prompts apps/web stashed, and one taken leaves the stash both apps keep",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.click(HtmlLocator.role("button", { name: "Stashed prompts: 2. Open stash." }));
      const restore = (text: RegExp) =>
        HtmlLocator.role("button", { name: new RegExp(`^Restore stashed prompt: ${text.source}`) });
      yield* play.expect(restore(/older/)).toExist();
      yield* play.click(restore(/Stashed/));
      yield* play
        .expect(HtmlLocator.role("button", { name: "Stashed prompts: 1. Open stash." }))
        .toExist();
      // The entry this app can't read stays for apps/web.
      const stash = decodeSavedFile((yield* storedLocally).local?.[APPS_WEB_STASH_KEY]);
      assert.deepStrictEqual(
        stash.state.entries?.map((entry) => (entry as { readonly id: unknown }).id),
        ["stash-2", 3],
      );
    }).pipe(
      Effect.provide(
        composerApp({
          url: "/threads/thread-1",
          storage: { local: { [APPS_WEB_STASH_KEY]: toJson(appsWebPromptStash) } },
        }),
      ),
    ),
);

it.effect(
  "the stash follows another tab, emptying when site data is cleared but kept when storage can't be read, as apps/web [#51947]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      const badge = (count: number) =>
        HtmlLocator.role("button", { name: `Stashed prompts: ${count}. Open stash.` });
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      yield* writeFromAnotherTab(APPS_WEB_STASH_KEY, stashOf([stashEntry("other-1", "x")]));
      yield* play.expect(badge(1)).toExist();
      yield* setStorageUnreadable(true);
      yield* writeFromAnotherTab(APPS_WEB_STASH_KEY, stashOf([]));
      yield* play.expect(badge(1)).toExist();
      yield* setStorageUnreadable(false);
      yield* writeFromAnotherTab("unrelated", "1");
      yield* play.expect(badge(1)).toExist();
      yield* writeFromAnotherTab(null, null);
      yield* play.expect(HtmlLocator.role("button", { name: /^Stashed prompts/ })).toBeAbsent();
      yield* play.expect(restoreButtons).toBeAbsent();
    }).pipe(Effect.provide(playComposer())),
);

// An image another tab uploaded, as this app saves one: its bytes, kept by its upload.
const OTHER_TAB_IMAGE = {
  id: "first",
  name: "image.png",
  mimeType: "image/png",
  sizeBytes: 1,
  dataUrl: "data:image/png;base64,AA==",
  attachmentId: "first",
};
/** A composer's saved draft, by apps/web's key; null when there is none. */
const savedEntry = (key: string) =>
  Effect.map(storedLocally, (stored) => {
    const raw = stored.local?.[DRAFTS_KEY];
    if (raw === undefined) return null;
    const entry = decodeSavedFile(raw).state.draftsByThreadKey?.[key] ?? null;
    return withSavedPictures(stored.local, entry);
  });
const savedDraft = savedEntry(THREAD_DRAFT);
const promptOf = (entry: unknown) =>
  entry === null ? null : (entry as { readonly prompt: string }).prompt;

it.effect(
  "a draft full storage refuses warns once to copy the text, and is saved once storage takes it, as apps/web (#69828)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      const warning = Locator.inside(shownToast, Locator.text("Draft not saved"));
      yield* play.mounted(MountPromptEditor, edited("saved"));
      yield* TestClock.adjust("300 millis");
      assert.strictEqual(promptOf(yield* savedDraft), "saved");
      yield* play.expect(warning).toBeAbsent();

      yield* setStorageRefuses((key) => key === DRAFTS_KEY);
      yield* play.mounted(MountPromptEditor, edited("saved, then edited"));
      yield* TestClock.adjust("300 millis");
      assert.strictEqual(promptOf(yield* savedDraft), "saved");
      yield* play.expect(warning).toExist();

      // Hiding the page saves the refused draft again, as apps/web's unload flush does.
      yield* setStorageRefuses(null);
      yield* TestHost.setVisible(false);
      yield* TestClock.adjust("300 millis");
      assert.strictEqual(promptOf(yield* savedDraft), "saved, then edited");
    }).pipe(Effect.provide(composerApp({ url: "/threads/thread-1" }))),
);

it.effect(
  "a new picture storage cannot hold leaves the text beside it saved without a warning, as apps/web (#69828)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* setStorageRefuses((key) => key.startsWith(APPS_WEB_DRAFT_IMAGE_PREFIX));
      yield* play.mounted(MountPromptEditor, edited("text beside it "));
      yield* play.drop(surface, { files: [pngFile("shot.png")] });
      yield* play
        .expect(HtmlLocator.role("button", { name: "Draft attachment may not persist" }))
        .toExist();
      yield* TestClock.adjust("1 second");
      assert.match(promptOf(yield* savedDraft) ?? "", /^text beside it/);
      yield* play.expect(Locator.inside(shownToast, Locator.text("Draft not saved"))).toBeAbsent();
    }).pipe(Effect.provide(playComposer({ attachments: { upload: () => Effect.never } }))),
);

it.effect(
  "a draft open in two tabs keeps what each tab changed, and waits out unreadable storage, as apps/web [#56802] [#56835]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      assert.strictEqual(yield* editorValue, "draft");
      // The other tab attached an image to the same draft.
      yield* writeFromAnotherTab(
        DRAFTS_KEY,
        savedDrafts({
          [THREAD_DRAFT]: {
            prompt: "draft",
            attachments: [OTHER_TAB_IMAGE],
            previews: { first: "data:image/png;base64,AA==" },
          },
        }),
      );
      yield* play.mounted(MountPromptEditor, edited("edited draft"));
      yield* TestClock.adjust("300 millis");
      assert.deepStrictEqual(yield* savedDraft, {
        prompt: "edited draft",
        attachments: [OTHER_TAB_IMAGE],
        previews: { first: "data:image/png;base64,AA==" },
      });
      // While storage can't be read, nothing is written over what the other tab may hold.
      yield* setStorageUnreadable(true);
      yield* play.mounted(MountPromptEditor, edited("edited again"));
      yield* TestClock.adjust("300 millis");
      yield* setStorageUnreadable(false);
      assert.strictEqual(promptOf(yield* savedDraft), "edited draft");
      yield* play.mounted(MountPromptEditor, edited("edited again!"));
      yield* TestClock.adjust("300 millis");
      assert.deepInclude(yield* savedDraft, {
        prompt: "edited again!",
        attachments: [OTHER_TAB_IMAGE],
      });
    }).pipe(
      Effect.provide(
        composerApp({
          url: "/threads/thread-1",
          storage: {
            local: {
              [DRAFTS_KEY]: savedDrafts({ [THREAD_DRAFT]: { prompt: "draft", attachments: [] } }),
            },
          },
        }),
      ),
    ),
);

it.effect(
  "a message typed after a send takes none of the sent message's images from another tab",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited("Ship it"));
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      // Another tab still holds the sent message with its image.
      yield* writeFromAnotherTab(
        DRAFTS_KEY,
        savedDrafts({ [THREAD_DRAFT]: { prompt: "Ship it", attachments: [OTHER_TAB_IMAGE] } }),
      );
      yield* play.mounted(MountPromptEditor, edited("follow-up"));
      yield* TestClock.adjust("300 millis");
      assert.deepStrictEqual(yield* savedDraft, { prompt: "follow-up", attachments: [] });
    }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "a held send's message is saved when the tab closes before its upload lands, and dropped after, as apps/web [#56406]",
  () => {
    const uploaded = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited("Read my notes "));
      yield* play.drop(surface, { files: [new File(["notes"], "notes.txt")] });
      yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
      yield* play.mounted(MountPromptEditor, submitRequested(1, yield* editorValue));
      assert.strictEqual(yield* savedDraft, null);
      yield* firePageEvent("pagehide");
      assert.match(promptOf(yield* savedDraft) ?? "", /^Read my notes /);
      // A page kept for back navigation drops the copy once the send is over.
      yield* Deferred.succeed(uploaded, undefined);
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      assert.lengthOf((yield* PlayServers).primary.commands.messages(), 1);
      assert.strictEqual(yield* savedDraft, null);
    }).pipe(
      Effect.provide(
        playComposer({ attachments: { upload: () => Effect.as(Deferred.await(uploaded), 200) } }),
      ),
    );
  },
);

// ThreadView moves the draft when a thread continues on another machine; here, the move itself.
it.effect(
  "an unsent draft follows its thread to another machine, unless one waits there, as apps/web [#59951]",
  () =>
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      yield* api.moveDraft("here", "there");
      yield* api.moveDraft("busy", "taken");
      assert.isNull(yield* savedEntry("here"));
      assert.strictEqual(promptOf(yield* savedEntry("there")), "unsent");
      assert.strictEqual(promptOf(yield* savedEntry("busy")), "mine");
      assert.strictEqual(promptOf(yield* savedEntry("taken")), "theirs");

      // Its context and pasted keys go too, even with no text beside them.
      const registry = yield* AtomRegistry.AtomRegistry;
      const from = threadKey({
        environmentId: PRIMARY_ENVIRONMENT_ID,
        threadId: ThreadId.make("a"),
      });
      const to = threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("b") });
      const mention = { threadId: ThreadId.make("thread-x"), title: "Other thread" };
      writeDraftContext(from, { annotations: [], threadMentions: [mention], replyTo: null });
      const pasted = {
        id: 1,
        name: "OPENAI_API_KEY",
        value: Redacted.make("sk-fake-0123456789"),
        text: Redacted.make("OPENAI_API_KEY=sk-fake-0123456789"),
      };
      registry.set(DraftPendingKeys.family(from), [pasted]);
      yield* api.moveDraft(from, to);
      assert.deepStrictEqual(readDraftContext(to).threadMentions, [mention]);
      assert.deepStrictEqual(readDraftContext(from).threadMentions, []);
      assert.deepStrictEqual(registry.get(DraftPendingKeys.family(to)), [pasted]);
      assert.deepStrictEqual(registry.get(DraftPendingKeys.family(from)), []);
    }).pipe(
      Effect.provide(
        composerApp({
          storage: {
            local: {
              [DRAFTS_KEY]: savedDrafts({
                here: { prompt: "unsent", attachments: [] },
                busy: { prompt: "mine", attachments: [] },
                taken: { prompt: "theirs", attachments: [] },
              }),
            },
          },
        }),
      ),
    ),
);

const chipTitles = Effect.map(editorChips, (chips) =>
  chips.map((chip) => chip.thread?.title ?? chip.title),
);

it.effect(
  "a draft saved here is in apps/web's drafts, and the next page load opens it again with its upload",
  () =>
    Effect.gen(function* () {
      const saved = yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
        yield* play.mounted(MountPromptEditor, edited("Read my notes "));
        yield* play.drop(surface, { files: [new File(["notes"], "notes.txt")] });
        yield* play.expect(HtmlLocator.label("Message")).toExist();
        yield* TestClock.adjust("1 second");
        const upload = (yield* PlayServers).primary.attachments.uploads[0]?.attachmentId;
        const entry = yield* savedDraft;
        assert.match(promptOf(entry) ?? "", /^Read my notes /);
        // As apps/web keeps an uploaded file: by its upload, on its machine.
        assert.deepInclude((entry as { readonly files: ReadonlyArray<unknown> }).files[0], {
          name: "notes.txt",
          attachmentId: upload,
          environmentId: PRIMARY_ENVIRONMENT_ID,
        });
        return yield* storedLocally;
      }).pipe(Effect.provide(playComposer()));

      yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
        yield* play.expect(HtmlLocator.label("Message")).toExist();
        assert.match(yield* editorValue, /^Read my notes /);
        assert.include(yield* chipTitles, "notes.txt");
        // Landed already: nothing goes up again.
        assert.lengthOf((yield* PlayServers).primary.attachments.uploads, 0);
      }).pipe(
        Effect.provide(
          composerApp({ url: "/threads/thread-1", storage: { local: saved.local ?? {} } }),
        ),
      );
    }),
);

it.effect("a draft apps/web saved opens in this composer: its text, files and context", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    assert.match(yield* editorValue, /^Look at /);
    const titles = yield* chipTitles;
    for (const title of [
      "shot.png",
      "notes.md",
      "big.zip",
      "Fix the build",
      "Laptop",
      "Terminal 1\nnpm test\nok",
    ]) {
      assert.include(titles, title);
    }
  }).pipe(
    Effect.provide(
      composerApp({
        url: "/threads/thread-1",
        storage: { local: { [DRAFTS_KEY]: toJson(appsWebComposerDrafts) } },
      }),
    ),
  ),
);

it.effect("a prompt stashed with a thread mention keeps it in the stash both apps read", () =>
  Effect.gen(function* () {
    const api = yield* ComposerApi.ComposerApi;
    const mention = { threadId: ThreadId.make("thread-9"), title: "Fix the build" };
    yield* api.saveStash({
      text: "See this",
      attachments: [],
      context: { annotations: [], threadMentions: [mention], replyTo: null },
    });
    const [entry] = yield* api.listStash;
    assert.deepStrictEqual(entry?.context?.threadMentions, [
      { ...mention, environmentId: PRIMARY_ENVIRONMENT_ID },
    ]);
  }).pipe(Effect.provide(playComposer())),
);

const PNG_DATA_URL = `data:image/png;base64,${btoa(String.fromCharCode(...ONE_PIXEL_PNG))}`;
/** The missing picture keeps its chip, so a draft that still held it would save it again. */
const goneChip = formatComposerContextReference({
  kind: "image",
  contextId: toKindScopedComposerContextId("image", "img-2"),
  label: "gone.png",
});
const PICTURE_KEY = `${APPS_WEB_DRAFT_IMAGE_PREFIX}picture-1`;
/** The keys of apps/web's picture entries the page's storage holds. */
const pictureKeys = (local: Readonly<Record<string, string>> | undefined) =>
  Object.keys(local ?? {}).filter((key) => key.startsWith(APPS_WEB_DRAFT_IMAGE_PREFIX));
/** The picture key the thread's saved draft names, as saved. */
const savedPictureKey = Effect.map(storedLocally, (stored) => {
  const entry = decodeSavedFile(stored.local?.[DRAFTS_KEY] ?? "").state.draftsByThreadKey?.[
    THREAD_DRAFT
  ] as { readonly attachments?: ReadonlyArray<{ readonly dataUrl?: string }> } | undefined;
  return entry?.attachments?.[0]?.dataUrl;
});

it.effect(
  "a picture apps/web saved in its own storage entry comes back and uploads, and one whose entry is gone is dropped, as apps/web (#65463)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(
        (yield* PlayServers).primary.attachments.uploads.map(({ contentType, size }) => ({
          contentType,
          size,
        })),
        [{ contentType: "image/png", size: ONE_PIXEL_PNG.length }],
      );
      assert.include(yield* chipTitles, "shot.png");
      yield* play.mounted(MountPromptEditor, edited(`Look at ${imageChip} ${goneChip} now`));
      yield* TestClock.adjust("1 second");
      const saved = (yield* savedDraft) as {
        readonly attachments: ReadonlyArray<{ readonly name: string; readonly dataUrl: unknown }>;
      };
      assert.deepStrictEqual(
        saved.attachments.map(({ name, dataUrl }) => ({ name, dataUrl })),
        [{ name: "shot.png", dataUrl: PNG_DATA_URL }],
      );
    }).pipe(
      Effect.provide(
        composerApp({
          url: "/threads/thread-1",
          storage: {
            local: {
              [DRAFTS_KEY]: savedDrafts({
                [THREAD_DRAFT]: {
                  prompt: `Look at ${imageChip} ${goneChip}`,
                  attachments: [
                    {
                      id: "img-1",
                      name: "shot.png",
                      mimeType: "image/png",
                      sizeBytes: ONE_PIXEL_PNG.length,
                      dataUrl: PICTURE_KEY,
                    },
                    {
                      id: "img-2",
                      name: "gone.png",
                      mimeType: "image/png",
                      sizeBytes: ONE_PIXEL_PNG.length,
                      dataUrl: `${APPS_WEB_DRAFT_IMAGE_PREFIX}missing`,
                    },
                  ],
                },
              }),
              [PICTURE_KEY]: PNG_DATA_URL,
            },
          },
        }),
      ),
    ),
);

it.effect(
  "a picture is saved once in its own storage entry, which text edits leave alone, as apps/web (#65463)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited("Look "));
      yield* play.drop(surface, { files: [pngFile("shot.png")] });
      yield* play.expect(HtmlLocator.role("button", { name: "Remove shot.png" })).toExist();
      yield* TestClock.adjust("1 second");
      const key = (yield* savedPictureKey) ?? "";
      assert.isTrue(key.startsWith(APPS_WEB_DRAFT_IMAGE_PREFIX));
      assert.strictEqual((yield* storedLocally).local?.[key], PNG_DATA_URL);

      for (const text of ["Look at", "Look at this", "Look at this one"]) {
        yield* play.mounted(MountPromptEditor, edited(text));
        yield* TestClock.adjust("1 second");
      }
      assert.match(promptOf(yield* savedDraft) ?? "", /^Look at this one/);
      assert.strictEqual(yield* savedPictureKey, key);
      assert.lengthOf(
        (yield* localStorageWrites).filter((written) => written === key),
        1,
      );
    }).pipe(Effect.provide(playComposer())),
);

it.effect("removing a draft's picture removes its storage entry, as apps/web (#65463)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("Look "));
    yield* play.drop(surface, { files: [pngFile("shot.png")] });
    yield* play.expect(HtmlLocator.role("button", { name: "Remove shot.png" })).toExist();
    yield* TestClock.adjust("1 second");
    assert.lengthOf(pictureKeys((yield* storedLocally).local), 1);

    yield* play.click(HtmlLocator.role("button", { name: "Remove shot.png" }));
    yield* TestClock.adjust("1 second");
    assert.deepStrictEqual(pictureKeys((yield* storedLocally).local), []);
  }).pipe(Effect.provide(playComposer())),
);
