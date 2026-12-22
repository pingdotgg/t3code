import {
  type AssistantCitation,
  ChatAttachmentId,
  EnvironmentId,
  GitRefName,
  MessageId,
  OrchestrationV2ThreadShell,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  ProjectId,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
  ThreadPullRequestLink,
  TurnItemId,
} from "@t3tools/contracts";
import { Component, Router } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay, TestFiles, TestMediaQueries } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { AtomRegistry } from "effect/reactivity";
import { memoryEnvironmentId } from "./services/T3Server.test-fixtures.ts";

import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import {
  compileResolvedKeybindingsConfig,
  DEFAULT_RESOLVED_KEYBINDINGS,
} from "@t3tools/shared/keybindings";
import {
  collectComposerContextReferences,
  formatComposerContextReference,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { currentPlatform } from "./lib/keybindings.ts";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { EMPTY_SHELL_STATE, EnvironmentShells } from "@t3tools/client-runtime/state/shell";
import { AppNoDeps } from "./components/App.ts";
import {
  Composer,
  ComposerMessage,
  ComposerProps,
  takeInVoiceText,
} from "./components/Composer.ts";
import { AppRoute } from "./routes.ts";
import type { PendingQuestion } from "./model.ts";
import { ComposerAsk } from "./components/composer/composerState.ts";
import { VoiceOwnerIndicator } from "./components/composer/VoiceOwnerIndicator.ts";
import { type VoiceOwner, VoiceOwners } from "./components/composer/voiceOwners.ts";
import { PendingQuestionDrafts, withQuestionDraft } from "./components/composer/questionDrafts.ts";
import {
  MountPromptEditor,
  type PromptEditorEvent,
} from "./components/composer/promptEditor/PromptEditor.ts";
import { TrackHighlightedDescription } from "./components/composer/ComposerControls.ts";
import { MeasurePermissionsFit } from "./components/composer/permissionsFit.ts";
import { PreviewComposerInbox } from "./components/preview/PreviewComposerInbox.ts";
import { terminalContextRecord } from "./components/terminal/terminalContext.ts";
import type {
  ComposerEnvironmentNotices,
  LaunchThreadInput,
  SendPromptInput,
} from "./domain/composer/composerSchemas.ts";
import { NewThreadView, NewThreadProps } from "./components/NewThreadView.ts";
import { THREAD_DRAG_TYPE, THREADS_DRAG_TYPE } from "./components/sidebar/SidebarRows.ts";
import * as ComposerApi from "./services/ComposerApi.ts";
import { Toast } from "./ui/index.ts";
import { Toaster, ToasterRelay } from "./ui/Toaster.ts";
import { Confirmations } from "./ui/Confirmations.ts";
import { ImageLightbox } from "./ui/ImageLightbox.ts";
import * as SettingsCoreApi from "./services/SettingsCoreApi.ts";
import { I18n } from "./i18n/I18n.ts";
import * as ComposerApiFixtures from "./services/ComposerApi.test-fixtures.ts";
import * as SettingsCoreApiFixtures from "./services/SettingsCoreApi.test-fixtures.ts";
import * as AttachmentUploadsFixtures from "./services/AttachmentUploads.test-fixtures.ts";
import { AttachmentUploadError } from "@t3tools/client-runtime/state/attachment-uploads";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";
import * as ThreadApiFixtures from "./services/ThreadApi.test-fixtures.ts";
import type * as ThreadApi from "./services/ThreadApi.ts";
import * as LinkedEnvironmentsFixtures from "./services/LinkedEnvironments.test-fixtures.ts";
import * as ServerConfigFixtures from "./services/ServerConfig.test-fixtures.ts";

// The composer toasts through the Toast owner App puts above it.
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

// TestHost runs no mounts, so the prompt editor's reports are sent as its mount would send them.
const edited = (value: string): PromptEditorEvent => ({
  _tag: "Edited",
  value,
  cursor: value.length,
  textChanged: true,
});

// The editor's answer to a send key: the text it shows once every earlier edit is reported.
const submitRequested = (seq: number, value: string): PromptEditorEvent => ({
  _tag: "SubmitRequested",
  seq,
  value,
  cursor: value.length,
});

/** The draft the composer saved for thread-1, as the prompt editor shows it, once it settles. */
const expectDraft = <E>(
  play: {
    readonly expect: (locator: Locator.Locator) => {
      readonly toExist: () => Effect.Effect<void, E>;
    };
  },
  text: string,
) =>
  Effect.gen(function* () {
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    const api = yield* ComposerApi.ComposerApi;
    const draft = yield* api.loadDraft(
      threadKey({ environmentId: memoryEnvironmentId, threadId: ThreadId.make("thread-1") }),
    );
    assert.strictEqual(Option.match(draft, { onNone: () => "", onSome: (d) => d.text }), text);
  });

const HostedNewThreadView = Html.component({
  name: "HostedNewThreadView",
  props: NewThreadProps,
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
                view: () => NewThreadView(h, { props: h.props }),
              }),
            ],
          }),
      }),
  })
  .pipe(Component.provide([Confirmations.layer, ImageLightbox.layer]));

const modelOptions = [
  {
    provider: ProviderInstanceId.make("devReplay"),
    providerLabel: "Replay (dev)",
    model: "showcase",
    modelLabel: "Showcase",
  },
  {
    provider: ProviderInstanceId.make("codex"),
    providerLabel: "Codex",
    model: "gpt-5",
    modelLabel: "GPT-5",
  },
];

it.effect("composer inserts @ and # mentions, and sends model options and thread context", () => {
  const sent: Array<SendPromptInput> = [];
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      threadId: ThreadId.make("thread-1"),
      environmentId: memoryEnvironmentId,
      cwd: "/workspace/codething-mvp",
      isRunning: false,
      isSending: false,
      provider: ProviderInstanceId.make("codex"),
      model: "gpt-5",
      interactionMode: "default",
      modelOptions,
      sendsDirectly: true,
      projectId: ProjectId.make("proj-1"),
    });
    const prompt = HtmlLocator.label("Message");

    yield* play.mounted(MountPromptEditor, edited("Look at @Thread"));
    yield* play.expect(Locator.text("ThreadView.ts")).toExist();
    yield* play.keydown(prompt, "Enter");
    yield* expectDraft(
      play,
      "Look at [ThreadView.ts](apps/web-effect/src/components/ThreadView.ts) ",
    );

    yield* play.mounted(
      MountPromptEditor,
      edited("Look at [ThreadView.ts](apps/web-effect/src/components/ThreadView.ts) #14"),
    );
    // The `#` list waits out apps/web's 180 ms debounce before it reads the host.
    yield* TestClock.adjust("200 millis");
    yield* play.expect(Locator.text("#142")).toExist();
    yield* play.keydown(prompt, "Enter");
    yield* expectDraft(
      play,
      "Look at [ThreadView.ts](apps/web-effect/src/components/ThreadView.ts) [#142 feat(web-effect): port T3 Code web app to @effect/ui](https://github.com/pingdotgg/t3code/pull/142) ",
    );

    yield* play.click(HtmlLocator.role("button", { name: /^GPT-5/ }));
    yield* play.click(Locator.text("High"));
    yield* play.expect(HtmlLocator.role("button", { name: /^GPT-5/ })).toHaveText(/High/);

    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    yield* expectDraft(play, "");
    assert.strictEqual(sent.length, 1);
    assert.deepStrictEqual(
      sent[0]?.modelOptions.map(({ id, value }) => ({ id, value })),
      [{ id: "reasoningEffort", value: "high" }],
    );
    assert.strictEqual(sent[0]?.dispatchMode, "auto");
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/threads/thread-1" },
        ComposerApiFixtures.makeMemory({ onSend: (input) => sent.push(input) }),
      ),
    ),
  );
});

const composerLayers = (voice: ComposerApiFixtures.ComposerApiMemoryOptions) =>
  LayersFixtures.makeTestWith({ url: "/threads/thread-1" }, ComposerApiFixtures.makeMemory(voice));

const threadComposerProps = {
  threadId: ThreadId.make("thread-1"),
  environmentId: memoryEnvironmentId,
  cwd: "/workspace/codething-mvp",
  isRunning: false,
  isSending: false,
  provider: ProviderInstanceId.make("codex"),
  model: "gpt-5",
  interactionMode: "default",
  modelOptions,
  sendsDirectly: true,
  projectId: ProjectId.make("proj-1"),
};

const linkedPullRequest = Schema.decodeSync(ThreadPullRequestLink)({
  host: "github.com",
  repository: "owner/other",
  number: 900,
  url: "https://github.com/owner/other/pull/900",
  source: "agent",
  linkedAt: "2026-01-01T00:00:00.000Z",
  snapshot: {
    state: "open",
    title: "Fix parser",
    headBranch: "fix-parser",
    baseBranch: "release-2026",
    isDraft: false,
    updatedAt: "2026-01-02T00:00:00.000Z",
    syncedAt: "2026-01-02T00:00:00.000Z",
  },
  stack: null,
});

it.effect(
  "the # menu lists the thread's linked pull requests first, found by target branch too, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        threadPullRequests: [linkedPullRequest],
      });
      yield* play.mounted(MountPromptEditor, edited("#9"));
      yield* TestClock.adjust("200 millis");
      yield* play.expect(Locator.text("Fix parser")).toExist();
      yield* play.mounted(MountPromptEditor, edited("#release-2026"));
      yield* TestClock.adjust("200 millis");
      yield* play.expect(Locator.text("Fix parser")).toExist();
    }).pipe(Effect.provide(composerLayers({}))),
);

it.effect("terminal Add to chat cites the selection at the caret and sends it as context", () => {
  const sent: Array<SendPromptInput> = [];
  return Effect.gen(function* () {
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
    assert.deepStrictEqual(sent[0]?.annotations, [record]);
    assert.strictEqual(record.label, "Terminal 1 lines 3-4");
    assert.strictEqual(record.text, "npm ERR! missing script: lint");
  }).pipe(Effect.provide(composerLayers({ onSend: (input) => sent.push(input) })));
});

it.effect("on a phone the resting composer is one row that opens on a press", () =>
  Effect.gen(function* () {
    yield* TestMediaQueries.set("(width < 40rem)", true);
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.expect(Locator.text("Ask anything...")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Submit message" })).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: "Expand composer" }));
    yield* play.expect(HtmlLocator.role("button", { name: "Expand composer" })).toBeAbsent();
    yield* play.expect(HtmlLocator.role("button", { name: "Submit message" })).toExist();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/threads/thread-1" },
        Layer.merge(ComposerApiFixtures.makeMemory({}), TestMediaQueries.layer),
      ),
    ),
  ),
);

it.effect("a phone's resting composer shows an offered prompt suggestion (#49796)", () =>
  Effect.gen(function* () {
    yield* TestMediaQueries.set("(width < 40rem)", true);
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play
      .expect(HtmlLocator.role("button", { name: "Expand composer" }))
      .toHaveText("Run the tests");
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/threads/thread-1" },
        Layer.merge(
          ComposerApiFixtures.makeMemory({ suggestion: "Run the tests" }),
          TestMediaQueries.layer,
        ),
      ),
    ),
  ),
);

it.effect(
  "Ctrl+Enter sends the first queued message, and sends the draft with none queued (#49707)",
  () => {
    const sent: Array<SendPromptInput> = [];
    return Effect.gen(function* () {
      const ctrlEnter = { ctrl: true, code: "Enter" } as const;
      const queued = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        hasQueuedMessages: true,
      });
      yield* queued.mounted(MountPromptEditor, edited("Ship"));
      yield* queued.keydown(HtmlLocator.label("Message"), "Enter", ctrlEnter);
      yield* queued.mounted(MountPromptEditor, submitRequested(1, "Ship"));
      assert.strictEqual(sent.length, 0);

      const empty = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* empty.mounted(MountPromptEditor, edited("Ship"));
      yield* empty.keydown(HtmlLocator.label("Message"), "Enter", ctrlEnter);
      yield* empty.mounted(MountPromptEditor, submitRequested(1, "Ship"));
      assert.strictEqual(sent.length, 1);
    }).pipe(Effect.provide(composerLayers({ onSend: (input) => sent.push(input) })));
  },
);

it.effect(
  "Ctrl/Cmd+Enter sends instead of picking a composer menu item, as apps/web (#51427)",
  () => {
    const sent: Array<SendPromptInput> = [];
    return Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      yield* core.updateClientSettings({ sendShortcut: "mod-enter" });
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited("/usage"));
      yield* play.expect(HtmlLocator.role("option", { name: /\/usage-limits/ })).toExist();
      yield* play.keydown(HtmlLocator.label("Message"), "Enter", { meta: true, code: "Enter" });
      yield* play.mounted(MountPromptEditor, submitRequested(1, "/usage"));
      assert.deepStrictEqual(
        sent.map((input) => input.text),
        ["/usage"],
      );
    }).pipe(Effect.provide(usageLimitsLayers(true, sent)));
  },
);

it.effect("Enter sends what the editor shows, even when its last edits arrive late", () => {
  const sent: Array<SendPromptInput> = [];
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("Ship"));
    // Under load the key press is handled before the editor's later edits are delivered.
    yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
    assert.strictEqual(sent.length, 0);
    yield* play.mounted(MountPromptEditor, edited("Ship the whole"));
    yield* play.mounted(MountPromptEditor, submitRequested(1, "Ship the whole thing"));
    assert.deepStrictEqual(
      sent.map((input) => input.text),
      ["Ship the whole thing"],
    );
    yield* expectDraft(play, "");
  }).pipe(Effect.provide(composerLayers({ onSend: (input) => sent.push(input) })));
});

it.effect("a software keyboard's Enter leaves the newline to the editor, as apps/web", () =>
  Effect.gen(function* () {
    // Only a touch device's primary pointer is coarse; a computer's dictation and macro tools
    // also send an empty `code`, and there Enter sends.
    yield* TestMediaQueries.set("(pointer: coarse)", true);
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("Ship"));
    // Android resizes the layout viewport too, so only the empty `code` marks the soft key.
    yield* play.keydown(HtmlLocator.label("Message"), "Enter");
    yield* play.expectIgnored();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/threads/thread-1" },
        Layer.merge(ComposerApiFixtures.makeMemory({}), TestMediaQueries.layer),
      ),
    ),
  ),
);

/** This device sends its audio to the thread's environment, as Settings → Voice chooses. */
const chooseEnvironmentVoice = Effect.flatMap(SettingsCoreApi.SettingsCoreApi, (core) =>
  core.updateDevicePreferences({
    voiceDestination: "environment",
    voiceEnvironmentId: memoryEnvironmentId,
  }),
);

const dictationLevel = Locator.attr("data-chat-composer-dictation-level", "true");
const dictationPill = Locator.attr("data-chat-composer-dictation-pill", "true");

it.effect("the mic sits apart from Send, which keeps its own fill, as apps/web (#53995)", () =>
  Effect.gen(function* () {
    yield* chooseEnvironmentVoice;
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.expect(HtmlLocator.role("button", { name: "Start voice input" })).toExist();
    yield* play.expect(Locator.attr("data-composer-joined-actions", "true")).toBeAbsent();
    yield* play
      .expect(
        Locator.inside(
          Locator.attr("data-chat-composer-actions", "right"),
          Locator.attr("data-slot", "button"),
        ),
      )
      .toHaveAttribute("class", /overflow-hidden rounded-full shadow-xs/);
  }).pipe(Effect.provide(composerLayers({}))),
);

it.effect(
  "reaching the idle mic loads the environment's speech model, as apps/web (#53103)",
  () => {
    const prewarmed: Array<string> = [];
    return Effect.gen(function* () {
      yield* chooseEnvironmentVoice;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      const mic = HtmlLocator.role("button", { name: "Start voice input" });
      yield* play.fire(mic, "pointerenter");
      yield* play.fire(mic, "focus");
      assert.deepStrictEqual(prewarmed, [memoryEnvironmentId, memoryEnvironmentId]);
      yield* play.click(mic);
      const stop = HtmlLocator.role("button", { name: "Stop voice input" });
      yield* play.fire(stop, "pointerenter");
      assert.strictEqual(prewarmed.length, 2);
      yield* play.click(stop);
      yield* play.expect(mic).toExist();
    }).pipe(
      Effect.provide(
        composerLayers({
          voice: {
            prewarm: (environmentId) => Effect.sync(() => void prewarmed.push(environmentId)),
          },
        }),
      ),
    );
  },
);

it.effect(
  "the mic becomes Stop, the level floats above an empty draft that stays editable; Skip inserts without cleanup, as apps/web (#56328)",
  () =>
    Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      yield* chooseEnvironmentVoice;
      yield* core.updateDevicePreferences({ voiceCleanupEnabled: true });
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);

      yield* play.click(HtmlLocator.role("button", { name: "Start voice input" }));
      yield* play.expect(dictationPill).toExist();
      yield* play.expect(dictationLevel).toBeAbsent();
      yield* play.expect(HtmlLocator.role("button", { name: "Start voice input" })).toBeAbsent();
      yield* play.click(HtmlLocator.role("button", { name: "Stop voice input" }));
      yield* play.expect(Locator.text("Cleaning up…")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Skip" }));
      yield* expectDraft(play, "hello world");
      yield* play.expect(dictationPill).toBeAbsent();
    }).pipe(
      Effect.provide(
        composerLayers({
          voice: {
            activity: Stream.concat(
              Stream.succeed({
                level: 0.4,
                levels: 1,
                preview: { committed: "hello ", tentative: "wor" },
              }),
              Stream.never,
            ),
            stop: Effect.succeed("hello world"),
            // Cleanup never answers, so only Skip can finish the dictation.
            cleanUp: () => Effect.never,
          },
        }),
      ),
    ),
);

it.effect(
  "a draft with text stays readable while its level floats in a pill above, as apps/web",
  () =>
    Effect.gen(function* () {
      yield* chooseEnvironmentVoice;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited("Ship"));
      yield* play.click(HtmlLocator.role("button", { name: "Start voice input" }));
      yield* play.expect(HtmlLocator.role("button", { name: "Stop voice input" })).toExist();
      yield* play.expect(Locator.attr("data-chat-composer-dictation-pill", "true")).toExist();
      yield* play.expect(dictationLevel).toBeAbsent();
      yield* play.click(HtmlLocator.role("button", { name: "Stop voice input" }));
      yield* expectDraft(play, "Ship hello world");
      yield* play.expect(Locator.attr("data-chat-composer-dictation-pill", "true")).toBeAbsent();
    }).pipe(
      Effect.provide(
        composerLayers({
          voice: { activity: Stream.never, stop: Effect.succeed("hello world") },
        }),
      ),
    ),
);

it.effect("dictation over a selected draft adds after it, as apps/web (#60867)", () =>
  Effect.gen(function* () {
    yield* chooseEnvironmentVoice;
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("Ship"));
    yield* play.mounted(MountPromptEditor, {
      _tag: "Edited",
      value: "Ship",
      cursor: 0,
      selectionEnd: 4,
      textChanged: false,
    });
    yield* play.click(HtmlLocator.role("button", { name: "Start voice input" }));
    yield* play.click(HtmlLocator.role("button", { name: "Stop voice input" }));
    yield* expectDraft(play, "Ship hello world");
  }).pipe(
    Effect.provide(
      composerLayers({ voice: { activity: Stream.never, stop: Effect.succeed("hello world") } }),
    ),
  ),
);

it.effect(
  "a mic that disconnects mid-recording fails the dictation instead of recording silence, as apps/web (#60513)",
  () => {
    const disconnected = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      yield* chooseEnvironmentVoice;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.click(HtmlLocator.role("button", { name: "Start voice input" }));
      yield* play.expect(HtmlLocator.role("button", { name: "Stop voice input" })).toExist();
      yield* Deferred.succeed(disconnected, undefined);
      yield* play.expect(Locator.text("Mic disconnected")).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Stop voice input" })).toBeAbsent();
    }).pipe(
      Effect.provide(
        composerLayers({
          voice: {
            interruptions: Stream.fromEffect(
              Effect.as(Deferred.await(disconnected), "microphone-disconnected" as const),
            ),
          },
        }),
      ),
    );
  },
);

// Two threads' composers on one page, as App keeps them, with the indicator App shows.
const TwoThreadComposers = Html.component({
  name: "TwoThreadComposers",
  props: Schema.Struct({ firstShown: Schema.Boolean }),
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
                view: () =>
                  h.div.children(
                    h.div.attr("data-test-thread", "1").children(
                      Composer(h, {
                        key: "thread-1",
                        props: {
                          ...threadComposerProps,
                          threadTitle: "First thread",
                          onScreen: h.props.firstShown,
                        },
                      }),
                    ),
                    h.div.attr("data-test-thread", "2").children(
                      Composer(h, {
                        key: "thread-2",
                        props: { ...threadComposerProps, threadId: ThreadId.make("thread-2") },
                      }),
                    ),
                    VoiceOwnerIndicator(h, { props: {} }),
                  ),
              }),
            ],
          }),
      }),
  })
  .pipe(Component.provide([Confirmations.layer, ImageLightbox.layer, Toaster.layer]));

it.effect(
  "dictation keeps going in a thread switched away from, other mics wait, and the indicator stops it",
  () =>
    Effect.gen(function* () {
      yield* chooseEnvironmentVoice;
      const play = yield* HtmlPlay.make(TwoThreadComposers, { firstShown: true });
      const inThread = (id: string, name: string) =>
        Locator.inside(Locator.attr("data-test-thread", id), HtmlLocator.role("button", { name }));
      yield* play.click(inThread("1", "Start voice input"));
      yield* play.expect(inThread("1", "Stop voice input")).toExist();
      yield* play.expect(inThread("2", "Start voice input")).toHaveAttribute("disabled", "");
      // On screen, the composer shows its own dictation; the indicator stays out of the way.
      yield* play.expect(Locator.attr("data-voice-owner-indicator", "")).toBeAbsent();

      play.root.setProps({ firstShown: false });
      yield* play.expect(Locator.attr("data-voice-owner-indicator", "")).toExist();
      yield* play.click(
        Locator.inside(
          Locator.attr("data-voice-owner-indicator", ""),
          HtmlLocator.role("button", { name: "Stop voice input" }),
        ),
      );
      yield* play.expect(Locator.attr("data-voice-owner-indicator", "")).toBeAbsent();
      yield* play
        .expect(Locator.and(inThread("2", "Start voice input"), Locator.attr("disabled", "")))
        .toBeAbsent();
      yield* play.expect(inThread("2", "Start voice input")).toExist();

      play.root.setProps({ firstShown: true });
      yield* expectDraft(play, "hello world");
    }).pipe(Effect.provide(composerLayers({ voice: { stop: Effect.succeed("hello world") } }))),
);

// A new-thread page's draft composer, which unmounts when the page is left, with App's indicator.
const DraftComposerPage = Html.component({
  name: "DraftComposerPage",
  props: Schema.Struct({ shown: Schema.Boolean, draftKey: Schema.optional(Schema.String) }),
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
                view: () =>
                  h.div.children(
                    h.props.shown &&
                      Composer(h, {
                        key: "draft",
                        props: {
                          ...threadComposerProps,
                          threadId: undefined,
                          sendsDirectly: false,
                          draftKey: h.props.draftKey ?? "draft:draft-1",
                        },
                      }),
                    VoiceOwnerIndicator(h, { props: {} }),
                  ),
              }),
              ToasterRelay(h, {}),
            ],
          }),
      }),
  })
  .pipe(Component.provide([Confirmations.layer, ImageLightbox.layer, Toaster.layer]));

it.effect(
  "a new-thread draft's recording survives leaving its page, is taken back on return, and lands in its stored draft",
  () =>
    Effect.gen(function* () {
      yield* chooseEnvironmentVoice;
      const api = yield* ComposerApi.ComposerApi;
      const indicator = Locator.attr("data-voice-owner-indicator", "");
      const play = yield* HtmlPlay.make(DraftComposerPage, { shown: true });
      yield* play.click(HtmlLocator.role("button", { name: "Start voice input" }));
      yield* play.expect(HtmlLocator.role("button", { name: "Stop voice input" })).toExist();

      play.root.setProps({ shown: false });
      yield* play.expect(indicator).toExist();
      // Back on the page, the composer holds the recording again.
      play.root.setProps({ shown: true });
      yield* play.expect(indicator).toBeAbsent();
      yield* play.expect(HtmlLocator.role("button", { name: "Stop voice input" })).toExist();

      play.root.setProps({ shown: false });
      yield* play.click(
        Locator.inside(indicator, HtmlLocator.role("button", { name: "Stop voice input" })),
      );
      yield* play.expect(indicator).toBeAbsent();
      const stored = yield* api.loadDraft("draft:draft-1");
      assert.strictEqual(Option.getOrNull(stored)?.text, "hello world");
    }).pipe(Effect.provide(composerLayers({ voice: { stop: Effect.succeed("hello world") } }))),
);

it.effect(
  "a mic that disconnects after the draft's page left fails the indicator's dictation, as apps/web",
  () => {
    const disconnected = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      yield* chooseEnvironmentVoice;
      const indicator = Locator.attr("data-voice-owner-indicator", "");
      const play = yield* HtmlPlay.make(DraftComposerPage, { shown: true });
      yield* play.click(HtmlLocator.role("button", { name: "Start voice input" }));
      yield* play.expect(HtmlLocator.role("button", { name: "Stop voice input" })).toExist();
      play.root.setProps({ shown: false });
      yield* play.expect(indicator).toExist();
      yield* Deferred.succeed(disconnected, undefined);
      yield* play.expect(Locator.inside(indicator, Locator.text("Mic disconnected"))).toExist();
      yield* play
        .expect(Locator.inside(indicator, HtmlLocator.role("button", { name: "Stop voice input" })))
        .toBeAbsent();
    }).pipe(
      Effect.provide(
        composerLayers({
          voice: {
            interruptions: Stream.fromEffect(
              Effect.as(Deferred.await(disconnected), "microphone-disconnected" as const),
            ),
          },
        }),
      ),
    );
  },
);

it.effect(
  "a raw recording stopped from the indicator after its draft's page left attaches to that draft, as apps/web",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_765_000_000_000);
      yield* chooseEnvironmentVoice;
      yield* Effect.flatMap(SettingsCoreApi.SettingsCoreApi, (core) =>
        core.updateDevicePreferences({ voiceRawAudio: true }),
      );
      const api = yield* ComposerApi.ComposerApi;
      const indicator = Locator.attr("data-voice-owner-indicator", "");
      const play = yield* HtmlPlay.make(DraftComposerPage, { shown: true });
      yield* play.click(HtmlLocator.role("button", { name: "Record audio" }));
      yield* play.expect(HtmlLocator.role("button", { name: "Stop voice input" })).toExist();

      play.root.setProps({ shown: false });
      yield* play.click(
        Locator.inside(indicator, HtmlLocator.role("button", { name: "Stop voice input" })),
      );
      yield* play.expect(indicator).toBeAbsent();
      const stored = Option.getOrNull(yield* api.loadDraft("draft:draft-1"));
      // Attached as a voice note, never transcribed.
      assert.match(stored?.text ?? "", /^\[Voice\]\(t3-context:/);
      assert.deepStrictEqual(
        stored?.attachments.map((attachment) => attachment.type),
        ["file"],
      );
      assert.strictEqual(stored?.attachments[0]?.name, "recording-1765000000000.wav");
    }).pipe(
      Effect.provide(
        composerLayers({
          catalog: {
            ...ComposerApiFixtures.MEMORY_COMPOSER_CATALOG,
            providers: ComposerApiFixtures.MEMORY_COMPOSER_CATALOG.providers.map((provider) => ({
              ...provider,
              models: provider.models.map((model) => ({ ...model, supportsAudioInput: true })),
            })),
          },
          voice: {
            stop: Effect.succeed("transcribed instead"),
            stopRecording: Effect.succeed(new Uint8Array(4 * 16_000)),
          },
        }),
      ),
    ),
);

let held: Deferred.Deferred<void> | null = null;

it.effect(
  "a raw recording stopped from the indicator just as its composer came back attaches once and leaves the mic idle, as apps/web",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_765_000_000_000);
      yield* chooseEnvironmentVoice;
      yield* Effect.flatMap(SettingsCoreApi.SettingsCoreApi, (core) =>
        core.updateDevicePreferences({ voiceRawAudio: true }),
      );
      const indicator = Locator.attr("data-voice-owner-indicator", "");
      const play = yield* HtmlPlay.make(DraftComposerPage, { shown: true });
      yield* play.click(HtmlLocator.role("button", { name: "Record audio" }));
      yield* play.expect(HtmlLocator.role("button", { name: "Stop voice input" })).toExist();

      play.root.setProps({ shown: false });
      yield* play.expect(indicator).toExist();
      // The returning composer's draft load is still in flight when the indicator stops it.
      const loaded = Deferred.makeUnsafe<void>();
      held = loaded;
      play.root.setProps({ shown: true });
      yield* play.click(
        Locator.inside(indicator, HtmlLocator.role("button", { name: "Stop voice input" })),
      );
      held = null;
      Deferred.doneUnsafe(loaded, Exit.void);
      yield* play.expect(indicator).toBeAbsent();
      yield* play.expect(HtmlLocator.role("button", { name: "Record audio" })).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Stop voice input" })).toBeAbsent();
      yield* TestClock.adjust("5 seconds");
      const stored = Option.getOrNull(
        yield* Effect.flatMap(ComposerApi.ComposerApi, (api) => api.loadDraft("draft:draft-1")),
      );
      assert.match(stored?.text ?? "", /^\[Voice\]\(t3-context:/);
      assert.strictEqual(stored?.attachments.length, 1);
    }).pipe(
      Effect.provide(
        composerLayers({
          catalog: {
            ...ComposerApiFixtures.MEMORY_COMPOSER_CATALOG,
            providers: ComposerApiFixtures.MEMORY_COMPOSER_CATALOG.providers.map((provider) => ({
              ...provider,
              models: provider.models.map((model) => ({ ...model, supportsAudioInput: true })),
            })),
          },
          voice: {
            stop: Effect.succeed("transcribed instead"),
            stopRecording: Effect.succeed(new Uint8Array(4 * 16_000)),
          },
          beforeLoadDraft: Effect.suspend(() =>
            held === null ? Effect.void : Deferred.await(held),
          ),
        }),
      ),
    ),
);

it.effect(
  "leaving a new-thread draft while it transcribes still lands the transcript in it",
  () => {
    const heard = Deferred.makeUnsafe<string>();
    return Effect.gen(function* () {
      yield* chooseEnvironmentVoice;
      const api = yield* ComposerApi.ComposerApi;
      const play = yield* HtmlPlay.make(DraftComposerPage, { shown: true });
      yield* play.click(HtmlLocator.role("button", { name: "Start voice input" }));
      yield* play.click(HtmlLocator.role("button", { name: "Stop voice input" }));
      yield* play.expect(HtmlLocator.role("button", { name: "Transcribing…" })).toExist();

      play.root.setProps({ shown: false });
      yield* play.expect(Locator.attr("data-voice-owner-indicator", "")).toExist();
      yield* Deferred.succeed(heard, "hello world");
      yield* play.expect(Locator.attr("data-voice-owner-indicator", "")).toBeAbsent();
      const stored = yield* api.loadDraft("draft:draft-1");
      assert.strictEqual(Option.getOrNull(stored)?.text, "hello world");
    }).pipe(Effect.provide(composerLayers({ voice: { stop: Deferred.await(heard) } })));
  },
);

it.effect(
  "a detached recording whose cleanup fails adds the raw transcript and says so in a toast",
  () =>
    Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      const api = yield* ComposerApi.ComposerApi;
      yield* chooseEnvironmentVoice;
      yield* core.updateDevicePreferences({ voiceCleanupEnabled: true });
      const indicator = Locator.attr("data-voice-owner-indicator", "");
      const play = yield* HtmlPlay.make(DraftComposerPage, { shown: true });
      yield* play.click(HtmlLocator.role("button", { name: "Start voice input" }));
      yield* play.expect(HtmlLocator.role("button", { name: "Stop voice input" })).toExist();

      play.root.setProps({ shown: false });
      yield* play.click(
        Locator.inside(indicator, HtmlLocator.role("button", { name: "Stop voice input" })),
      );
      yield* play.expect(Locator.text("Transcript cleanup failed")).toExist();
      yield* play.expect(indicator).toBeAbsent();
      const stored = yield* api.loadDraft("draft:draft-1");
      assert.strictEqual(Option.getOrNull(stored)?.text, "hello world");
    }).pipe(
      Effect.provide(
        composerLayers({
          voice: {
            stop: Effect.succeed("hello world"),
            cleanUp: () =>
              Effect.fail(
                new ComposerApi.VoiceCaptureError({
                  stage: "cleanup",
                  cause: "cleanup down",
                }),
              ),
          },
        }),
      ),
    ),
);

const answerQuestion: PendingQuestion = {
  requestId: RuntimeRequestId.make("req-voice"),
  dismissible: false,
  canRespond: true,
  questions: [
    {
      id: "db",
      header: "Database",
      question: "Which database?",
      options: [{ label: "SQLite", description: "Local", value: "SQLite" }],
      multiSelect: false,
      allowCustomAnswer: true,
    },
  ],
};

// A thread's composer asking `answerQuestion`, which unmounts when the thread is left.
const QuestionComposerPage = Html.component({
  name: "QuestionComposerPage",
  props: Schema.Struct({ shown: Schema.Boolean }),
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
                view: () =>
                  h.div.children(
                    h.props.shown &&
                      Composer(h, {
                        key: "thread",
                        props: { ...threadComposerProps, pendingQuestion: answerQuestion },
                      }),
                    VoiceOwnerIndicator(h, { props: {} }),
                  ),
              }),
              ToasterRelay(h, {}),
            ],
          }),
      }),
  })
  .pipe(Component.provide([Confirmations.layer, ImageLightbox.layer, Toaster.layer]));

it.effect(
  "a question's dictation finished after its thread was left cleans up against the answer and lands in it, as apps/web",
  () => {
    const contexts: Array<string> = [];
    return Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      const api = yield* ComposerApi.ComposerApi;
      const registry = yield* AtomRegistry.AtomRegistry;
      const key = threadKey({
        environmentId: memoryEnvironmentId,
        threadId: ThreadId.make("thread-1"),
      });
      yield* chooseEnvironmentVoice;
      yield* core.updateDevicePreferences({ voiceCleanupEnabled: true });
      yield* api.saveDraft(key, { text: "the thread's own prompt", attachments: [] });
      const drafts = PendingQuestionDrafts.family(key);
      registry.update(drafts, (stored) =>
        withQuestionDraft(stored, answerQuestion, {
          requestId: answerQuestion.requestId,
          index: 0,
          answers: { db: { customAnswer: "Use Postgres" } },
          collapsed: null,
          cursor: null,
        }),
      );
      const indicator = Locator.attr("data-voice-owner-indicator", "");
      const play = yield* HtmlPlay.make(QuestionComposerPage, { shown: true });
      yield* play.expect(Locator.text("Which database?")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Start voice input" }));
      yield* play.expect(HtmlLocator.role("button", { name: "Stop voice input" })).toExist();

      play.root.setProps({ shown: false });
      yield* play.click(
        Locator.inside(indicator, HtmlLocator.role("button", { name: "Stop voice input" })),
      );
      yield* play.expect(indicator).toBeAbsent();
      assert.deepStrictEqual(contexts, ["Use Postgres"]);
      assert.strictEqual(
        registry.get(drafts)[answerQuestion.requestId]?.draft?.answers["db"]?.customAnswer,
        "Use Postgres or SQLite",
      );
      assert.strictEqual(
        Option.getOrNull(yield* api.loadDraft(key))?.text,
        "the thread's own prompt",
      );
    }).pipe(
      Effect.provide(
        composerLayers({
          voice: {
            stop: Effect.succeed("or SQLite"),
            cleanUp: (request) =>
              Effect.sync(() => {
                contexts.push(request.draft.text);
                return request.transcript;
              }),
          },
        }),
      ),
    );
  },
);

it.effect(
  "a transcript that lands as its composer leaves, before cleanup starts, goes on to the indicator",
  () =>
    Effect.gen(function* () {
      const owners = yield* VoiceOwners;
      const key = "draft:left-between";
      const owner: VoiceOwner = {
        key,
        thread: null,
        label: null,
        voice: "transcribing",
        error: null,
        target: { _tag: "Prompt" },
        transcript: null,
        presented: true,
        detached: false,
      };
      const claim = yield* Effect.forkDetach(Stream.runDrain(owners.claim(owner, Stream.empty)));
      const draft = yield* Effect.forkDetach(
        Stream.runDrain(owners.draft(key, Effect.succeed(false))),
      );
      yield* Effect.yieldNow;
      assert.strictEqual(
        yield* owners.transcribe(key, "transcription", Effect.succeed("hello world")),
        "hello world",
      );
      // The composer leaves before it takes the transcript in.
      yield* Fiber.interrupt(claim);
      yield* Fiber.interrupt(draft);
      const left = yield* Stream.runHead(owners.owner);
      assert.isTrue(Option.getOrNull(left)?.detached);
      const job = yield* owners.takeJob(key);
      assert.strictEqual(job?.stage, "transcription");
      assert.strictEqual(job === null ? null : yield* job.text, "hello world");
      yield* owners.endDetached(key);
    }),
);

it.effect(
  "a transcript its composer takes in settles the job with it, so leaving at once hands nothing on",
  () =>
    Effect.gen(function* () {
      const owners = yield* VoiceOwners;
      const key = "draft:took-in";
      const owner: VoiceOwner = {
        key,
        thread: null,
        label: null,
        voice: "transcribing",
        error: null,
        target: { _tag: "Prompt" },
        transcript: null,
        presented: true,
        detached: false,
      };
      const claim = yield* Effect.forkDetach(Stream.runDrain(owners.claim(owner, Stream.empty)));
      const draft = yield* Effect.forkDetach(
        Stream.runDrain(owners.draft(key, Effect.succeed(false))),
      );
      yield* Effect.yieldNow;
      const text = yield* owners.transcribe(key, "transcription", Effect.succeed("hello world"));
      // The message the composer's update adds the text with, as its Stop command ends.
      const message = yield* takeInVoiceText(
        key,
        ComposerMessage.SucceededStopVoice({ text, cleanUp: false }),
      );
      assert.strictEqual(message._tag, "SucceededStopVoice");
      // The composer leaves before any later step of its own could run.
      yield* Fiber.interrupt(claim);
      yield* Fiber.interrupt(draft);
      assert.isNull(Option.getOrNull(yield* Stream.runHead(owners.owner)));
      assert.isNull(yield* owners.takeJob(key));
    }),
);

it.effect(
  "a cleanup that fails as its composer leaves still hands the original transcript on",
  () =>
    Effect.gen(function* () {
      const owners = yield* VoiceOwners;
      const key = "draft:cleanup-failed";
      const owner: VoiceOwner = {
        key,
        thread: null,
        label: null,
        voice: "cleaning",
        error: null,
        target: { _tag: "Prompt" },
        transcript: "hello world",
        presented: true,
        detached: false,
      };
      const leave = Effect.gen(function* () {
        const claim = yield* Effect.forkDetach(Stream.runDrain(owners.claim(owner, Stream.empty)));
        const draft = yield* Effect.forkDetach(
          Stream.runDrain(owners.draft(key, Effect.succeed(false))),
        );
        yield* Effect.yieldNow;
        return Effect.andThen(Fiber.interrupt(claim), Fiber.interrupt(draft));
      });
      const failing = Effect.fail(
        new ComposerApi.VoiceCaptureError({ stage: "transcribe", cause: "offline" }),
      );
      // The cleanup fails, and the composer leaves before its update takes the failure in.
      const left = yield* leave;
      yield* Effect.exit(owners.transcribe(key, "cleanup", failing));
      yield* left;
      assert.strictEqual(Option.getOrNull(yield* Stream.runHead(owners.owner))?.detached, true);
      const job = yield* owners.takeJob(key);
      assert.strictEqual(job?.stage, "cleanup");
      yield* owners.endDetached(key);
      // Taken in, the failure settles the job, so leaving then hands nothing on.
      const stays = yield* leave;
      yield* Effect.exit(owners.transcribe(key, "cleanup", failing));
      const message = yield* takeInVoiceText(key, ComposerMessage.FailedCleanUpVoice());
      assert.strictEqual(message._tag, "FailedCleanUpVoice");
      yield* stays;
      assert.isNull(yield* owners.takeJob(key));
    }),
);

it.effect(
  "the indicator reopens an unsaved new-thread draft on its project's new-thread page",
  () =>
    Effect.gen(function* () {
      yield* chooseEnvironmentVoice;
      const router = yield* Router.Router;
      const indicator = Locator.attr("data-voice-owner-indicator", "");
      const play = yield* HtmlPlay.make(DraftComposerPage, {
        shown: true,
        draftKey: `new:${memoryEnvironmentId}\u0000proj-1`,
      });
      yield* play.click(HtmlLocator.role("button", { name: "Start voice input" }));
      yield* play.expect(HtmlLocator.role("button", { name: "Stop voice input" })).toExist();

      play.root.setProps({ shown: false, draftKey: `new:${memoryEnvironmentId}\u0000proj-1` });
      yield* play.click(
        Locator.inside(indicator, HtmlLocator.role("button", { name: "Untitled thread" })),
      );
      const location = router.location();
      assert.strictEqual(location.route._tag, "NewThread");
      assert.include(location.url, "project=proj-1");
      yield* play.click(
        Locator.inside(indicator, HtmlLocator.role("button", { name: "Stop voice input" })),
      );
      yield* play.expect(indicator).toBeAbsent();
    }).pipe(Effect.provide(composerLayers({ voice: { stop: Effect.succeed("hello world") } }))),
);

it.effect("a failed transcription offers Retry, which transcribes the kept recording", () => {
  const retried: Array<string> = [];
  let starts = 0;
  return Effect.gen(function* () {
    yield* chooseEnvironmentVoice;
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.click(HtmlLocator.role("button", { name: "Start voice input" }));
    yield* play.click(HtmlLocator.role("button", { name: "Stop voice input" }));

    yield* play.expect(Locator.text("Transcription failed")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Record again" })).toBeAbsent();
    // The failure floats above the mic, which now retries the kept recording too.
    yield* play.expect(HtmlLocator.role("button", { name: "Start voice input" })).toBeAbsent();
    yield* play.click(
      Locator.and(
        HtmlLocator.role("button", { name: "Retry transcription" }),
        Locator.className("ms-auto"),
      ),
    );

    yield* expectDraft(play, "hello world");
    assert.deepStrictEqual(retried, ["voice-recording-1"]);
    assert.strictEqual(starts, 1);
    yield* play.expect(Locator.text("Transcription failed")).toBeAbsent();
  }).pipe(
    Effect.provide(
      composerLayers({
        voice: {
          start: () => Effect.sync(() => void starts++),
          stop: Effect.fail(
            new ComposerApi.VoiceCaptureError({
              stage: "transcribe",
              cause: "transcriber down",
              recording: "voice-recording-1",
            }),
          ),
          retry: (recording) =>
            Effect.sync(() => {
              retried.push(recording);
              return "hello world";
            }),
        },
      }),
    ),
  );
});

it.effect("a microphone that failed to open offers Record again, which records anew", () => {
  let starts = 0;
  return Effect.gen(function* () {
    yield* chooseEnvironmentVoice;
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.click(HtmlLocator.role("button", { name: "Start voice input" }));
    yield* play.expect(Locator.text("Mic blocked")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Record again" }));
    yield* play.expect(HtmlLocator.role("button", { name: "Stop voice input" })).toExist();
    assert.strictEqual(starts, 2);
    yield* play.expect(Locator.text("Mic blocked")).toBeAbsent();
    // A thread's recording outlives its composer, so stop it before this one unmounts.
    yield* play.click(HtmlLocator.role("button", { name: "Stop voice input" }));
  }).pipe(
    Effect.provide(
      composerLayers({
        voice: {
          start: () =>
            starts++ === 0
              ? Effect.fail(
                  new ComposerApi.VoiceCaptureError({
                    stage: "microphone",
                    cause: { name: "NotAllowedError" },
                  }),
                )
              : Effect.void,
        },
      }),
    ),
  );
});

it.effect("a missing microphone says so and offers Voice settings, as apps/web (#53894)", () =>
  Effect.gen(function* () {
    yield* chooseEnvironmentVoice;
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.click(HtmlLocator.role("button", { name: "Start voice input" }));
    yield* play.expect(Locator.text("No mic found")).toExist();
    yield* play.expect(HtmlLocator.role("status", { name: "No microphone found." })).toExist();
    yield* play
      .expect(HtmlLocator.role("link", { name: "Open voice settings" }))
      .toHaveAttribute("href", "/settings/voice");
    yield* play.expect(HtmlLocator.role("button", { name: "Record again" })).toBeAbsent();
  }).pipe(
    Effect.provide(
      composerLayers({
        voice: {
          start: () =>
            Effect.fail(
              new ComposerApi.VoiceCaptureError({
                stage: "microphone",
                cause: { name: "NotFoundError" },
              }),
            ),
        },
      }),
    ),
  ),
);

it.effect("a cloud choice records at once and transcribes with that provider", () => {
  const started: Array<ComposerApi.CloudVoiceTarget | null> = [];
  const keyChecks: Array<string> = [];
  let statusReads = 0;
  return Effect.gen(function* () {
    const core = yield* SettingsCoreApi.SettingsCoreApi;
    yield* core.updateDevicePreferences({
      voiceDestination: "cloud",
      voiceEnvironmentId: memoryEnvironmentId,
      voiceCloudProvider: "openai",
    });
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);

    yield* play.click(HtmlLocator.role("button", { name: "Start voice input" }));
    yield* play.click(HtmlLocator.role("button", { name: "Stop voice input" }));
    yield* expectDraft(play, "hello world");
    // No status probe, so no "Set up voice input" model download.
    yield* play.expect(Locator.text("Set up voice input")).toBeAbsent();
    assert.strictEqual(statusReads, 0);
    assert.deepStrictEqual(keyChecks, ["openai"]);
    const target = started[0];
    assert.exists(target);
    assert.strictEqual(target.provider, "openai");
    assert.strictEqual(target.environmentId, memoryEnvironmentId);
    assert.isTrue(yield* target.stillChosen);
    // Choosing another destination drops audio still meant for OpenAI.
    yield* chooseEnvironmentVoice;
    assert.isFalse(yield* target.stillChosen);
  }).pipe(
    Effect.provide(
      composerLayers({
        voice: {
          status: () =>
            Effect.sync(() => {
              statusReads++;
              return null;
            }),
          requireCloudKey: (target) => Effect.sync(() => void keyChecks.push(target.provider)),
          start: (_microphones, options) =>
            Effect.sync(() => void started.push(options?.cloud ?? null)),
          stop: Effect.succeed("hello world"),
        },
      }),
    ),
  );
});

it.effect("a cloud provider without its key shows the provider's message, not a model setup", () =>
  Effect.gen(function* () {
    const core = yield* SettingsCoreApi.SettingsCoreApi;
    yield* core.updateDevicePreferences({
      voiceDestination: "cloud",
      voiceEnvironmentId: memoryEnvironmentId,
      voiceCloudProvider: "openai",
    });
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);

    yield* play.click(HtmlLocator.role("button", { name: "Start voice input" }));
    yield* play
      .expect(HtmlLocator.role("status", { name: "Add your OpenAI API key in Settings → Voice." }))
      .toHaveText("Voice input failed");
    yield* play.expect(HtmlLocator.role("button", { name: "Record again" })).toExist();
  }).pipe(
    Effect.provide(
      composerLayers({
        voice: {
          requireCloudKey: () =>
            Effect.fail(
              new ComposerApi.VoiceCaptureError({
                stage: "prepare",
                cause: "missing-key",
                reason: "Add your OpenAI API key in Settings → Voice.",
              }),
            ),
        },
      }),
    ),
  ),
);

it.effect(
  "with no destination chosen yet and none on this computer, the mic stays hidden, as apps/web (#54148)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.expect(HtmlLocator.role("button", { name: "Start voice input" })).toBeAbsent();
    }).pipe(Effect.provide(composerLayers({}))),
);

it.effect("on this computer, the first mic press picks its environment and records there", () =>
  Effect.gen(function* () {
    const core = yield* SettingsCoreApi.SettingsCoreApi;
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.click(HtmlLocator.role("button", { name: "Start voice input" }));
    yield* play.expect(HtmlLocator.role("button", { name: "Stop voice input" })).toExist();
    const preferences = yield* Stream.runHead(core.devicePreferences);
    assert.isTrue(Option.isSome(preferences));
    if (Option.isSome(preferences)) {
      assert.strictEqual(preferences.value.voiceDestination, "environment");
      assert.strictEqual(preferences.value.voiceEnvironmentId, memoryEnvironmentId);
    }
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/threads/thread-1" },
        Layer.merge(
          ComposerApiFixtures.makeMemory({}),
          SettingsCoreApiFixtures.makeMemory({
            voiceEnvironments: [
              {
                environmentId: memoryEnvironmentId,
                label: "This Mac",
                connected: true,
                voiceTranscription: true,
                localDefault: true,
                cloudVoiceTranscription: false,
                secretSources: [],
                cloudSpeechReferences: [],
              },
            ],
          }),
        ),
      ),
    ),
  ),
);

it.effect("composer fits images to the provider's byte limit before uploading them", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      threadId: ThreadId.make("thread-1"),
      environmentId: memoryEnvironmentId,
      cwd: "/workspace/codething-mvp",
      isRunning: false,
      isSending: false,
      provider: ProviderInstanceId.make("codex"),
      model: "gpt-5",
      interactionMode: "default",
      modelOptions,
      sendsDirectly: true,
      projectId: ProjectId.make("proj-1"),
    });
    // Without a canvas to re-encode on, an image over the limit must stay off the server.
    const oversized = new File(
      [new Uint8Array(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 1)],
      "big.png",
      {
        type: "image/png",
      },
    );
    yield* play.click(HtmlLocator.role("button", { name: "Attach files" }));
    yield* TestFiles.choose([oversized]);
    yield* play
      .expect(Locator.text("'big.png' is too large to attach, even after compression."))
      .toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Remove big.png" })).toBeAbsent();
  }).pipe(
    Effect.provide(LayersFixtures.makeTestWith({ url: "/threads/thread-1" }, TestFiles.layer)),
  ),
);

it.effect.each([true, false])(
  "an image over 2000px is resized before upload only while resizing is on: %s, as apps/web (#52130)",
  (resize) => {
    const transferred: Array<Blob> = [];
    const recordingUploads = AttachmentUploadsFixtures.makeMemory({
      transfer: (_environmentId, _url, { file, onProgress }) =>
        Effect.sync(() => {
          transferred.push(file);
          onProgress(1);
        }),
    });
    const u32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
    // A PNG signature and IHDR for 3024x1964.
    const header = [
      0x89,
      0x50,
      0x4e,
      0x47,
      0x0d,
      0x0a,
      0x1a,
      0x0a,
      ...u32(13),
      0x49,
      0x48,
      0x44,
      0x52,
      ...u32(3024),
      ...u32(1964),
      8,
      6,
      0,
      0,
      0,
    ];
    const original = new File([new Uint8Array([...header, ...new Uint8Array(2048)])], "shot.png", {
      type: "image/png",
    });
    return Effect.gen(function* () {
      vi.stubGlobal("createImageBitmap", async () => ({
        width: 3024,
        height: 1964,
        close: () => {},
      }));
      vi.stubGlobal(
        "OffscreenCanvas",
        class {
          getContext() {
            return { fillRect: () => {}, drawImage: () => {} };
          }
          async convertToBlob(options: { type: string }) {
            return new Blob([new Uint8Array(1000)], { type: options.type });
          }
        },
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      yield* core.updateDevicePreferences({ resizeImageAttachments: resize });
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.click(HtmlLocator.role("button", { name: "Attach files" }));
      yield* TestFiles.choose([original]);
      yield* play.expect(HtmlLocator.role("button", { name: "Remove shot.png" })).toExist();
      assert.strictEqual(transferred.length, 1);
      assert.strictEqual(transferred[0] === original, !resize);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        LayersFixtures.makeTestWith(
          { url: "/threads/thread-1" },
          Layer.mergeAll(TestFiles.layer, recordingUploads),
        ),
      ),
    );
  },
);

it.effect("a file dropped on the composer attaches, not as a folder", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    const file = new File(["hello"], "notes.txt", { type: "text/plain" });
    yield* play.drop(Locator.attr("data-chat-composer-surface", "true"), { files: [file] });
    yield* play.expect(Locator.text("[notes.txt](t3-context:")).toExist();
    yield* play.expect(Locator.text("Type the folder path with @ instead.")).toBeAbsent();
  }).pipe(Effect.provide(LayersFixtures.makeTest({ url: "/threads/thread-1" }))),
);

it.effect("a failed upload stays as its chip, and Send uploads it again", () => {
  let attempts = 0;
  const sent: Array<SendPromptInput> = [];
  // The first upload fails, as a dropped connection would; the retry goes through.
  const flakyUploads = AttachmentUploadsFixtures.makeMemory({
    transfer: (_environmentId, _url, { onProgress }) =>
      ++attempts === 1
        ? Effect.fail(new AttachmentUploadError({ message: "offline", cause: null }))
        : Effect.sync(() => onProgress(1)),
  });
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    const file = new File(["hello"], "notes.txt", { type: "text/plain" });
    yield* play.drop(Locator.attr("data-chat-composer-surface", "true"), { files: [file] });
    // apps/web: a file shown inline has no tile; its chip reads "upload failed".
    yield* play
      .expect(HtmlLocator.role("button", { name: "Retry upload for notes.txt" }))
      .toBeAbsent();
    yield* play.expect(Locator.text("[notes.txt](t3-context:")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    assert.strictEqual(attempts, 2);
    assert.strictEqual(sent[0]?.attachments.length, 1);
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/threads/thread-1" },
        Layer.mergeAll(
          flakyUploads,
          ComposerApiFixtures.makeMemory({ onSend: (input) => sent.push(input) }),
        ),
      ),
    ),
  );
});

it.effect("files the provider can't take are refused before they are read", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    const image = new File([new Uint8Array(4)], "photo.jxl", { type: "image/jxl" });
    yield* play.drop(Locator.attr("data-chat-composer-surface", "true"), { files: [image] });
    yield* play
      .expect(
        Locator.text(
          "'photo.jxl' is not a supported image type. Attach GIF, HEIC, HEIF, JPEG, PNG, or WebP images.",
        ),
      )
      .toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Remove photo.jxl" })).toBeAbsent();
  }).pipe(Effect.provide(composerLayers({}))),
);

it.effect("Attach is hidden when the server takes no uploads", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Attach files" })).toBeAbsent();
  }).pipe(
    Effect.provide(
      composerLayers({
        catalog: { ...ComposerApiFixtures.MEMORY_COMPOSER_CATALOG, fileAttachmentMaxBytes: null },
      }),
    ),
  ),
);

it.effect("two long pastes attach under their own names", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    const long = "x".repeat(40_000);
    const paste = (): PromptEditorEvent => ({
      _tag: "PastedLongText",
      text: long,
      selection: { start: 0, end: 0 },
    });
    yield* play.mounted(MountPromptEditor, paste());
    yield* play.mounted(MountPromptEditor, paste());
    yield* play.expect(Locator.text("[pasted-text.txt](t3-context:")).toExist();
    yield* play.expect(Locator.text("[pasted-text-2.txt](t3-context:")).toExist();
    yield* play.expect(Locator.text("Large paste attached as pasted-text.txt")).toExist();
  }).pipe(Effect.provide(composerLayers({}))),
);

it.effect("a saved draft's image comes back with its thumbnail", () =>
  Effect.gen(function* () {
    const api = yield* ComposerApi.ComposerApi;
    const key = threadKey({
      environmentId: memoryEnvironmentId,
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
  }).pipe(Effect.provide(composerLayers({}))),
);

it.effect("an edited copy of a file restored without its bytes attaches next to it", () =>
  Effect.gen(function* () {
    const api = yield* ComposerApi.ComposerApi;
    const key = threadKey({
      environmentId: memoryEnvironmentId,
      threadId: ThreadId.make("thread-1"),
    });
    // A reload restores the uploaded file, but not the bytes a repeat is compared with.
    yield* api.saveDraft(key, {
      text: "",
      attachments: [
        {
          type: "file",
          id: ChatAttachmentId.make("att-notes"),
          name: "notes.txt",
          mimeType: "text/plain",
          sizeBytes: 4,
        },
      ],
    });
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.drop(Locator.attr("data-chat-composer-surface", "true"), {
      files: [new File(["gold"], "notes.txt", { type: "text/plain" })],
    });
    yield* play.expect(Locator.text("[notes.txt](t3-context:")).toExist();
  }).pipe(Effect.provide(composerLayers({}))),
);

it.effect("editing a queued message leaves the thread's saved draft alone", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      request: { seq: 1, ask: ComposerAsk.Replace({ id: "run-1", text: "Queued text" }) },
    });
    yield* play.mounted(MountPromptEditor, edited("Queued text, edited"));
    yield* TestClock.adjust("300 millis");
    yield* expectDraft(play, "");
  }).pipe(Effect.provide(composerLayers({}))),
);

it.effect("new thread starts one worktree thread per chosen model and opens the first", () => {
  const launched: Array<LaunchThreadInput> = [];
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedNewThreadView, {
      projects: [
        {
          id: ProjectId.make("proj-1"),
          environmentId: memoryEnvironmentId,
          title: "codething-mvp",
          workspaceRoot: "/workspace/codething-mvp",
          defaultProvider: ProviderInstanceId.make("devReplay"),
          defaultModel: "showcase",
        },
      ],
      modelOptions,
      primaryEnvironmentId: memoryEnvironmentId,
    });
    yield* play.expect(Locator.text("What should we build in")).toExist();

    // Shift-picking a second model in the picker starts the prompt on both, as in apps/web.
    yield* play.click(HtmlLocator.role("button", { name: /^Showcase/ }));
    yield* play.type(HtmlLocator.label("Search models"), "gpt");
    yield* play.keydown(HtmlLocator.label("Search models"), "Enter", { shift: true });
    yield* play.expect(HtmlLocator.role("button", { name: "Showcase, GPT-5" })).toExist();
    yield* play.keydown(HtmlLocator.label("Search models"), "Escape");
    yield* play.click(HtmlLocator.role("button", { name: "Permissions: Full access" }));
    yield* play.click(HtmlLocator.role("menuitemradio", { name: "Supervised" }));
    yield* play.mounted(MountPromptEditor, edited("Ship the composer"));
    yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
    yield* play.mounted(MountPromptEditor, submitRequested(1, "Ship the composer"));

    assert.deepStrictEqual(
      launched.map((input) => [input.model, input.workspace.type]),
      [
        ["showcase", "worktree"],
        ["gpt-5", "worktree"],
      ],
    );
    assert.strictEqual(launched[0]?.runtimeMode, "approval-required");
    assert.strictEqual(launched[0]?.text, "Ship the composer");
    const router = yield* Router.Router;
    assert.strictEqual(router.location().url, "/local/thread-launched-1");
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/new" },
        Layer.mergeAll(
          ComposerApiFixtures.makeMemory({ onLaunch: (input) => launched.push(input) }),
          ThreadApiFixtures.makeMemory({
            vcs: {
              status: {
                isRepo: true,
                hasPrimaryRemote: false,
                isDefaultRef: true,
                refName: GitRefName.make("main"),
                hasWorkingTreeChanges: false,
                workingTree: { files: [], insertions: 0, deletions: 0 },
                hasUpstream: false,
                aheadCount: 0,
                behindCount: 0,
                pr: null,
              },
            },
          }),
        ),
      ),
    ),
  );
});

it.effect(
  "the new-thread project picker highlights with the arrow keys and picks on Enter, as apps/web",
  () =>
    Effect.gen(function* () {
      const project = (id: string, title: string) => ({
        id: ProjectId.make(id),
        environmentId: memoryEnvironmentId,
        title,
        workspaceRoot: `/workspace/${title}`,
        defaultProvider: ProviderInstanceId.make("devReplay"),
        defaultModel: "showcase",
      });
      const play = yield* HtmlPlay.make(HostedNewThreadView, {
        projects: [project("proj-1", "codething-mvp"), project("proj-2", "docs-site")],
        modelOptions,
        primaryEnvironmentId: memoryEnvironmentId,
      });
      const highlighted = (name: string) =>
        Locator.inside(Locator.attr("data-highlighted"), HtmlLocator.role("option", { name }));
      yield* play.click(Locator.attr("data-draft-project-trigger"));
      const search = HtmlLocator.label("Search projects");
      yield* play.expect(highlighted("codething-mvp")).toExist();
      yield* play.keydown(search, "ArrowDown");
      yield* play.expect(highlighted("docs-site")).toExist();
      yield* play.expect(highlighted("codething-mvp")).toBeAbsent();
      yield* play.keydown(search, "ArrowUp");
      yield* play.keydown(search, "ArrowUp");
      yield* play
        .expect(Locator.inside(Locator.attr("data-highlighted"), Locator.text("Add project")))
        .toExist();
      yield* play.keydown(search, "ArrowUp");
      yield* play.keydown(search, "Enter");
      yield* play.expect(search).toBeAbsent();
      yield* play.expect(HtmlLocator.role("heading", { name: /docs-site/ })).toExist();
    }).pipe(
      Effect.provide(
        LayersFixtures.makeTestWith({ url: "/new" }, ComposerApiFixtures.makeMemory({})),
      ),
    ),
);

it.effect("a file dropped anywhere on a new thread's canvas attaches to its composer", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedNewThreadView, {
      projects: [
        {
          id: ProjectId.make("proj-1"),
          environmentId: memoryEnvironmentId,
          title: "codething-mvp",
          workspaceRoot: "/workspace/codething-mvp",
          defaultProvider: ProviderInstanceId.make("devReplay"),
          defaultModel: "showcase",
        },
      ],
      modelOptions,
      primaryEnvironmentId: memoryEnvironmentId,
    });
    const headline = HtmlLocator.role("heading", { name: /What should we build in/ });
    yield* play.expect(headline).toExist();
    yield* play.drop(headline, {
      files: [new File(["hello"], "notes.txt", { type: "text/plain" })],
    });
    // The prompt holds the draft's text until its editor loads, which a Play never mounts.
    yield* play.expect(Locator.text("[notes.txt](t3-context:")).toExist();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith({ url: "/new" }, ComposerApiFixtures.makeMemory({})),
    ),
  ),
);

it.effect("composer banners follow the environment's connection and server update", () =>
  Effect.gen(function* () {
    const retried: Array<string> = [];
    const notices = yield* SubscriptionRef.make<ComposerEnvironmentNotices>({
      connection: null,
      serverUpdate: null,
    });
    const offline = (
      phase: "reconnecting" | "connecting" | "offline",
      headline: string | null = null,
    ) =>
      SubscriptionRef.set(notices, {
        connection: {
          environmentId: EnvironmentId.make("local"),
          label: "Local",
          phase,
          error: null,
          awaitingApproval: false,
          headline,
          canDisconnect: false,
        },
        serverUpdate: null,
      });
    yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, {
        threadId: ThreadId.make("thread-1"),
        environmentId: memoryEnvironmentId,
        cwd: "/workspace/codething-mvp",
        isRunning: false,
        isSending: false,
        provider: ProviderInstanceId.make("codex"),
        model: "gpt-5",
        interactionMode: "default",
        modelOptions,
        sendsDirectly: true,
      });

      // A brief reconnect stays quiet for apps/web's 2 s grace.
      yield* offline("reconnecting");
      yield* play.expect(Locator.text("Local is reconnecting")).toBeAbsent();
      yield* TestClock.adjust("1 second");
      yield* play.expect(Locator.text("Local is reconnecting")).toBeAbsent();
      yield* TestClock.adjust("1 second");
      yield* play.expect(Locator.text("Local is reconnecting")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Retry now" }));
      assert.deepStrictEqual(retried, ["local"]);
      // An attempt in flight keeps the button in place, disabled, rather than removing it.
      yield* offline("connecting");
      yield* play.expect(HtmlLocator.role("button", { name: "Retry now" })).toBeDisabled();

      yield* offline("offline", "Local did not answer in time");
      yield* play.expect(HtmlLocator.role("alert")).toHaveText(/Local is offline/);
      yield* play.expect(Locator.text("Local did not answer in time")).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Reconnect" })).toExist();

      yield* SubscriptionRef.set(notices, {
        connection: null,
        serverUpdate: {
          status: "failed",
          stage: "installing",
          targetVersion: "2.1.0",
          message: "Disk full",
          serverName: null,
        },
      });
      yield* play.expect(Locator.text("Local is offline")).toBeAbsent();
      yield* play.expect(Locator.text("Could not update server")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Dismiss update notice" }));
      yield* play.expect(Locator.text("Could not update server")).toBeAbsent();
    }).pipe(
      Effect.provide(
        LayersFixtures.makeTestWith(
          { url: "/threads/thread-1" },
          ComposerApiFixtures.makeMemory({
            notices: SubscriptionRef.changes(notices),
            onRetryConnection: (id) => retried.push(id),
          }),
        ),
      ),
    );
  }),
);

it.effect(
  "closes the highlighted slash command's description tooltip when a modal opens over the menu (#46593)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      const tooltip = Locator.attr("data-slot", "tooltip-popup");
      yield* play.mounted(MountPromptEditor, edited("/mo"));
      yield* play.expect(HtmlLocator.role("option", { name: /\/model/ })).toExist();
      yield* play.expect(tooltip).toBeAbsent();

      // The measurement finds the description cut off, so its tooltip shows.
      yield* play.mounted(TrackHighlightedDescription, {
        _tag: "MeasuredDescription",
        truncated: true,
      });
      yield* play.expect(tooltip).toHaveText("Switch response model for this thread");

      // A modal makes the menu inert; the tooltip sits in the top layer and must close itself.
      yield* play.mounted(TrackHighlightedDescription, { _tag: "DismissedDescription" });
      yield* play.expect(tooltip).toBeAbsent();
    }).pipe(Effect.provide(composerLayers({}))),
);

it.effect(
  "the slash command's description tooltip closes when the pointer leaves its row (#47615)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      const tooltip = Locator.attr("data-slot", "tooltip-popup");
      yield* play.mounted(MountPromptEditor, edited("/mo"));
      yield* play.mounted(TrackHighlightedDescription, {
        _tag: "MeasuredDescription",
        truncated: true,
      });
      yield* play.expect(tooltip).toHaveText("Switch response model for this thread");

      // The row's mount reports the pointer leaving it, then coming back.
      yield* play.mounted(TrackHighlightedDescription, { _tag: "DismissedDescription" });
      yield* play.expect(tooltip).toBeAbsent();
      yield* play.mounted(TrackHighlightedDescription, { _tag: "RestoredDescription" });
      yield* play.expect(tooltip).toHaveText("Switch response model for this thread");
    }).pipe(Effect.provide(composerLayers({}))),
);

it.effect(
  "the suggestion menu keeps a row the pointer lands on where it is, and scrolls to keyed rows (#49079)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited("/"));
      yield* play.expectMount(TrackHighlightedDescription({ hovered: false }));

      const row = (name: RegExp) => HtmlLocator.role("option", { name });
      yield* play.fire(row(/^\/btw/), "pointerenter");
      yield* play.expect(row(/^\/btw/)).toHaveAttribute("aria-selected", "true");
      yield* play.expectMount(TrackHighlightedDescription({ hovered: true }));

      yield* play.keydown(HtmlLocator.label("Message"), "ArrowDown");
      yield* play.expect(row(/^\/clear/)).toHaveAttribute("aria-selected", "true");
      yield* play.expectMount(TrackHighlightedDescription({ hovered: false }));
    }).pipe(Effect.provide(composerLayers({}))),
);

it.effect("modified arrows reach the editor while composer suggestions are open (#49197)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    const prompt = HtmlLocator.label("Message");
    const row = (name: RegExp) => HtmlLocator.role("option", { name });
    yield* play.mounted(MountPromptEditor, edited("/"));
    yield* play.expect(row(/^\/model/)).toHaveAttribute("aria-selected", "true");
    for (const modifier of [{ ctrl: true }, { alt: true }, { meta: true }]) {
      yield* play.keydown(prompt, "ArrowDown", modifier);
      yield* play.expectIgnored();
      yield* play.expect(row(/^\/model/)).toHaveAttribute("aria-selected", "true");
    }
    yield* play.keydown(prompt, "ArrowDown");
    yield* play.expect(row(/^\/side/)).toHaveAttribute("aria-selected", "true");
  }).pipe(Effect.provide(composerLayers({}))),
);

it.effect("says so when a pasted image has not arrived yet (#47834)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, { _tag: "PastedUnreadyImage" });
    yield* play
      .expect(Locator.text("The pasted image has not finished copying. Paste again in a moment."))
      .toExist();
  }).pipe(Effect.provide(composerLayers({}))),
);

it.effect(
  "an unsaved citation comment is in the saved draft another thread returns to (#47282)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      const citation: AssistantCitation = {
        version: 1,
        environmentId: memoryEnvironmentId,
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
    }).pipe(Effect.provide(composerLayers({}))),
);

it.effect("Escape asks before discarding a citation comment, as apps/web (#51578)", () =>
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
  }).pipe(Effect.provide(composerLayers({}))),
);

const commentMic = Locator.inside(
  Locator.attr("data-citation-comment-editor", "true"),
  HtmlLocator.role("button", { name: "Start voice input" }),
);

const answerQuote: AssistantCitation = {
  version: 1,
  environmentId: memoryEnvironmentId,
  threadId: ThreadId.make("thread-1"),
  messageId: MessageId.make("msg-answer"),
  text: "clamp",
  start: 6,
  end: 11,
  prefix: "Added ",
  suffix: ".",
};

/** Opens a comment on a quote of the thread's answer and checks whether it offers the mic. */
const expectCommentMic = (destinationChosen: boolean) =>
  Effect.gen(function* () {
    if (destinationChosen) yield* chooseEnvironmentVoice;
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    const inbox = yield* PreviewComposerInbox;
    yield* inbox.deliverCitation(ThreadId.make("thread-1"), answerQuote);
    yield* play.mounted(MountPromptEditor, { _tag: "AnchoredCitation", start: 0 });
    yield* play.expect(HtmlLocator.label("Comment on selected text")).toExist();
    const mic = play.expect(commentMic);
    yield* destinationChosen ? mic.toExist() : mic.toBeAbsent();
  }).pipe(Effect.provide(composerLayers({})));

it.effect("a citation comment hides its mic until a voice destination is chosen, as apps/web", () =>
  Effect.gen(function* () {
    // Opening Voice settings from the comment would drop it, so apps/web offers no setup there.
    yield* expectCommentMic(false);
    yield* expectCommentMic(true);
  }),
);

it.effect(
  "dictating into an empty citation comment draws its level bars in the field, as apps/web (#53102)",
  () =>
    Effect.gen(function* () {
      yield* chooseEnvironmentVoice;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      const inbox = yield* PreviewComposerInbox;
      yield* inbox.deliverCitation(ThreadId.make("thread-1"), answerQuote);
      yield* play.mounted(MountPromptEditor, { _tag: "AnchoredCitation", start: 0 });
      const level = Locator.attr("data-citation-comment-dictation-level", "true");
      yield* play.expect(level).toBeAbsent();
      yield* play.click(commentMic);
      yield* play.expect(level).toExist();
      // The prompt keeps its text: the comment, not the prompt, is dictated.
      yield* play.expect(Locator.attr("data-chat-composer-dictation-level", "true")).toBeAbsent();
      yield* play.keydown(HtmlLocator.label("Comment on selected text"), "Escape");
      yield* play.expect(level).toBeAbsent();
    }).pipe(Effect.provide(composerLayers({}))),
);

it.effect("the mics follow a voice choice made while the composer is open, as apps/web", () =>
  Effect.gen(function* () {
    const core = yield* SettingsCoreApi.SettingsCoreApi;
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    const inbox = yield* PreviewComposerInbox;
    yield* inbox.deliverCitation(ThreadId.make("thread-1"), answerQuote);
    yield* play.mounted(MountPromptEditor, { _tag: "AnchoredCitation", start: 0 });
    yield* play.expect(commentMic).toBeAbsent();

    // Chosen in Settings → Voice (or another tab) with this composer still open.
    yield* chooseEnvironmentVoice;
    yield* play.expect(commentMic).toExist();

    yield* core.updateDevicePreferences({ voiceDestination: "off", voiceEnvironmentId: null });
    yield* play.expect(HtmlLocator.role("button", { name: "Start voice input" })).toBeAbsent();
  }).pipe(Effect.provide(composerLayers({}))),
);

it.effect("the mic follows the chosen environment's connection, as apps/web", () =>
  Effect.gen(function* () {
    const connected = yield* SubscriptionRef.make(true);
    yield* Effect.gen(function* () {
      yield* chooseEnvironmentVoice;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      const mic = HtmlLocator.role("button", { name: "Start voice input" });
      yield* play.expect(mic).toExist();

      // The environment drops while the choice stays: nothing would hear the audio.
      yield* SubscriptionRef.set(connected, false);
      yield* play.expect(mic).toBeAbsent();
      yield* SubscriptionRef.set(connected, true);
      yield* play.expect(mic).toExist();
    }).pipe(
      Effect.provide(
        LayersFixtures.makeTestWith(
          { url: "/threads/thread-1" },
          Layer.merge(
            ComposerApiFixtures.makeMemory({}),
            SettingsCoreApiFixtures.makeMemory({ voiceReady: SubscriptionRef.changes(connected) }),
          ),
        ),
      ),
    );
  }),
);

it.effect("the picker's Permissions menu opens on the checked mode and Tab closes it", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      runtimeMode: "full-access",
    });
    yield* play.click(HtmlLocator.role("button", { name: /^GPT-5/ }));
    yield* play.click(HtmlLocator.role("button", { name: "Permissions: Full access" }));
    const checked = HtmlLocator.role("menuitemradio", { name: "Full access" });
    yield* play.expect(checked).toBeFocused();
    yield* play.press("Tab");
    yield* play
      .expect(HtmlLocator.role("button", { name: "Permissions: Full access" }))
      .toHaveAttribute("aria-expanded", "false");
  }).pipe(Effect.provide(composerLayers({}))),
);

it.effect("Escape on a composer menu hands focus back to the prompt, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      runtimeMode: "approval-required",
    });
    const trigger = HtmlLocator.role("button", { name: /^Permissions:/ });
    yield* play.click(trigger);
    yield* play.keydown(HtmlLocator.role("menuitemradio", { name: /^Supervised/ }), "Escape");
    yield* play.expect(trigger).toHaveAttribute("aria-expanded", "false");
    yield* play.expect(Locator.attr("data-composer-prompt", "true")).toBeFocused();
  }).pipe(Effect.provide(composerLayers({}))),
);

it.effect("Escape on the picker's Permissions menu hands focus back to the prompt", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      runtimeMode: "full-access",
    });
    yield* play.click(HtmlLocator.role("button", { name: /^GPT-5/ }));
    yield* play.click(HtmlLocator.role("button", { name: "Permissions: Full access" }));
    yield* play.keydown(HtmlLocator.role("menuitemradio", { name: "Full access" }), "Escape");
    yield* play.expect(Locator.attr("data-composer-prompt", "true")).toBeFocused();
  }).pipe(Effect.provide(composerLayers({}))),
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
  }).pipe(Effect.provide(composerLayers({}))),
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
  }).pipe(Effect.provide(composerLayers({}))),
);

it.effect("Mod+S leaves the draft alone while a dialog or context menu is open (#46623)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("Draft in composer"));
    yield* TestClock.adjust("300 millis");

    yield* play.press("s", { meta: true, modal: true });
    yield* expectDraft(play, "Draft in composer");

    yield* play.press("s", { meta: true });
    yield* expectDraft(play, "");
  }).pipe(Effect.provide(composerLayers({}))),
);

it.effect("Mod+S typed in a field outside the composer leaves the draft alone (#46955)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("Draft in composer"));
    yield* TestClock.adjust("300 millis");

    yield* play.press("s", { meta: true, editable: true });
    yield* play.expectIgnored();
    yield* expectDraft(play, "Draft in composer");
  }).pipe(Effect.provide(composerLayers({}))),
);

it.effect("Stop takes Send's place while a turn runs, and waits until the stop lands", () =>
  Effect.gen(function* () {
    const running = { ...threadComposerProps, isRunning: true };
    const play = yield* HtmlPlay.make(HostedComposer, running);
    const stop = HtmlLocator.role("button", { name: "Stop generation" });
    const stopping = HtmlLocator.role("button", { name: "Stopping" });
    yield* play.expect(HtmlLocator.role("button", { name: "Steer message" })).toBeAbsent();
    // apps/web: Escape stops the turn, which the tooltip names.
    yield* play.focus(stop);
    yield* play.expect(Locator.attr("data-slot", "tooltip-popup")).toHaveText("Interrupt (Esc)");

    yield* play.click(stop);
    yield* play.expect(stopping).toHaveAttribute("disabled", "");
    // apps/web re-enables a stop that has not landed after 10 s.
    yield* TestClock.adjust("10 seconds");
    yield* play.expect(stop).toExist();

    play.root.setProps({ ...running, isRunning: false });
    yield* play.expect(stop).toBeAbsent();
    yield* play.expect(HtmlLocator.role("button", { name: "Submit message" })).toExist();
  }).pipe(Effect.provide(composerLayers({}))),
);

it.effect("the stop shortcut shows Stop as Stopping, like a click, as apps/web (#57268)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      isRunning: true,
      request: { seq: 1, ask: ComposerAsk.Stop() },
    });
    yield* play
      .expect(HtmlLocator.role("button", { name: "Stopping" }))
      .toHaveAttribute("disabled", "");
  }).pipe(Effect.provide(composerLayers({}))),
);

it.effect("holding Command while a turn runs flips Send to the alternate action", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, { ...threadComposerProps, isRunning: true });
    yield* play.mounted(MountPromptEditor, edited("Also check the tests"));
    yield* play.expect(HtmlLocator.role("button", { name: "Steer message" })).toExist();

    const mac = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? "");
    yield* play.press(mac ? "Meta" : "Control", mac ? { meta: true } : { ctrl: true });
    yield* play.expect(HtmlLocator.role("button", { name: "Queue message" })).toExist();
  }).pipe(Effect.provide(composerLayers({}))),
);

it.effect("an offered prompt suggestion shows a Tab key that a tap puts in the prompt", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    // The placeholder is hidden from screen readers, its Tab key with it.
    const use = Locator.text("⇥ Tab");
    yield* play.expect(Locator.text("Run the tests")).toExist();
    // A mouse click on the hint is aimed at the editor: it focuses the prompt and keeps the offer.
    yield* play.click(use);
    yield* play.expect(HtmlLocator.label("Message")).toBeFocused();
    yield* play.expect(use).toExist();
    yield* play.fire(use, "click", { pointerType: "touch" });
    yield* play.expect(use).toBeAbsent();
    yield* play.expect(Locator.text("Run the tests")).toExist();
  }).pipe(Effect.provide(composerLayers({ suggestion: "Run the tests" }))),
);

it.effect(
  "an RTL prompt suggestion follows its own direction, its Tab key stays LTR (#50598)",
  () =>
    Effect.gen(function* () {
      const desktop = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* desktop.expect(Locator.text("הרץ את הבדיקות")).toHaveAttribute("dir", "auto");
      yield* desktop.expect(Locator.text("⇥ Tab")).toHaveAttribute("dir", "ltr");
      yield* TestMediaQueries.set("(width < 40rem)", true);
      const phone = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* phone
        .expect(
          Locator.inside(
            HtmlLocator.role("button", { name: "Expand composer" }),
            Locator.text("הרץ את הבדיקות"),
          ),
        )
        .toHaveAttribute("dir", "auto");
    }).pipe(
      Effect.provide(
        LayersFixtures.makeTestWith(
          { url: "/threads/thread-1" },
          Layer.merge(
            ComposerApiFixtures.makeMemory({ suggestion: "הרץ את הבדיקות" }),
            TestMediaQueries.layer,
          ),
        ),
      ),
    ),
);

it.effect("Right Arrow puts an offered suggestion in the prompt, unless modified (#49818)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    const prompt = HtmlLocator.label("Message");
    const use = Locator.text("⇥ Tab");
    yield* play.expect(use).toExist();
    for (const modifier of [{ shift: true }, { alt: true }, { ctrl: true }, { meta: true }]) {
      yield* play.keydown(prompt, "ArrowRight", modifier);
      yield* play.expectIgnored();
      yield* play.expect(use).toExist();
    }
    yield* play.keydown(prompt, "ArrowRight");
    yield* play.expect(use).toBeAbsent();
    yield* play.expect(Locator.text("Run the tests")).toExist();
  }).pipe(Effect.provide(composerLayers({ suggestion: "Run the tests" }))),
);

it.effect("Escape in an empty prompt sets the offered suggestion aside", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.expect(Locator.text("Run the tests")).toExist();
    yield* play.keydown(HtmlLocator.label("Message"), "Escape");
    yield* play.expect(Locator.text("Run the tests")).toBeAbsent();
  }).pipe(Effect.provide(composerLayers({ suggestion: "Run the tests" }))),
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
      threadKey({ environmentId: memoryEnvironmentId, threadId: ThreadId.make("thread-1") }),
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
  }).pipe(Effect.provide(LayersFixtures.makeTest({ url: "/threads/thread-1" }))),
);

const decodeThreadShell = Schema.decodeSync(OrchestrationV2ThreadShell);

const linkedThreadShell = (id: string, title: string) =>
  decodeThreadShell({
    id,
    projectId: "proj-9",
    title,
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: DateTime.makeUnsafe("2026-11-01T12:00:00.000Z"),
    updatedAt: DateTime.makeUnsafe("2026-11-01T12:00:00.000Z"),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  });

it.effect("a thread from a linked machine dropped on the composer becomes a mention", () => {
  const linkedMachine = EnvironmentId.make("linked-machine");
  const thread = linkedThreadShell("thread-9", "Linked work");
  const shellState = Stream.succeed({
    ...EMPTY_SHELL_STATE,
    snapshot: Option.some({
      schemaVersion: 1,
      snapshotSequence: 0,
      projects: [],
      threads: [thread],
      archivedThreads: [],
    }),
  });
  const shells = Layer.succeed(
    EnvironmentShells.EnvironmentShells,
    EnvironmentShells.EnvironmentShells.of({
      changes: () => shellState,
      quietChanges: () => shellState,
    }),
  );
  const linked = LinkedEnvironmentsFixtures.makeMemory(
    new Map([[memoryEnvironmentId, new Map([[linkedMachine, "Laptop"]])]]),
  );
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.drop(Locator.attr("data-chat-composer-surface", "true"), {
      data: {
        [THREAD_DRAG_TYPE]: threadKey({ environmentId: linkedMachine, threadId: thread.id }),
      },
    });
    yield* expectDraft(
      play,
      `${formatComposerContextReference(
        threadContextRecord({ environmentId: linkedMachine, threadId: thread.id }, "Linked work"),
      )} `,
    );
    yield* play.expect(Locator.text("Loading thread context…")).toBeAbsent();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith({ url: "/threads/thread-1" }, Layer.merge(shells, linked)),
    ),
  );
});

it.effect("a thread group heading dropped on the composer adds every member, as apps/web", () => {
  const linkedMachine = EnvironmentId.make("linked-machine");
  const threads = [
    linkedThreadShell("thread-8", "Launch notes"),
    linkedThreadShell("thread-9", "Launch docs"),
  ];
  const shellState = Stream.succeed({
    ...EMPTY_SHELL_STATE,
    snapshot: Option.some({
      schemaVersion: 1,
      snapshotSequence: 0,
      projects: [],
      threads,
      archivedThreads: [],
    }),
  });
  const shells = Layer.succeed(
    EnvironmentShells.EnvironmentShells,
    EnvironmentShells.EnvironmentShells.of({
      changes: () => shellState,
      quietChanges: () => shellState,
    }),
  );
  const linked = LinkedEnvironmentsFixtures.makeMemory(
    new Map([[memoryEnvironmentId, new Map([[linkedMachine, "Laptop"]])]]),
  );
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.drop(Locator.attr("data-chat-composer-surface", "true"), {
      data: {
        [THREADS_DRAG_TYPE]: threads
          .map((thread) => threadKey({ environmentId: linkedMachine, threadId: thread.id }))
          .join("\n"),
      },
    });
    yield* expectDraft(
      play,
      `${threads
        .map((thread) =>
          formatComposerContextReference(
            threadContextRecord(
              { environmentId: linkedMachine, threadId: thread.id },
              thread.title,
            ),
          ),
        )
        .join(" ")} `,
    );
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith({ url: "/threads/thread-1" }, Layer.merge(shells, linked)),
    ),
  );
});

it.effect(
  "a thread from another machine dropped on the composer reports when it can't be read",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      const elsewhere = threadKey({
        environmentId: EnvironmentId.make("other-machine"),
        threadId: ThreadId.make("thread-9"),
      });
      yield* play.drop(Locator.attr("data-chat-composer-surface", "true"), {
        data: { [THREAD_DRAG_TYPE]: elsewhere },
      });
      yield* play.expect(Locator.text("Unable to read the dropped thread")).toExist();
    }).pipe(Effect.provide(LayersFixtures.makeTest({ url: "/threads/thread-1" }))),
);

it.effect("a digit key picks the open question's option, unless typed into a field", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      pendingQuestion: {
        requestId: RuntimeRequestId.make("req-1"),
        dismissible: false,
        canRespond: true,
        questions: [
          {
            id: "tests",
            header: "Tests",
            question: "Which suites?",
            options: [
              { label: "unit", description: "Fast", value: "unit" },
              { label: "e2e", description: "Slow", value: "e2e" },
            ],
            multiSelect: true,
            allowCustomAnswer: true,
          },
        ],
      },
    });
    const e2e = HtmlLocator.role("button", { name: /^e2e/ });
    yield* play.press("2", { editable: true });
    yield* play.expectIgnored();
    yield* play.expect(e2e).toHaveAttribute("aria-pressed", "false");
    yield* play.press("2");
    yield* play.expect(e2e).toHaveAttribute("aria-pressed", "true");
    yield* play.expect(HtmlLocator.role("button", { name: "Submit" })).toExist();
  }).pipe(Effect.provide(composerLayers({}))),
);

it.effect("in the answer box, Option (Alt) and a digit picks the question's option", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      pendingQuestion: {
        requestId: RuntimeRequestId.make("req-1"),
        dismissible: false,
        canRespond: true,
        questions: [
          {
            id: "tests",
            header: "Tests",
            question: "Which suites?",
            options: [
              { label: "unit", description: "Fast", value: "unit" },
              { label: "e2e", description: "Slow", value: "e2e" },
            ],
            multiSelect: true,
            allowCustomAnswer: true,
          },
        ],
      },
    });
    const prompt = Locator.attr("data-composer-prompt", "true");
    const e2e = HtmlLocator.role("button", { name: /^e2e/ });
    const badge = isMacPlatform(currentPlatform()) ? "⌥2" : "Alt+2";
    yield* play.expect(Locator.text("2")).toExist();
    yield* play.focus(prompt);
    yield* play.expect(Locator.text(badge)).toExist();
    yield* play.keydown(prompt, "2", { code: "Digit2" });
    yield* play.expectIgnored();
    yield* play.expect(e2e).toHaveAttribute("aria-pressed", "false");
    yield* play.keydown(prompt, "™", { code: "Digit2", alt: true });
    yield* play.expect(e2e).toHaveAttribute("aria-pressed", "true");
  }).pipe(Effect.provide(composerLayers({}))),
);

it.effect("a slash query the provider's finished workspace scan has no match for says so", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("/@src"));
    yield* play.expect(Locator.text("No matching command.")).toExist();
    yield* play.expect(Locator.text("Searching workspace skills...")).toBeAbsent();
  }).pipe(Effect.provide(composerLayers({}))),
);

it.effect(
  "an app's message is queued after the turn on the thread's model, leaving the draft",
  () => {
    const sent: Array<SendPromptInput> = [];
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        isRunning: true,
        request: { seq: 1, ask: ComposerAsk.SendQueued({ text: "From the app" }) },
      });
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      assert.strictEqual(sent.length, 1);
      assert.strictEqual(sent[0]?.text, "From the app");
      assert.strictEqual(sent[0]?.dispatchMode, "queue");
      assert.strictEqual(sent[0]?.model, "gpt-5");
      yield* expectDraft(play, "");
    }).pipe(Effect.provide(composerLayers({ onSend: (input) => sent.push(input) })));
  },
);

const repliedCitation: AssistantCitation = {
  version: 1,
  environmentId: memoryEnvironmentId,
  threadId: ThreadId.make("thread-1"),
  messageId: MessageId.make("msg-answer"),
  text: "Added clamp to src/math.ts.",
  start: 0,
  end: 27,
  prefix: "",
  suffix: "",
};

it.effect("a reply names the response in a banner and sends it as context", () => {
  const sent: Array<SendPromptInput> = [];
  return Effect.gen(function* () {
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
    assert.strictEqual(sent[0]?.replyTo?.kind, "response");
    assert.strictEqual(sent[0]?.replyTo?.citation.messageId, "msg-answer");
    yield* play.expect(Locator.text("Replying to")).toBeAbsent();
  }).pipe(Effect.provide(composerLayers({ onSend: (input) => sent.push(input) })));
});

// apps/web measures the footer: the chip drops its label, then moves into the menu.
it.effect("a narrow footer's More composer controls menu holds the permissions", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      runtimeMode: "approval-required",
    });
    yield* play.expect(HtmlLocator.role("button", { name: "More composer controls" })).toBeAbsent();
    yield* play.expect(HtmlLocator.role("button", { name: /^Permissions:/ })).toExist();
    // First the label leaves, as apps/web's icon-only block; the chip keeps its name.
    yield* play.mounted(MeasurePermissionsFit, { overflow: false, compact: true });
    yield* play.expect(HtmlLocator.role("button", { name: /^Permissions:/ })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "More composer controls" })).toBeAbsent();
    yield* play.mounted(MeasurePermissionsFit, { overflow: true, compact: false });
    yield* play.expect(HtmlLocator.role("button", { name: /^Permissions:/ })).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: "More composer controls" }));
    yield* play.click(HtmlLocator.role("menuitemradio", { name: /^Full access/ }));
    // Back on the default mode, neither the chip nor its overflow has anything to show.
    yield* play.expect(HtmlLocator.role("button", { name: "More composer controls" })).toBeAbsent();
  }).pipe(Effect.provide(composerLayers({}))),
);

it.effect("a thread whose provider the server no longer offers points to provider settings", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      provider: ProviderInstanceId.make("retired"),
    });
    yield* play.expect(HtmlLocator.role("button", { name: "Open provider settings" })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: /^GPT-5/ })).toBeAbsent();
  }).pipe(Effect.provide(composerLayers({}))),
);

it.effect("thread notices from the parent show above the composer, as apps/web's", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      handoff: {
        state: "pending",
        handoffId: "handoff-1",
        machine: "nucbox",
        origin: "",
        error: null,
        canMove: true,
        canAdopt: false,
        busy: false,
      },
      branchMismatch: {
        key: "thread-1:main",
        threadBranch: "feature/x",
        currentBranch: "main",
        restoreDisabled: false,
        restoring: false,
        // apps/web shows it once a draft revealed it; this one already did.
        revealed: true,
      },
      runtimeMode: "full-access",
      runtimeModeDenials: {
        "full-access": {
          title: "Your organization does not allow Full access",
          fallback: "auto",
        },
      },
    });
    yield* play.expect(Locator.text("Moving to nucbox when this turn ends")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Keep it here" })).toExist();
    yield* play.expect(Locator.text("Branch changed from feature/x")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: /^Switch to / })).toExist();
  }).pipe(Effect.provide(composerLayers({}))),
);

it.effect("the stash badge sits in the banner dock and opens the stash over the prompt", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("Park this idea"));
    yield* play.press("s", { meta: true });
    const badge = HtmlLocator.role("button", { name: "Stashed prompts: 1. Open stash." });
    yield* play.click(badge);
    yield* play
      .expect(HtmlLocator.role("button", { name: "Restore stashed prompt: Park this idea" }))
      .toExist();
  }).pipe(Effect.provide(composerLayers({}))),
);

it.effect(
  "the open stash's arrows move its highlight and Mod+Backspace, without Shift or Alt, deletes it (#49473)",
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
    }).pipe(Effect.provide(composerLayers({}))),
);

it.effect("a stashed Hebrew prompt opening with an English word reads right to left", () =>
  Effect.gen(function* () {
    const text = "PR נפתח עם תיקון חשוב.";
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited(text));
    yield* play.press("s", { meta: true });
    yield* play.click(HtmlLocator.role("button", { name: "Stashed prompts: 1. Open stash." }));
    yield* play.expect(Locator.text(text)).toHaveAttribute("dir", "rtl");
  }).pipe(Effect.provide(composerLayers({}))),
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
  }).pipe(Effect.provide(composerLayers({}))),
);

it.effect("Left in an empty model search moves focus to the provider rail", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.click(HtmlLocator.role("button", { name: /^GPT-5/ }));
    yield* play.keydown(HtmlLocator.label("Search models"), "ArrowLeft");
    yield* play.expect(HtmlLocator.role("button", { name: "Codex" })).toBeFocused();
  }).pipe(Effect.provide(composerLayers({}))),
);

const withCodex = (
  changes: Partial<(typeof ComposerApiFixtures.MEMORY_COMPOSER_CATALOG.providers)[number]>,
) => ({
  ...ComposerApiFixtures.MEMORY_COMPOSER_CATALOG,
  providers: ComposerApiFixtures.MEMORY_COMPOSER_CATALOG.providers.map((provider) =>
    provider.instanceId === "codex" ? { ...provider, ...changes } : provider,
  ),
});

it.effect("a provider with several backends lists each as a section that opens its models", () => {
  const fx = ProviderInstanceId.make("fx");
  const catalog = {
    ...ComposerApiFixtures.MEMORY_COMPOSER_CATALOG,
    providers: [
      {
        instanceId: fx,
        driver: "fx",
        displayName: "fx",
        supportedRuntimeModes: [],
        showInteractionModeToggle: true,
        enabled: true,
        pickerReady: true,
        offersSetup: false,
        statusMessage: "",
        skills: [],
        slashCommands: [],
        subProviders: [{ name: "Bedrock" }, { name: "Vertex", unavailableReason: "Signed out." }],
        models: [
          { slug: "auto", name: "Auto", descriptors: [] },
          { slug: "opus", name: "Opus", subProvider: "Bedrock", descriptors: [] },
        ],
      },
    ],
  };
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      provider: fx,
      model: "auto",
      modelOptions: [
        { provider: fx, providerLabel: "fx", model: "auto", modelLabel: "Auto" },
        { provider: fx, providerLabel: "fx", model: "opus", modelLabel: "Opus" },
      ],
    });
    yield* play.click(HtmlLocator.role("button", { name: /^Auto/ }));
    yield* play.expect(Locator.text("1 model")).toExist();
    yield* play.expect(Locator.text("Signed out.")).toExist();
    yield* play.expect(HtmlLocator.role("option", { name: "Opus, fx" })).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: /^Bedrock/ }));
    yield* play.expect(HtmlLocator.role("option", { name: "Opus, fx" })).toExist();
  }).pipe(Effect.provide(composerLayers({ catalog })));
});

it.effect("a signed-out provider's tab offers setup in place of its models", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      provider: ProviderInstanceId.make("devReplay"),
      model: "showcase",
    });
    yield* play.click(HtmlLocator.role("button", { name: /^Showcase/ }));
    yield* play.click(HtmlLocator.role("button", { name: "Codex: Unavailable." }));
    yield* play.expect(Locator.text("Open provider setup to sign in.")).toExist();
    yield* play.expect(HtmlLocator.role("option", { name: "GPT-5, Codex" })).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: "Open provider setup" }));
    yield* play.expect(HtmlLocator.label("Search models")).toBeAbsent();
  }).pipe(
    Effect.provide(
      composerLayers({
        catalog: withCodex({
          pickerReady: false,
          unavailableLabel: "Codex: Unavailable.",
          offersSetup: true,
          statusMessage: "Open provider setup to sign in.",
        }),
      }),
    ),
  ),
);

it.effect("a provider turned off in settings has no tab in the picker", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      provider: ProviderInstanceId.make("devReplay"),
      model: "showcase",
    });
    yield* play.click(HtmlLocator.role("button", { name: /^Showcase/ }));
    yield* play.expect(HtmlLocator.role("button", { name: "Replay (dev)" })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: /^Codex/ })).toBeAbsent();
  }).pipe(
    Effect.provide(composerLayers({ catalog: withCodex({ enabled: false, pickerReady: false }) })),
  ),
);

it.effect(
  "a provider tab names the models an update unlocks, with a link to provider settings",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.click(HtmlLocator.role("button", { name: /^GPT-5/ }));
      yield* play.click(HtmlLocator.role("button", { name: "Codex" }));
      yield* play
        .expect(
          Locator.text("Update the Codex CLI to v0.130.0 or newer to use GPT-6.", { exact: false }),
        )
        .toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Provider settings" })).toExist();
    }).pipe(
      Effect.provide(
        composerLayers({
          catalog: withCodex({
            updateRequiredModels: [{ slug: "gpt-6", name: "GPT-6", minVersion: "0.130.0" }],
          }),
        }),
      ),
    ),
);

// apps/web's /usage-limits: the selected provider's limits open in the banner dock.
const codexWithLimits = (usageLimits: boolean, resetCredits = 0) =>
  ServerConfigFixtures.serverConfig({
    providers: [
      {
        instanceId: "codex",
        driver: "codex",
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated", label: "Pro" },
        checkedAt: "2026-11-26T12:00:00.000Z",
        models: [],
        ...(usageLimits
          ? {
              usageLimits: {
                checkedAt: "2026-11-26T12:00:00.000Z",
                windows: [
                  {
                    id: "five_hour",
                    kind: "session",
                    label: "Session",
                    usedPercent: 38,
                    resetsAt: "2026-11-26T15:00:00.000Z",
                    windowDurationMins: 300,
                  },
                ],
                ...(resetCredits > 0 ? { resetCredits: { availableCount: resetCredits } } : {}),
              },
            }
          : {}),
      },
    ],
  });

const usageLimitsLayers = (usageLimits: boolean, sent: Array<SendPromptInput>, resetCredits = 0) =>
  LayersFixtures.makeTestWith(
    { url: "/threads/thread-1" },
    Layer.merge(
      ComposerApiFixtures.makeMemory({ onSend: (input) => sent.push(input) }),
      ServerConfigFixtures.makeMemory(codexWithLimits(usageLimits, resetCredits)),
    ),
  );

// apps/web's ResetCredits: "Use reset" asks first, then says how the redemption went.
it.effect("a banked reset credit is spent from the usage limits after confirming", () => {
  const sent: Array<SendPromptInput> = [];
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("/usage-limits"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    yield* play.expect(Locator.text("1 reset credit banked")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Use reset" }));
    yield* play.expect(Locator.text("Use a reset credit?")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Use credit" }));
    yield* play.expect(Locator.text("Reset applied. Your windows have cleared.")).toExist();
  }).pipe(Effect.provide(usageLimitsLayers(true, sent, 1)));
});

it.effect("sending /usage-limits opens the provider's usage limits, which Dismiss closes", () => {
  const sent: Array<SendPromptInput> = [];
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("/usage-limits"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    yield* play.expect(Locator.text("Usage limits")).toExist();
    yield* play.expect(Locator.text("Codex · Pro")).toExist();
    yield* play.expect(Locator.text("62% left")).toExist();
    yield* expectDraft(play, "");
    assert.strictEqual(sent.length, 0);

    yield* play.click(HtmlLocator.role("button", { name: "Dismiss usage limits" }));
    yield* play.expect(Locator.text("Usage limits")).toBeAbsent();
  }).pipe(Effect.provide(usageLimitsLayers(true, sent)));
});

// apps/web's "Show usage consumed": the bars fill with what is used.
it.effect("usage limits read as used when Show usage consumed is on", () => {
  const sent: Array<SendPromptInput> = [];
  return Effect.gen(function* () {
    const core = yield* SettingsCoreApi.SettingsCoreApi;
    yield* core.updateClientSettings({ usageLimitsShowUsed: true });
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("/usage-limits"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    yield* play.expect(Locator.text("38% used")).toExist();
    yield* play.expect(Locator.text("62% left")).toBeAbsent();
  }).pipe(Effect.provide(usageLimitsLayers(true, sent)));
});

it.effect("picking /usage-limits in the slash menu opens the usage limits", () => {
  const sent: Array<SendPromptInput> = [];
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("/usage"));
    yield* play.click(HtmlLocator.role("option", { name: /\/usage-limits/ }));
    yield* play.expect(Locator.text("62% left")).toExist();
    yield* expectDraft(play, "");
  }).pipe(Effect.provide(usageLimitsLayers(true, sent)));
});

it.effect("a modified Tab leaves the slash menu's highlighted command unpicked (#58654)", () => {
  const sent: Array<SendPromptInput> = [];
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("/usage"));
    yield* play.expect(HtmlLocator.role("option", { name: /\/usage-limits/ })).toExist();
    const prompt = HtmlLocator.label("Message");
    for (const modifiers of [{ ctrl: true }, { meta: true }, { alt: true }]) {
      yield* play.keydown(prompt, "Tab", modifiers);
      yield* play.expectIgnored();
    }
    yield* play.expect(Locator.text("62% left")).toBeAbsent();
    yield* play.expect(HtmlLocator.role("option", { name: /\/usage-limits/ })).toExist();
    yield* play.keydown(prompt, "Tab");
    yield* play.expect(Locator.text("62% left")).toExist();
  }).pipe(Effect.provide(usageLimitsLayers(true, sent)));
});

it.effect("/usage-limits goes to a provider that reports no limits", () => {
  const sent: Array<SendPromptInput> = [];
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("/usage-limits"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    yield* expectDraft(play, "");
    assert.strictEqual(sent[0]?.text, "/usage-limits");
    yield* play.expect(Locator.text("Usage limits")).toBeAbsent();
  }).pipe(Effect.provide(usageLimitsLayers(false, sent)));
});

// apps/web's /feedback on Codex: the session goes to OpenAI instead of the agent, and a banner
// reports it with the thread id to copy.
it.effect("/feedback on Codex uploads the session and shows the feedback thread id", () => {
  const sent: Array<SendPromptInput> = [];
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("/feedback flaky tests"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    yield* play.expect(Locator.text("Feedback sent to OpenAI")).toExist();
    yield* play.expect(Locator.text("Thread ID: feedback-1")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Copy ID" })).toExist();
    yield* expectDraft(play, "");
    assert.strictEqual(sent.length, 0);

    yield* play.click(HtmlLocator.role("button", { name: "Dismiss feedback notice" }));
    yield* play.expect(Locator.text("Feedback sent to OpenAI")).toBeAbsent();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/threads/thread-1" },
        ComposerApiFixtures.makeMemory({ onSend: (input) => sent.push(input) }),
      ),
    ),
  );
});

it.effect("files dropped on another thread's row join its draft on that thread's machine", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    const api = yield* ComposerApi.ComposerApi;
    const row = HtmlLocator.role("button", { name: /^Try Effect UI/ });
    yield* play.expect(row).toExist();

    yield* play.drop(row, { files: [new File(["hello"], "notes.txt", { type: "text/plain" })] });
    yield* play.expect(Locator.text("notes.txt")).toExist();
    const match = /^\/([^/]+)\/([^/]+)$/.exec(router.location().url);
    assert.isNotNull(match);
    const draft = yield* api.loadDraft(
      threadKey({ environmentId: memoryEnvironmentId, threadId: ThreadId.make(match![2]!) }),
    );
    const attachment = Option.getOrThrow(draft).attachments[0];
    assert.strictEqual(attachment?.name, "notes.txt");
    // As a file attached in the composer: a machine switch later knows where it is.
    assert.strictEqual(attachment?.environmentId, memoryEnvironmentId);
  }).pipe(Effect.provide(LayersFixtures.makeTestWith({ url: "/" }, TestMediaQueries.layer))),
);

// apps/web's `composerEmpty` in the composer's own shortcuts: a rule gated on it runs only while
// the draft holds nothing.
it.effect("a composer shortcut gated on composerEmpty skips a draft that holds text", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    const picker = HtmlLocator.label("Search models");
    yield* play.press("y", { meta: true, alt: true });
    yield* play.expect(picker).toExist();
    yield* play.keydown(picker, "Escape");
    yield* play.expect(picker).toBeAbsent();

    yield* play.mounted(MountPromptEditor, edited("Keep this"));
    yield* play.press("y", { meta: true, alt: true });
    yield* play.expectIgnored();
    yield* play.expect(picker).toBeAbsent();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/threads/thread-1" },
        ComposerApiFixtures.makeMemory({
          catalog: {
            ...ComposerApiFixtures.MEMORY_COMPOSER_CATALOG,
            keybindings: [
              ...DEFAULT_RESOLVED_KEYBINDINGS,
              ...compileResolvedKeybindingsConfig([
                { key: "mod+alt+y", command: "modelPicker.toggle", when: "composerEmpty" },
              ]),
            ],
          },
        }),
      ),
    ),
  ),
);

it.effect(
  "a :skill pick puts the skill file's instructions in the draft, as apps/web (#45126)",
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
        composerLayers({
          catalog: withCodex({
            skills: [{ name: "readme", path: "README.md", enabled: true }],
          }),
        }),
      ),
    ),
);

it.effect(
  "/secret adds a key from a dialog where it was typed, saved out of chat, as apps/web (#60929)",
  () => {
    const key = `sk-or-v1-${"0123456789abcdef".repeat(4)}`;
    return Effect.gen(function* () {
      const calls = yield* Ref.make<ReadonlyArray<ThreadApi.ThreadApiCall>>([]);
      yield* Effect.gen(function* () {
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
        assert.deepStrictEqual(yield* Ref.get(calls), [
          { _tag: "storePastedSecret", threadId: ThreadId.make("thread-1") },
        ]);
      }).pipe(
        Effect.provide(
          LayersFixtures.makeTestWith(
            { url: "/threads/thread-1" },
            Layer.mergeAll(
              ComposerApiFixtures.makeMemory({}),
              ThreadApiFixtures.makeMemory({ calls }),
            ),
          ),
        ),
      );
    });
  },
);

it.effect(
  "Secure key stores a pasted key and puts only its file reference in the draft, as apps/web",
  () => {
    const key = `sk-or-v1-${"0123456789abcdef".repeat(4)}`;
    return Effect.gen(function* () {
      const calls = yield* Ref.make<ReadonlyArray<ThreadApi.ThreadApiCall>>([]);
      yield* Effect.gen(function* () {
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
          keys: [
            { name: "OPENROUTER_API_KEY", value: Redacted.make(key), text: Redacted.make(key) },
          ],
        });
        yield* play.expect(HtmlLocator.role("button", { name: "OPENROUTER_API_KEY" })).toExist();
        yield* play
          .expect(
            HtmlLocator.role("button", { name: "Secure or remove pending keys before sending." }),
          )
          .toBeDisabled();
        yield* play.press("s", { meta: true });
        yield* play
          .expect(Locator.text("Secure or remove pending keys before stashing."))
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
            ),
          )
          .toExist();
        yield* play.expect(Locator.text(key)).toBeAbsent();
        assert.deepStrictEqual(yield* Ref.get(calls), [
          { _tag: "storePastedSecret", threadId: ThreadId.make("thread-1") },
        ]);
        // The saved key's file is on this machine, so its stash entry restores only here.
        yield* play.press("s", { meta: true });
        yield* play
          .expect(HtmlLocator.role("button", { name: "Stashed prompts: 1. Open stash." }))
          .toExist();
        const [entry] = yield* (yield* ComposerApi.ComposerApi).listStash;
        assert.strictEqual(entry?.secretEnvironmentId, memoryEnvironmentId);
      }).pipe(
        Effect.provide(
          LayersFixtures.makeTestWith(
            { url: "/threads/thread-1" },
            Layer.mergeAll(
              ComposerApiFixtures.makeMemory({}),
              ThreadApiFixtures.makeMemory({ calls }),
            ),
          ),
        ),
      );
    });
  },
);
