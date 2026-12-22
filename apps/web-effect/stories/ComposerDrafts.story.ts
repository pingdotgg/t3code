import {
  type AssistantCitation,
  ChatAttachmentId,
  EnvironmentId,
  MessageId,
  WS_METHODS,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";

import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { AtomRegistry } from "effect/reactivity";
import * as TestClock from "effect/testing/TestClock";

import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";

import {
  collectComposerContextReferences,
  formatComposerContextReference,
} from "@t3tools/shared/composerContextReferences";
import { threadKey } from "@t3tools/client-runtime/state/entities";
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
  surface,
} from "../testkit/ComposerHost.ts";
import {
  firePageEvent,
  setStorageUnreadable,
  storedLocally,
  writeFromAnotherTab,
} from "../testkit/FakeBrowser.ts";
import { APPS_WEB_STASH_KEY, appsWebPromptStash } from "../testkit/fixtures/AppsWebDrafts.ts";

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
      yield* play.expect(Locator.text("Still sending your previous message.")).toExist();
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
    yield* play.expect(Locator.text("Discard your comment?")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Keep editing" })).toBeFocused();

    // Escape again keeps editing; the comment is still there.
    yield* play.keydown(HtmlLocator.role("button", { name: "Keep editing" }), "Escape");
    yield* play.expect(Locator.text("Discard your comment?")).toBeAbsent();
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
    yield* play.expect(Locator.text("[notes.txt](t3-context:")).toBeAbsent();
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

it.effect("a reply names the response in a banner and sends it as context", () =>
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
    yield* play.expect(Locator.text("Replying to")).toExist();
    yield* play.mounted(MountPromptEditor, edited("Why there?"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    yield* expectDraft(play, "");
    const [reply] = (yield* sentMessages)[0]?.context?.records ?? [];
    assert.strictEqual(reply?.kind, "response");
    assert.strictEqual(
      reply !== undefined && "citation" in reply ? reply.citation.messageId : null,
      "msg-answer",
    );
    yield* play.expect(Locator.text("Replying to")).toBeAbsent();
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

it.effect("a stashed Hebrew prompt opening with an English word reads right to left", () =>
  Effect.gen(function* () {
    const text = "PR נפתח עם תיקון חשוב.";
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited(text));
    yield* play.press("s", { meta: true });
    yield* play.click(HtmlLocator.role("button", { name: "Stashed prompts: 1. Open stash." }));
    yield* play.expect(Locator.text(text)).toHaveAttribute("dir", "rtl");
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
    yield* play.expect(Locator.text("Feedback sent to OpenAI")).toExist();
    yield* play.expect(Locator.text("Thread ID: feedback-1")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Copy ID" })).toExist();
    yield* expectDraft(play, "");
    assert.strictEqual((yield* sentMessages).length, 0);
    assert.deepInclude(uploads[0], { threadId: "thread-1", reason: "flaky tests" });

    yield* play.click(HtmlLocator.role("button", { name: "Dismiss feedback notice" }));
    yield* play.expect(Locator.text("Feedback sent to OpenAI")).toBeAbsent();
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
      yield* play.type(HtmlLocator.label("Value"), `OPENROUTER_API_KEY=${key}`);
      yield* play.expect(HtmlLocator.label("Name")).toHaveValue("OPENROUTER_API_KEY");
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
      yield* play.expect(Locator.text("Secure or remove pending keys before stashing.")).toExist();
      yield* play
        .expect(HtmlLocator.role("button", { name: "Stashed prompts: 1. Open stash." }))
        .toBeAbsent();
      yield* play.click(HtmlLocator.role("button", { name: "Secure key" }));
      yield* play.expect(HtmlLocator.role("button", { name: "Secure key" })).toBeAbsent();
      yield* play
        .expect(
          Locator.text(
            `Use it OPENROUTER_API_KEY (saved in \`/state/secrets/files/${"1".padStart(32, "0")}\`; read it inside commands and never print it)`,
          ),
        )
        .toExist();
      yield* play.expect(Locator.text(key)).toBeAbsent();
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
      .expect(Locator.text("Stashed thread mentions belong to another environment"))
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
        .expect(Locator.text("This prompt had hidden characters, it may be malicious"))
        .toExist();
      yield* play
        .expect(
          Locator.text("T3 Code removed 2 hidden characters. Read the prompt before you send it."),
        )
        .toExist();
      yield* play.expect(Locator.text("Prompt added from a link")).toExist();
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
    yield* play.expect(Locator.text("Could not open the linked prompt")).toExist();
    yield* play.expect(Locator.text("The link expired.")).toExist();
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
      yield* play.expect(Locator.text("[pasted-text-2.txt](t3-context:")).toExist();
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
const fromJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.NullOr(
      Schema.Struct({
        text: Schema.String,
        attachments: Schema.Array(Schema.Unknown),
        previews: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
      }),
    ),
  ),
);
const draftText = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ text: Schema.String })),
);
const STASH_KEY = "t3code.effect.prompt-stash.v1";
const stashEntry = (id: string, text: string) => ({
  id,
  createdAt: "2026-12-02T00:00:00.000Z",
  text,
  attachments: [],
});
const restoreButtons = HtmlLocator.role("button", { name: /^Restore stashed prompt: / });

it.effect(
  "the stash lists apps/web's stashed prompts after this app's own, and one taken stays taken",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.click(HtmlLocator.role("button", { name: "Stashed prompts: 3. Open stash." }));
      const restore = (text: RegExp) =>
        HtmlLocator.role("button", { name: new RegExp(`^Restore stashed prompt: ${text.source}`) });
      yield* play.expect(restore(/mine/)).toExist();
      yield* play.expect(restore(/Stashed/)).toExist();
      yield* play.expect(restore(/older/)).toExist();
      yield* play.click(restore(/Stashed/));
      yield* play
        .expect(HtmlLocator.role("button", { name: "Stashed prompts: 2. Open stash." }))
        .toExist();
      // apps/web's own copy is left for going back to apps/web.
      assert.strictEqual(
        (yield* storedLocally).local?.[APPS_WEB_STASH_KEY],
        toJson(appsWebPromptStash),
      );
    }).pipe(
      Effect.provide(
        composerApp({
          url: "/threads/thread-1",
          storage: {
            local: {
              [APPS_WEB_STASH_KEY]: toJson(appsWebPromptStash),
              [STASH_KEY]: toJson([stashEntry("own-1", "mine")]),
            },
          },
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
      yield* writeFromAnotherTab(STASH_KEY, toJson([stashEntry("other-1", "x")]));
      yield* play.expect(badge(1)).toExist();
      yield* setStorageUnreadable(true);
      yield* writeFromAnotherTab(STASH_KEY, "[]");
      yield* play.expect(badge(1)).toExist();
      yield* setStorageUnreadable(false);
      yield* writeFromAnotherTab("unrelated", "1");
      yield* play.expect(badge(1)).toExist();
      yield* writeFromAnotherTab(null, null);
      yield* play.expect(HtmlLocator.role("button", { name: /^Stashed prompts/ })).toBeAbsent();
      yield* play.expect(restoreButtons).toBeAbsent();
    }).pipe(Effect.provide(playComposer())),
);

const DRAFT_KEY = `t3code.effect.draft.${threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") })}`;
const OTHER_TAB_IMAGE = {
  type: "image" as const,
  id: "first",
  name: "image.png",
  mimeType: "image/png",
  sizeBytes: 1,
};
const savedDraft = Effect.map(storedLocally, (stored) =>
  fromJson(stored.local?.[DRAFT_KEY] ?? "null"),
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
        DRAFT_KEY,
        toJson({
          text: "draft",
          attachments: [OTHER_TAB_IMAGE],
          previews: { first: "data:image/png;base64,AA==" },
        }),
      );
      yield* play.mounted(MountPromptEditor, edited("edited draft"));
      yield* TestClock.adjust("300 millis");
      assert.deepStrictEqual(yield* savedDraft, {
        text: "edited draft",
        attachments: [OTHER_TAB_IMAGE],
        previews: { first: "data:image/png;base64,AA==" },
      });
      // While storage can't be read, nothing is written over what the other tab may hold.
      yield* setStorageUnreadable(true);
      yield* play.mounted(MountPromptEditor, edited("edited again"));
      yield* TestClock.adjust("300 millis");
      yield* setStorageUnreadable(false);
      assert.strictEqual((yield* savedDraft)?.text, "edited draft");
      yield* play.mounted(MountPromptEditor, edited("edited again!"));
      yield* TestClock.adjust("300 millis");
      assert.strictEqual((yield* savedDraft)?.text, "edited again!");
      assert.deepStrictEqual((yield* savedDraft)?.attachments, [OTHER_TAB_IMAGE]);
    }).pipe(
      Effect.provide(
        composerApp({
          url: "/threads/thread-1",
          storage: { local: { [DRAFT_KEY]: toJson({ text: "draft", attachments: [] }) } },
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
        DRAFT_KEY,
        toJson({ text: "Ship it", attachments: [OTHER_TAB_IMAGE] }),
      );
      yield* play.mounted(MountPromptEditor, edited("follow-up"));
      yield* TestClock.adjust("300 millis");
      assert.deepStrictEqual(yield* savedDraft, { text: "follow-up", attachments: [] });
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
      assert.match((yield* savedDraft)?.text ?? "", /^Read my notes /);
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
const storedDraftKey = (key: string) => `t3code.effect.draft.${key}`;
const textOf = (raw: string | undefined) => (raw === undefined ? null : draftText(raw).text);
it.effect(
  "an unsent draft follows its thread to another machine, unless one waits there, as apps/web [#59951]",
  () =>
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      yield* api.moveDraft("here", "there");
      yield* api.moveDraft("busy", "taken");
      const { local = {} } = yield* storedLocally;
      assert.isUndefined(local[storedDraftKey("here")]);
      assert.strictEqual(textOf(local[storedDraftKey("there")]), "unsent");
      assert.strictEqual(textOf(local[storedDraftKey("busy")]), "mine");
      assert.strictEqual(textOf(local[storedDraftKey("taken")]), "theirs");

      // Its context and pasted keys go too, even with no text beside them.
      const registry = yield* AtomRegistry.AtomRegistry;
      const mention = { threadId: ThreadId.make("thread-x"), title: "Other thread" };
      writeDraftContext("keys", { annotations: [], threadMentions: [mention], replyTo: null });
      const pasted = {
        id: 1,
        name: "OPENAI_API_KEY",
        value: Redacted.make("sk-fake-0123456789"),
        text: Redacted.make("OPENAI_API_KEY=sk-fake-0123456789"),
      };
      registry.set(DraftPendingKeys.family("keys"), [pasted]);
      yield* api.moveDraft("keys", "moved");
      assert.deepStrictEqual(readDraftContext("moved").threadMentions, [mention]);
      assert.deepStrictEqual(readDraftContext("keys").threadMentions, []);
      assert.deepStrictEqual(registry.get(DraftPendingKeys.family("moved")), [pasted]);
      assert.deepStrictEqual(registry.get(DraftPendingKeys.family("keys")), []);
    }).pipe(
      Effect.provide(
        composerApp({
          storage: {
            local: {
              [storedDraftKey("here")]: toJson({ text: "unsent", attachments: [] }),
              [storedDraftKey("busy")]: toJson({ text: "mine", attachments: [] }),
              [storedDraftKey("taken")]: toJson({ text: "theirs", attachments: [] }),
            },
          },
        }),
      ),
    ),
);
