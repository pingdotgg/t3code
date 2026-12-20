import {
  type AssistantCitation,
  ChatAttachmentId,
  ComposerContextId,
  type DesktopSnapShot,
  type DesktopSnapShotEvent,
  EnvironmentId,
  type FileContextRecord,
  type ImageContextRecord,
  type TerminalContextRecord,
  MessageId,
  OrchestrationV2ThreadShell,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  ProjectId,
  AssetAttachmentNotFoundError,
  OrchestrationV2DispatchCommandError,
  ProviderUploadFeedbackError,
  ServerProvider,
  WS_METHODS,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  ThreadPullRequestLink,
  TurnItemId,
} from "@t3tools/contracts";
import { Component, Router, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { HtmlLocator, HtmlPlay, TestFiles, TestMediaQueries } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { AtomRegistry } from "effect/reactivity";

import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import {
  compileResolvedKeybindingsConfig,
  DEFAULT_RESOLVED_KEYBINDINGS,
} from "@t3tools/shared/keybindings";
import {
  collectComposerContextReferences,
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  environmentContextRecord,
  formatComposerContextReference,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { currentPlatform } from "../src/lib/keybindings.ts";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { AppNoDeps } from "../src/components/App.ts";
import { Composer, ComposerEvents, ComposerProps } from "../src/components/Composer.ts";
import { AppRoute } from "../src/routes.ts";
import type { PendingQuestion } from "../src/model.ts";
import { ComposerAsk } from "../src/components/composer/composerState.ts";
import { MAX_COMPRESSIBLE_SOURCE_BYTES } from "../src/lib/imageCompression.ts";
import { reviewCommentContextId } from "../src/components/panel/reviewCommentContext.ts";
import type { PromptEditorRecord } from "../src/components/composer/promptEditor/chips.ts";
import { ReviewCommentInbox } from "../src/components/composer/reviewComments.ts";
import { explainPullRequestHandoff } from "../src/components/pullRequest/pullRequestHandoff.ts";
import { attachmentContextId, attachmentReference } from "../src/domain/composer/composerLogic.ts";
import { VoiceOwnerIndicator } from "../src/components/composer/VoiceOwnerIndicator.ts";
import {
  PendingQuestionDrafts,
  withQuestionDraft,
} from "../src/components/composer/questionDrafts.ts";
import {
  MountPromptEditor,
  type PromptEditorEvent,
} from "../src/components/composer/promptEditor/PromptEditor.ts";
import { TrackHighlightedDescription } from "../src/components/composer/ComposerControls.ts";
import { ReturnStashFocus } from "../src/components/composer/stashFocus.ts";
import { MeasurePermissionsFit } from "../src/components/composer/permissionsFit.ts";
import { PreviewComposerInbox } from "../src/components/preview/PreviewComposerInbox.ts";
import { terminalContextRecord } from "../src/components/terminal/terminalContext.ts";
import { NewThreadView, NewThreadProps } from "../src/components/NewThreadView.ts";
import { THREAD_DRAG_TYPE, THREADS_DRAG_TYPE } from "../src/components/sidebar/SidebarRows.ts";
import * as ComposerApi from "../src/services/ComposerApi.ts";
import { Toast } from "../src/ui/index.ts";
import { Toaster, ToasterRelay } from "../src/ui/Toaster.ts";
import { Confirmations } from "../src/ui/Confirmations.ts";
import { ImageLightbox } from "../src/ui/ImageLightbox.ts";
import { PendingQueuedSends } from "../src/components/composer/pendingQueuedSends.ts";
import { QUIET_NO_SPEECH_MS } from "../src/components/composer/ComposerVoice.ts";
import { TrackCitationSource } from "../src/components/composer/ComposerCitations.ts";
import * as SettingsCoreApi from "../src/services/SettingsCoreApi.ts";
import { I18n } from "../src/i18n/I18n.ts";
import {
  makePlayApp,
  type PlayAppOptions,
  PlayDevice,
  PlayServers,
  PRIMARY_ENVIRONMENT_ID,
} from "../testkit/PlayApp.ts";
import { answer, reject } from "../testkit/FakeWire.ts";
import { storedLocally } from "../testkit/FakeBrowser.ts";
import * as FakeMicrophone from "../testkit/FakeMicrophone.ts";
import {
  CLEAN_MAIN_CHECKOUT,
  CODEX_ENCODED,
  type FakeServer,
  FakeUnavailable,
  type FakeServerOptions,
  provider,
  replay,
  thread,
} from "../testkit/FakeServer.ts";

const HostMessage = UiSchema.TaggedEnum({ Forwarded: { event: ComposerEvents } });

// The composer toasts through the Toast owner App puts above it, open on the composer's thread, and tells its parent what it did:
// the host passes each event on, so a story reads them where a real parent would.
const HostedComposer = Html.component({
  name: "HostedComposer",
  props: ComposerProps,
  model: Schema.Null,
  message: HostMessage,
  events: ComposerEvents,
})
  .make({
    init: () => null,
    update: { Forwarded: ($, { event }) => $.emit(event) },
    view: (h) =>
      I18n(h, {
        props: {},
        view: () =>
          Toast.Provider(h, {
            children: [
              Toast.ScopedOwner(h, {
                props: {
                  scope:
                    h.props.threadId === undefined
                      ? null
                      : scopedThreadKey({
                          environmentId: h.props.environmentId,
                          threadId: h.props.threadId,
                        }),
                },
                view: () =>
                  Composer(h, {
                    props: h.props,
                    onEmit: (event) => HostMessage.Forwarded({ event }),
                  }),
              }),
            ],
          }),
      }),
  })
  .pipe(Component.provide([Confirmations.layer]));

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
const expectDraft = Effect.fn("expectDraft")(function* <E>(
  play: {
    readonly expect: (locator: Locator.Locator) => {
      readonly toExist: () => Effect.Effect<void, E>;
    };
  },
  text: string,
) {
  yield* play.expect(HtmlLocator.label("Message")).toExist();
  const api = yield* ComposerApi.ComposerApi;
  const draft = yield* api.loadDraft(
    threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") }),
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
  .pipe(Component.provide([Confirmations.layer]));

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

it.effect("composer inserts @ and # mentions, and sends model options and thread context", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      threadId: ThreadId.make("thread-1"),
      environmentId: PRIMARY_ENVIRONMENT_ID,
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
    const sent = yield* sentMessages;
    assert.strictEqual(sent.length, 1);
    assert.deepStrictEqual(sent[0]?.modelSelection?.options, [
      { id: "reasoningEffort", value: "high" },
    ]);
    assert.deepStrictEqual(sent[0]?.dispatchMode, { type: "start_immediately" });
  }).pipe(Effect.provide(playComposer())),
);

/**
 * The app's real services over fake servers, with the image lightbox App provides above every
 * composer, which a story can publish a saved drawing through.
 */
const composerApp = (options: PlayAppOptions = {}) =>
  Layer.merge(makePlayApp(options), ImageLightbox.layer);

/** The chips the composer hands its prompt editor, which the editor draws. */
const editorChips = Effect.map(TestHost.TestHost, (test) => {
  const editor = test.host.mounts().find((entry) => entry.mount.name === "t3/ComposerPromptEditor");
  const args = editor?.mount.args as
    | { readonly records: ReadonlyArray<PromptEditorRecord> }
    | undefined;
  return args?.records ?? [];
});

/** The text the composer hands its prompt editor: the draft, or an open question's answer. */
const editorValue = Effect.map(TestHost.TestHost, (test) => {
  const editor = test.host.mounts().find((entry) => entry.mount.name === "t3/ComposerPromptEditor");
  return (editor?.mount.args as { readonly value: string } | undefined)?.value ?? "";
});

/** A machine this browser saved a connection to. */
const LAPTOP = EnvironmentId.make("laptop");

/** The real composer services over a fake server that serves `proj-1` with `thread-1`. */
const playComposer = (
  server: FakeServerOptions & { readonly setup?: (server: FakeServer) => void } = {},
) => composerApp({ url: "/threads/thread-1", primary: server });

/** The messages the composer dispatched to its server, in order. */
const sentMessages = Effect.map(PlayServers, (servers) => servers.primary.messages());

const threadComposerProps = {
  threadId: ThreadId.make("thread-1"),
  environmentId: PRIMARY_ENVIRONMENT_ID,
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
    }).pipe(Effect.provide(playComposer())),
);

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

const composerSurface = Locator.attr("data-chat-composer-surface", "true");
const composerPrompt = Locator.attr("data-composer-prompt", "true");
const restingPicker = Locator.inside(
  Locator.attr("data-chat-composer-resting-controls", "true"),
  Locator.attr("data-chat-provider-model-picker", "true"),
);

it.effect("on a phone the resting composer is one row that opens on a press", () =>
  Effect.gen(function* () {
    yield* TestMediaQueries.set("(width < 40rem)", true);
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.expect(Locator.text("Ask anything...")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Submit message" })).toBeAbsent();
    // apps/web keeps the model picker in the resting card, and opening it leaves the card resting.
    yield* play.click(restingPicker);
    yield* play.expect(restingPicker).toHaveAttribute("aria-expanded", "true");
    yield* play
      .expect(composerSurface)
      .toHaveAttribute("data-chat-composer-mobile-collapsed", "true");
    yield* play.click(HtmlLocator.role("button", { name: "Expand composer" }));
    yield* play.expect(HtmlLocator.role("button", { name: "Expand composer" })).toBeAbsent();
    yield* play.expect(HtmlLocator.role("button", { name: "Submit message" })).toExist();
    // A focusout handler on the prompt kept the surface from seeing focus leave, so it never rested.
    yield* play.fire(composerPrompt, "focusout");
    yield* play
      .expect(composerSurface)
      .toHaveAttribute("data-chat-composer-mobile-collapsed", "true");
  }).pipe(Effect.provide(Layer.merge(playComposer(), TestMediaQueries.layer))),
);

it.effect("a phone's resting composer shows an offered prompt suggestion [#49796]", () =>
  Effect.gen(function* () {
    yield* TestMediaQueries.set("(width < 40rem)", true);
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play
      .expect(HtmlLocator.role("button", { name: "Expand composer" }))
      .toHaveText("Run the tests");
  }).pipe(
    Effect.provide(
      Layer.merge(playComposer({ suggestion: "Run the tests" }), TestMediaQueries.layer),
    ),
  ),
);

it.effect(
  "Ctrl+Enter sends the first queued message, and sends the draft with none queued [#49707]",
  () =>
    Effect.gen(function* () {
      const ctrlEnter = { ctrl: true, code: "Enter" } as const;
      const queued = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        hasQueuedMessages: true,
      });
      yield* queued.mounted(MountPromptEditor, edited("Ship"));
      yield* queued.keydown(HtmlLocator.label("Message"), "Enter", ctrlEnter);
      yield* queued.mounted(MountPromptEditor, submitRequested(1, "Ship"));
      assert.strictEqual((yield* sentMessages).length, 0);

      const empty = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* empty.mounted(MountPromptEditor, edited("Ship"));
      yield* empty.keydown(HtmlLocator.label("Message"), "Enter", ctrlEnter);
      yield* empty.mounted(MountPromptEditor, submitRequested(1, "Ship"));
      assert.strictEqual((yield* sentMessages).length, 1);
    }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "Ctrl/Cmd+Enter sends instead of picking a composer menu item, as apps/web [#51427]",
  () =>
    Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      yield* core.updateClientSettings({ sendShortcut: "mod-enter" });
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited("/usage"));
      yield* play.expect(HtmlLocator.role("option", { name: /\/usage-limits/ })).toExist();
      yield* play.keydown(HtmlLocator.label("Message"), "Enter", { meta: true, code: "Enter" });
      yield* play.mounted(MountPromptEditor, submitRequested(1, "/usage"));
      assert.deepStrictEqual(
        (yield* sentMessages).map((message) => message.text),
        ["/usage"],
      );
    }).pipe(Effect.provide(usageLimitsComposer(true))),
);

it.effect("a sent message keeps the indentation of its first line [#49803]", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("\n    if (ready) {\n      ship();\n    }\n"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    assert.deepStrictEqual(
      (yield* sentMessages).map((message) => message.text),
      ["    if (ready) {\n      ship();\n    }"],
    );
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
        dispatch: (command) =>
          Effect.fail(
            new OrchestrationV2DispatchCommandError({
              commandId: command.commandId,
              commandType: command.type,
              message: "offline",
            }),
          ),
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
  }).pipe(Effect.provide(Layer.merge(playComposer(), TestMediaQueries.layer))),
);

/** This device sends its audio to the thread's environment, as Settings → Voice chooses. */
const chooseEnvironmentVoice = Effect.flatMap(SettingsCoreApi.SettingsCoreApi, (core) =>
  core.updateDevicePreferences({
    voiceDestination: "environment",
    voiceEnvironmentId: PRIMARY_ENVIRONMENT_ID,
  }),
);

/** A second of quiet, heard by every recording open now. */
const speak = Effect.map(FakeMicrophone.FakeMicrophone, (microphone) =>
  microphone.say(new Float32Array(16_000)),
);

/** The composer over a server whose Codex models hear audio, so a recording can attach raw. */
const playComposerHearingAudio = composerApp({
  url: "/threads/thread-1",
  primary: {
    serverConfig: {
      providers: [
        replay,
        provider({
          ...CODEX_ENCODED,
          models: CODEX_ENCODED.models.map((model) => ({ ...model, supportsAudioInput: true })),
        }),
      ],
    },
  },
});

const dictationLevel = Locator.attr("data-chat-composer-dictation-level", "true");
const dictationPill = Locator.attr("data-chat-composer-dictation-pill", "true");

it.effect("the mic sits apart from Send, which keeps its own fill, as apps/web [#53995]", () =>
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
  }).pipe(Effect.provide(playComposer())),
);

it.effect("reaching the idle mic loads the environment's speech model, as apps/web [#53103]", () =>
  Effect.gen(function* () {
    yield* chooseEnvironmentVoice;
    const server = (yield* PlayServers).primary;
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    const mic = HtmlLocator.role("button", { name: "Start voice input" });
    yield* play.fire(mic, "pointerenter");
    yield* play.fire(mic, "focus");
    // Hover and focus both reach for the model; one load runs per interval.
    assert.strictEqual(server.voice.prepares.length, 1);
    yield* play.click(mic);
    // Past the interval, the recording's Stop still loads nothing.
    yield* TestClock.adjust("3 minutes");
    const stop = HtmlLocator.role("button", { name: "Stop voice input" });
    yield* play.fire(stop, "pointerenter");
    assert.strictEqual(server.voice.prepares.length, 1);
    yield* play.click(stop);
    yield* play.expect(mic).toExist();
  }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "the mic becomes Stop, the level floats above an empty draft that stays editable; Skip inserts without cleanup, as apps/web [#56328]",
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
      yield* speak;
      yield* play.click(HtmlLocator.role("button", { name: "Stop voice input" }));
      yield* play.expect(Locator.text("Cleaning up…")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Skip" }));
      yield* expectDraft(play, "hello world");
      yield* play.expect(dictationPill).toBeAbsent();
    }).pipe(
      // Cleanup never answers, so only Skip can finish the dictation.
      Effect.provide(playComposer({ voice: { cleanUp: () => Effect.never } })),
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
      yield* play.expect(dictationPill).toExist();
      yield* play.expect(dictationLevel).toBeAbsent();
      yield* speak;
      yield* play.click(HtmlLocator.role("button", { name: "Stop voice input" }));
      yield* expectDraft(play, "Ship hello world");
      yield* play.expect(dictationPill).toBeAbsent();
    }).pipe(Effect.provide(playComposer())),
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
  .pipe(Component.provide([Confirmations.layer, Toaster.layer]));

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
      yield* speak;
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
    }).pipe(Effect.provide(playComposer())),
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
  .pipe(Component.provide([Confirmations.layer, Toaster.layer]));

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
      yield* speak;
      yield* play.click(
        Locator.inside(indicator, HtmlLocator.role("button", { name: "Stop voice input" })),
      );
      yield* play.expect(indicator).toBeAbsent();
      const stored = yield* api.loadDraft("draft:draft-1");
      assert.strictEqual(Option.getOrNull(stored)?.text, "hello world");
    }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "a raw recording stopped from the indicator after its draft's page left attaches to that draft, as apps/web",
  () =>
    Effect.gen(function* () {
      yield* chooseEnvironmentVoice;
      yield* Effect.flatMap(SettingsCoreApi.SettingsCoreApi, (core) =>
        core.updateDevicePreferences({ voiceRawAudio: true }),
      );
      const server = (yield* PlayServers).primary;
      const api = yield* ComposerApi.ComposerApi;
      const indicator = Locator.attr("data-voice-owner-indicator", "");
      const play = yield* HtmlPlay.make(DraftComposerPage, { shown: true });
      const startedAt = yield* Clock.currentTimeMillis;
      yield* play.click(HtmlLocator.role("button", { name: "Record audio" }));
      yield* play.expect(HtmlLocator.role("button", { name: "Stop voice input" })).toExist();

      play.root.setProps({ shown: false });
      yield* speak;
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
      assert.strictEqual(stored?.attachments[0]?.name, `recording-${startedAt}.wav`);
      assert.strictEqual(server.voice.transcriptions.length, 0);
    }).pipe(Effect.provide(playComposerHearingAudio)),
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
      yield* speak;
      yield* play.click(HtmlLocator.role("button", { name: "Stop voice input" }));
      yield* play.expect(HtmlLocator.role("button", { name: "Transcribing…" })).toExist();

      play.root.setProps({ shown: false });
      yield* play.expect(Locator.attr("data-voice-owner-indicator", "")).toExist();
      yield* Deferred.succeed(heard, "hello world");
      yield* play.expect(Locator.attr("data-voice-owner-indicator", "")).toBeAbsent();
      const stored = yield* api.loadDraft("draft:draft-1");
      assert.strictEqual(Option.getOrNull(stored)?.text, "hello world");
    }).pipe(Effect.provide(playComposer({ voice: { transcribe: () => Deferred.await(heard) } })));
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
      yield* speak;
      yield* play.click(
        Locator.inside(indicator, HtmlLocator.role("button", { name: "Stop voice input" })),
      );
      yield* play.expect(Locator.text("Transcript cleanup failed")).toExist();
      yield* play.expect(indicator).toBeAbsent();
      const stored = yield* api.loadDraft("draft:draft-1");
      assert.strictEqual(Option.getOrNull(stored)?.text, "hello world");
    }).pipe(
      Effect.provide(
        playComposer({ voice: { cleanUp: () => Effect.fail(new FakeUnavailable()) } }),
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
  .pipe(Component.provide([Confirmations.layer, Toaster.layer]));

it.effect(
  "a question's dictation finished after its thread was left cleans up against the answer and lands in it, as apps/web",
  () =>
    Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      const api = yield* ComposerApi.ComposerApi;
      const registry = yield* AtomRegistry.AtomRegistry;
      const server = (yield* PlayServers).primary;
      const key = threadKey({
        environmentId: PRIMARY_ENVIRONMENT_ID,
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
      yield* speak;
      yield* play.click(
        Locator.inside(indicator, HtmlLocator.role("button", { name: "Stop voice input" })),
      );
      yield* play.expect(indicator).toBeAbsent();
      assert.deepStrictEqual(
        server.voice.cleanups.map((request) => request.draft.text),
        ["Use Postgres"],
      );
      assert.strictEqual(
        registry.get(drafts)[answerQuestion.requestId]?.draft?.answers["db"]?.customAnswer,
        "Use Postgres or SQLite",
      );
      assert.strictEqual(
        Option.getOrNull(yield* api.loadDraft(key))?.text,
        "the thread's own prompt",
      );
    }).pipe(
      Effect.provide(playComposer({ voice: { transcribe: () => Effect.succeed("or SQLite") } })),
    ),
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
        draftKey: `new:${PRIMARY_ENVIRONMENT_ID}\u0000proj-1`,
      });
      yield* play.click(HtmlLocator.role("button", { name: "Start voice input" }));
      yield* play.expect(HtmlLocator.role("button", { name: "Stop voice input" })).toExist();

      play.root.setProps({ shown: false, draftKey: `new:${PRIMARY_ENVIRONMENT_ID}\u0000proj-1` });
      yield* play.click(
        Locator.inside(indicator, HtmlLocator.role("button", { name: "Untitled thread" })),
      );
      const location = router.location();
      assert.strictEqual(location.route._tag, "NewThread");
      assert.include(location.url, "project=proj-1");
      yield* speak;
      yield* play.click(
        Locator.inside(indicator, HtmlLocator.role("button", { name: "Stop voice input" })),
      );
      yield* play.expect(indicator).toBeAbsent();
    }).pipe(Effect.provide(playComposer())),
);

it.effect("a failed transcription offers Retry, which transcribes the kept recording", () => {
  let attempts = 0;
  return Effect.gen(function* () {
    yield* chooseEnvironmentVoice;
    const server = (yield* PlayServers).primary;
    const microphone = yield* FakeMicrophone.FakeMicrophone;
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.click(HtmlLocator.role("button", { name: "Start voice input" }));
    yield* speak;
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
    assert.strictEqual(server.voice.transcriptions.length, 2);
    assert.strictEqual(microphone.opened(), 1);
    yield* play.expect(Locator.text("Transcription failed")).toBeAbsent();
  }).pipe(
    Effect.provide(
      playComposer({
        voice: {
          transcribe: () =>
            attempts++ === 0 ? Effect.fail(new FakeUnavailable()) : Effect.succeed("hello world"),
        },
      }),
    ),
  );
});

it.effect("a microphone that failed to open offers Record again, which records anew", () =>
  Effect.gen(function* () {
    yield* chooseEnvironmentVoice;
    const microphone = yield* FakeMicrophone.FakeMicrophone;
    microphone.failNextOpen("NotAllowedError");
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.click(HtmlLocator.role("button", { name: "Start voice input" }));
    yield* play.expect(Locator.text("Mic blocked")).toExist();
    assert.strictEqual(microphone.opened(), 0);
    yield* play.click(HtmlLocator.role("button", { name: "Record again" }));
    yield* play.expect(HtmlLocator.role("button", { name: "Stop voice input" })).toExist();
    assert.strictEqual(microphone.opened(), 1);
    yield* play.expect(Locator.text("Mic blocked")).toBeAbsent();
    // A thread's recording outlives its composer, so stop it before this one unmounts.
    yield* play.click(HtmlLocator.role("button", { name: "Stop voice input" }));
  }).pipe(Effect.provide(playComposer())),
);

it.effect("a missing microphone says so and offers Voice settings, as apps/web [#53894]", () =>
  Effect.gen(function* () {
    yield* chooseEnvironmentVoice;
    (yield* FakeMicrophone.FakeMicrophone).failNextOpen("NotFoundError");
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.click(HtmlLocator.role("button", { name: "Start voice input" }));
    yield* play.expect(Locator.text("No mic found")).toExist();
    yield* play.expect(HtmlLocator.role("status", { name: "No microphone found." })).toExist();
    yield* play
      .expect(HtmlLocator.role("link", { name: "Open voice settings" }))
      .toHaveAttribute("href", "/settings/voice");
    yield* play.expect(HtmlLocator.role("button", { name: "Record again" })).toBeAbsent();
  }).pipe(Effect.provide(playComposer())),
);

it.effect("a cloud choice records at once and transcribes with that provider", () =>
  Effect.gen(function* () {
    const core = yield* SettingsCoreApi.SettingsCoreApi;
    const server = (yield* PlayServers).primary;
    yield* core.updateDevicePreferences({
      voiceDestination: "cloud",
      voiceEnvironmentId: PRIMARY_ENVIRONMENT_ID,
      voiceCloudProvider: "openai",
    });
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);

    yield* play.click(HtmlLocator.role("button", { name: "Start voice input" }));
    yield* speak;
    yield* play.click(HtmlLocator.role("button", { name: "Stop voice input" }));
    yield* expectDraft(play, "hello world");
    // No status probe, so no "Set up voice input" model download.
    yield* play.expect(Locator.text("Set up voice input")).toBeAbsent();
    assert.strictEqual(server.voice.statusReads.length, 0);
    assert.strictEqual(server.voice.cloudKeyReads.length, 1);
    assert.deepStrictEqual(server.voice.transcriptions, [{ cloudProvider: "openai" }]);

    // Choosing another destination mid-recording drops audio still meant for OpenAI.
    yield* play.click(HtmlLocator.role("button", { name: "Start voice input" }));
    yield* speak;
    yield* chooseEnvironmentVoice;
    yield* play.click(HtmlLocator.role("button", { name: "Stop voice input" }));
    assert.deepStrictEqual(server.voice.transcriptions, [{ cloudProvider: "openai" }]);
  }).pipe(Effect.provide(playComposer({ voice: { cloudKeys: { openai: true, xai: false } } }))),
);

it.effect("a cloud provider without its key shows the provider's message, not a model setup", () =>
  Effect.gen(function* () {
    const core = yield* SettingsCoreApi.SettingsCoreApi;
    yield* core.updateDevicePreferences({
      voiceDestination: "cloud",
      voiceEnvironmentId: PRIMARY_ENVIRONMENT_ID,
      voiceCloudProvider: "openai",
    });
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);

    yield* play.click(HtmlLocator.role("button", { name: "Start voice input" }));
    yield* play
      .expect(HtmlLocator.role("status", { name: "Add your OpenAI API key in Settings → Voice." }))
      .toHaveText("Voice input failed");
    yield* play.expect(HtmlLocator.role("button", { name: "Record again" })).toExist();
  }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "with no destination chosen yet and none on this computer, the mic stays hidden, as apps/web [#54148]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.expect(HtmlLocator.role("button", { name: "Start voice input" })).toBeAbsent();
    }).pipe(Effect.provide(playComposer())),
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
      assert.strictEqual(preferences.value.voiceEnvironmentId, PRIMARY_ENVIRONMENT_ID);
    }
  }).pipe(
    // The page is this computer's own server, reached on loopback.
    Effect.provide(
      composerApp({ url: "/threads/thread-1", primary: { origin: "http://localhost:3773" } }),
    ),
  ),
);

it.effect("composer fits images to the provider's byte limit before uploading them", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      threadId: ThreadId.make("thread-1"),
      environmentId: PRIMARY_ENVIRONMENT_ID,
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
  }).pipe(Effect.provide(Layer.merge(playComposer(), TestFiles.layer))),
);

it.effect.each([true, false])(
  "an image over 2000px is resized before upload only while resizing is on: %s, as apps/web [#52130]",
  (resize) => {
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
      const uploads = (yield* PlayServers).primary.uploads;
      assert.strictEqual(uploads.length, 1);
      assert.strictEqual(uploads[0]?.size === original.size, !resize);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(playComposer(), TestFiles.layer)));
  },
);

it.effect("a file dropped on the composer attaches, not as a folder", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    const file = new File(["hello"], "notes.txt", { type: "text/plain" });
    yield* play.drop(Locator.attr("data-chat-composer-surface", "true"), { files: [file] });
    yield* play.expect(Locator.text("[notes.txt](t3-context:")).toExist();
    yield* play.expect(Locator.text("Type the folder path with @ instead.")).toBeAbsent();
  }).pipe(Effect.provide(playComposer())),
);

it.effect("a failed upload stays as its chip, and Send uploads it again", () => {
  let attempts = 0;
  return Effect.gen(function* () {
    const server = (yield* PlayServers).primary;
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    const file = new File(["hello"], "notes.txt", { type: "text/plain" });
    yield* play.drop(Locator.attr("data-chat-composer-surface", "true"), { files: [file] });
    // apps/web: a file shown inline has no tile; its chip reads "upload failed".
    yield* play
      .expect(HtmlLocator.role("button", { name: "Retry upload for notes.txt" }))
      .toBeAbsent();
    yield* play.expect(Locator.text("[notes.txt](t3-context:")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    assert.strictEqual(server.uploads.length, 2);
    assert.strictEqual(server.messages()[0]?.attachments.length, 1);
  }).pipe(
    // The first upload fails, as a dropped connection would; the retry goes through.
    Effect.provide(
      playComposer({ upload: () => Effect.sync(() => (attempts++ === 0 ? 503 : 200)) }),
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
  }).pipe(Effect.provide(playComposer())),
);

it.effect("Attach is hidden when the server takes no uploads", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Attach files" })).toBeAbsent();
  }).pipe(
    Effect.provide(
      composerApp({
        url: "/threads/thread-1",
        primary: { capabilities: { repositoryIdentity: true } },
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
    yield* play.mounted(MountPromptEditor, edited("Queued text, edited"));
    yield* TestClock.adjust("300 millis");
    yield* expectDraft(play, "");
  }).pipe(Effect.provide(playComposer())),
);

it.effect("new thread starts one worktree thread per chosen model and opens the first", () =>
  Effect.gen(function* () {
    const server = (yield* PlayServers).primary;
    const play = yield* HtmlPlay.make(HostedNewThreadView, {
      projects: [
        {
          id: ProjectId.make("proj-1"),
          environmentId: PRIMARY_ENVIRONMENT_ID,
          title: "codething-mvp",
          workspaceRoot: "/workspace/codething-mvp",
          defaultProvider: ProviderInstanceId.make("devReplay"),
          defaultModel: "showcase",
        },
      ],
      modelOptions,
      primaryEnvironmentId: PRIMARY_ENVIRONMENT_ID,
    });
    yield* play.expect(Locator.text("What should we build in")).toExist();

    // Shift-picking a second model in the picker starts the prompt on both, as in apps/web.
    yield* play.click(HtmlLocator.role("button", { name: /^GPT-5/ }));
    yield* play.type(HtmlLocator.label("Search models"), "show");
    yield* play.keydown(HtmlLocator.label("Search models"), "Enter", { shift: true });
    yield* play.expect(HtmlLocator.role("button", { name: "GPT-5, Showcase" })).toExist();
    yield* play.keydown(HtmlLocator.label("Search models"), "Escape");
    yield* play.click(HtmlLocator.role("button", { name: "Permissions: Full access" }));
    yield* play.click(HtmlLocator.role("menuitemradio", { name: "Supervised" }));
    yield* play.mounted(MountPromptEditor, edited("Ship the composer"));
    yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
    yield* play.mounted(MountPromptEditor, submitRequested(1, "Ship the composer"));

    assert.deepStrictEqual(
      server.launches.map((input) => [input.modelSelection.model, input.workspaceStrategy?.type]),
      [
        ["gpt-5", "worktree"],
        ["showcase", "worktree"],
      ],
    );
    assert.strictEqual(server.launches[0]?.runtimeMode, "approval-required");
    assert.strictEqual(server.launches[0]?.initialMessage?.text, "Ship the composer");
    const router = yield* Router.Router;
    assert.strictEqual(router.location().url, `/local/${server.launches[0]?.threadId}`);
  }).pipe(Effect.provide(composerApp({ url: "/new", primary: { vcs: CLEAN_MAIN_CHECKOUT } }))),
);

it.effect(
  "the new-thread project picker highlights with the arrow keys and picks on Enter, as apps/web",
  () =>
    Effect.gen(function* () {
      const project = (id: string, title: string) => ({
        id: ProjectId.make(id),
        environmentId: PRIMARY_ENVIRONMENT_ID,
        title,
        workspaceRoot: `/workspace/${title}`,
        defaultProvider: ProviderInstanceId.make("devReplay"),
        defaultModel: "showcase",
      });
      const play = yield* HtmlPlay.make(HostedNewThreadView, {
        projects: [project("proj-1", "codething-mvp"), project("proj-2", "docs-site")],
        modelOptions,
        primaryEnvironmentId: PRIMARY_ENVIRONMENT_ID,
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
    }).pipe(Effect.provide(composerApp({ url: "/new" }))),
);

it.effect("a file dropped anywhere on a new thread's canvas attaches to its composer", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedNewThreadView, {
      projects: [
        {
          id: ProjectId.make("proj-1"),
          environmentId: PRIMARY_ENVIRONMENT_ID,
          title: "codething-mvp",
          workspaceRoot: "/workspace/codething-mvp",
          defaultProvider: ProviderInstanceId.make("devReplay"),
          defaultModel: "showcase",
        },
      ],
      modelOptions,
      primaryEnvironmentId: PRIMARY_ENVIRONMENT_ID,
    });
    const headline = HtmlLocator.role("heading", { name: /What should we build in/ });
    yield* play.expect(headline).toExist();
    yield* play.drop(headline, {
      files: [new File(["hello"], "notes.txt", { type: "text/plain" })],
    });
    // The prompt holds the draft's text until its editor loads, which a Play never mounts.
    yield* play.expect(Locator.text("[notes.txt](t3-context:")).toExist();
  }).pipe(Effect.provide(composerApp({ url: "/new" }))),
);

it.effect(
  "the composer says its server is reconnecting after a grace, and Retry now holds the attempt",
  () =>
    Effect.gen(function* () {
      const { host } = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      const banner = Locator.text("Local is reconnecting");
      const retry = HtmlLocator.role("button", { name: "Retry now" });

      // The server refuses new sockets after dropping this one.
      host.endpointBehavior().failSocketOpen = true;
      host.dropSockets();
      // A brief reconnect stays quiet for apps/web's 2 s grace.
      yield* play.expect(banner).toBeAbsent();
      yield* TestClock.adjust("1 second");
      yield* play.expect(banner).toBeAbsent();
      yield* TestClock.adjust("1 second");
      yield* play.expect(banner).toExist();

      // Retry now tries at once; the attempt in flight keeps the button in place, disabled.
      host.endpointBehavior().failSocketOpen = false;
      host.endpointBehavior().socketOpenSilent = true;
      const sockets = host.sockets.length;
      yield* play.click(retry);
      assert.strictEqual(host.sockets.length, sockets + 1);
      yield* play.expect(retry).toBeDisabled();

      host.endpointBehavior().socketOpenSilent = false;
      host.sockets.at(-1)?.open();
      yield* play.expect(banner).toBeAbsent();
    }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "with this device offline, a saved machine's composer says it is offline and Reconnect tries anyway",
  () =>
    Effect.gen(function* () {
      const laptop = (yield* PlayServers).byId.get(LAPTOP);
      const device = yield* PlayDevice;
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        environmentId: LAPTOP,
      });
      yield* play.expect(HtmlLocator.label("Message")).toExist();

      yield* device.setNetworkStatus("offline");
      laptop?.host.dropSockets();
      yield* play.expect(HtmlLocator.role("alert")).toHaveText(/Laptop is offline/);
      yield* play.expect(Locator.text("This device is offline")).toExist();
      // The platform's offline report can be wrong, so an explicit reconnect still tries.
      yield* play.click(HtmlLocator.role("button", { name: "Reconnect" }));
      yield* play.expect(HtmlLocator.role("alert")).toBeAbsent();
    }).pipe(
      Effect.provide(
        composerApp({
          url: "/threads/thread-1",
          saved: [{ environmentId: LAPTOP, label: "Laptop" }],
        }),
      ),
    ),
);

it.effect(
  "closes the highlighted slash command's description tooltip when a modal opens over the menu [#46593]",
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
    }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "the slash command's description tooltip closes when the pointer leaves its row [#47615]",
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
    }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "the suggestion menu keeps a row the pointer lands on where it is, and scrolls to keyed rows [#49079]",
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
    }).pipe(Effect.provide(playComposer())),
);

it.effect("modified arrows reach the editor while composer suggestions are open [#49197]", () =>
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
  }).pipe(Effect.provide(playComposer())),
);

it.effect("says so when a pasted image has not arrived yet [#47834]", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, { _tag: "PastedUnreadyImage" });
    yield* play
      .expect(Locator.text("The pasted image has not finished copying. Paste again in a moment."))
      .toExist();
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

const commentMic = Locator.inside(
  Locator.attr("data-citation-comment-editor", "true"),
  HtmlLocator.role("button", { name: "Start voice input" }),
);

const answerQuote: AssistantCitation = {
  version: 1,
  environmentId: PRIMARY_ENVIRONMENT_ID,
  threadId: ThreadId.make("thread-1"),
  messageId: MessageId.make("msg-answer"),
  text: "clamp",
  start: 6,
  end: 11,
  prefix: "Added ",
  suffix: ".",
};

/** Opens a comment on a quote of the thread's answer and checks whether it offers the mic. */
const expectCommentMic = Effect.fn("expectCommentMic")(function* (destinationChosen: boolean) {
  if (destinationChosen) yield* chooseEnvironmentVoice;
  const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
  const inbox = yield* PreviewComposerInbox;
  yield* inbox.deliverCitation(ThreadId.make("thread-1"), answerQuote);
  yield* play.mounted(MountPromptEditor, { _tag: "AnchoredCitation", start: 0 });
  yield* play.expect(HtmlLocator.label("Comment on selected text")).toExist();
  const mic = play.expect(commentMic);
  yield* destinationChosen ? mic.toExist() : mic.toBeAbsent();
}, Effect.provide(playComposer()));

it.effect("a citation comment hides its mic until a voice destination is chosen, as apps/web", () =>
  Effect.gen(function* () {
    // Opening Voice settings from the comment would drop it, so apps/web offers no setup there.
    yield* expectCommentMic(false);
    yield* expectCommentMic(true);
  }),
);

it.effect(
  "dictating into an empty citation comment draws its level bars in the field, as apps/web [#53102]",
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
      // A text field's mic becomes an xs Stop while it records, as apps/web.
      yield* play
        .expect(
          Locator.and(
            HtmlLocator.role("button", { name: "Stop voice input" }),
            Locator.className("size-7"),
          ),
        )
        .toExist();
      yield* play.expect(Locator.attr("data-slot", "voice-input-pill")).toBeAbsent();
      // The prompt keeps its text: the comment, not the prompt, is dictated.
      yield* play.expect(dictationLevel).toBeAbsent();
      yield* play.keydown(HtmlLocator.label("Comment on selected text"), "Escape");
      yield* play.expect(level).toBeAbsent();
    }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "a citation comment's failed dictation shows a compact pill whose label explains in a tooltip and Retry transcribes again",
  () => {
    let attempts = 0;
    return Effect.gen(function* () {
      yield* chooseEnvironmentVoice;
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      const inbox = yield* PreviewComposerInbox;
      yield* inbox.deliverCitation(ThreadId.make("thread-1"), answerQuote);
      yield* play.mounted(MountPromptEditor, { _tag: "AnchoredCitation", start: 0 });
      yield* play.click(commentMic);
      yield* speak;
      yield* play.click(HtmlLocator.role("button", { name: "Stop voice input" }));

      const pill = Locator.attr("data-slot", "voice-input-pill");
      yield* play.expect(pill).toHaveAttribute("data-size", "compact");
      const message = "Voice transcription failed. Check the destination in Settings → Voice.";
      const status = HtmlLocator.role("status", { name: message });
      yield* play.expect(status).toHaveText("Transcription failed");
      // A plain focusable element, as apps/web's span, not a button: Chromium rings it after
      // script and pointer focus too. The full error is apps/web's styled tooltip, not `title`.
      yield* play
        .expect(
          Locator.and(
            status,
            Locator.tag("a"),
            Locator.attr("tabindex", "0"),
            Locator.not(Locator.attr("href")),
            Locator.not(Locator.attr("title")),
            Locator.className("focus-visible:ring-2"),
          ),
        )
        .toExist();
      yield* play.focus(status);
      yield* play.expect(Locator.attr("data-slot", "tooltip-popup")).toHaveText(message);

      yield* play.click(
        Locator.and(
          HtmlLocator.role("button", { name: "Retry transcription" }),
          Locator.className("rounded-full"),
        ),
      );
      yield* play.expect(pill).toBeAbsent();
      assert.strictEqual(server.voice.transcriptions.length, 2);
    }).pipe(
      Effect.provide(
        playComposer({
          voice: {
            transcribe: () =>
              attempts++ === 0 ? Effect.fail(new FakeUnavailable()) : Effect.succeed("why here"),
          },
        }),
      ),
    );
  },
);

it.effect(
  "voice setup keeps a saved microphone picked by name before the browser names its inputs",
  () =>
    Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      yield* chooseEnvironmentVoice;
      yield* core.updateClientSettings({
        voiceMicrophones: [
          { kind: "device", deviceId: "usb-mic-1", label: "USB Mic" },
          { kind: "default" },
        ],
      });
      // Before the mic is granted, the browser lists no inputs by id.
      yield* (yield* FakeMicrophone.FakeMicrophone).setDevices([]);
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      // No model yet: the first press opens setup, which downloads one.
      yield* play.click(HtmlLocator.role("button", { name: "Start voice input" }));
      yield* play.click(HtmlLocator.role("button", { name: "Download model" }));
      yield* play.expect(HtmlLocator.label("Microphone")).toHaveValue("device:usb-mic-1");
      yield* play.expect(HtmlLocator.role("option", { name: "USB Mic" })).toExist();
      yield* play
        .expect(Locator.text("That microphone is unplugged. Pick another one."))
        .toBeAbsent();
    }).pipe(Effect.provide(playComposer({ voice: { model: "missing" } }))),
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
  }).pipe(Effect.provide(playComposer())),
);

it.effect("the mic follows the chosen environment's connection, as apps/web", () =>
  Effect.gen(function* () {
    yield* chooseEnvironmentVoice;
    const { host } = (yield* PlayServers).primary;
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    const mic = HtmlLocator.role("button", { name: "Start voice input" });
    yield* play.expect(mic).toExist();

    // The environment drops while the choice stays: nothing would hear the audio.
    host.endpointBehavior().failSocketOpen = true;
    host.dropSockets();
    yield* play.expect(mic).toBeAbsent();
    host.endpointBehavior().failSocketOpen = false;
    yield* TestClock.adjust("1 minute");
    yield* play.expect(mic).toExist();
  }).pipe(Effect.provide(playComposer())),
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
  }).pipe(Effect.provide(playComposer())),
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
  }).pipe(Effect.provide(playComposer())),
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

it.effect("holding Command while a turn runs flips Send to the alternate action", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, { ...threadComposerProps, isRunning: true });
    yield* play.mounted(MountPromptEditor, edited("Also check the tests"));
    yield* play.expect(HtmlLocator.role("button", { name: "Steer message" })).toExist();

    const mac = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? "");
    yield* play.press(mac ? "Meta" : "Control", mac ? { meta: true } : { ctrl: true });
    yield* play.expect(HtmlLocator.role("button", { name: "Queue message" })).toExist();
  }).pipe(Effect.provide(playComposer())),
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
  }).pipe(Effect.provide(playComposer({ suggestion: "Run the tests" }))),
);

it.effect(
  "an RTL prompt suggestion follows its own direction, its Tab key stays LTR [#50598]",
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
        Layer.merge(playComposer({ suggestion: "הרץ את הבדיקות" }), TestMediaQueries.layer),
      ),
    ),
);

it.effect("Right Arrow puts an offered suggestion in the prompt, unless modified [#49818]", () =>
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
  }).pipe(Effect.provide(playComposer({ suggestion: "Run the tests" }))),
);

it.effect("Escape in an empty prompt sets the offered suggestion aside", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.expect(Locator.text("Run the tests")).toExist();
    yield* play.keydown(HtmlLocator.label("Message"), "Escape");
    yield* play.expect(Locator.text("Run the tests")).toBeAbsent();
  }).pipe(Effect.provide(playComposer({ suggestion: "Run the tests" }))),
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

const linkedWork = linkedThreadShell("thread-9", "Linked work");

/** The composer whose server is peer-linked to the saved laptop, which holds `threads`. */
const playComposerLinkedTo = (threads: ReadonlyArray<OrchestrationV2ThreadShell>) =>
  composerApp({
    url: "/threads/thread-1",
    primary: { peerLinks: [{ environmentId: LAPTOP, label: "Laptop" }] },
    saved: [{ environmentId: LAPTOP, label: "Laptop", threads }],
  });

it.effect("a thread from a linked machine dropped on the composer becomes a mention", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.drop(Locator.attr("data-chat-composer-surface", "true"), {
      data: { [THREAD_DRAG_TYPE]: threadKey({ environmentId: LAPTOP, threadId: linkedWork.id }) },
    });
    yield* expectDraft(
      play,
      `${formatComposerContextReference(
        threadContextRecord({ environmentId: LAPTOP, threadId: linkedWork.id }, "Linked work"),
      )} `,
    );
    yield* play.expect(Locator.text("Loading thread context…")).toBeAbsent();
  }).pipe(Effect.provide(playComposerLinkedTo([linkedWork]))),
);

it.effect("a thread group heading dropped on the composer adds every member, as apps/web", () => {
  const threads = [
    linkedThreadShell("thread-8", "Launch notes"),
    linkedThreadShell("thread-9", "Launch docs"),
  ];
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.drop(Locator.attr("data-chat-composer-surface", "true"), {
      data: {
        [THREADS_DRAG_TYPE]: threads
          .map((thread) => threadKey({ environmentId: LAPTOP, threadId: thread.id }))
          .join("\n"),
      },
    });
    yield* expectDraft(
      play,
      `${threads
        .map((thread) =>
          formatComposerContextReference(
            threadContextRecord({ environmentId: LAPTOP, threadId: thread.id }, thread.title),
          ),
        )
        .join(" ")} `,
    );
  }).pipe(Effect.provide(playComposerLinkedTo(threads)));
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
    }).pipe(Effect.provide(playComposer())),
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
  }).pipe(Effect.provide(playComposer())),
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
  }).pipe(Effect.provide(playComposer())),
);

it.effect("a slash query the provider's finished workspace scan has no match for says so", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("/@src"));
    yield* play.expect(Locator.text("No matching command.")).toExist();
    yield* play.expect(Locator.text("Searching workspace skills...")).toBeAbsent();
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
  }).pipe(Effect.provide(playComposer())),
);

it.effect("a thread whose provider the server no longer offers points to provider settings", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      provider: ProviderInstanceId.make("retired"),
    });
    yield* play.expect(HtmlLocator.role("button", { name: "Open provider settings" })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: /^GPT-5/ })).toBeAbsent();
  }).pipe(Effect.provide(playComposer())),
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

it.effect("Left in an empty model search moves focus to the provider rail", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.click(HtmlLocator.role("button", { name: /^GPT-5/ }));
    yield* play.keydown(HtmlLocator.label("Search models"), "ArrowLeft");
    yield* play.expect(HtmlLocator.role("button", { name: "Codex" })).toBeFocused();
  }).pipe(Effect.provide(playComposer())),
);

/** The composer over a server whose Codex provider reports `changes`. */
const playComposerWithCodex = (changes: Partial<typeof ServerProvider.Encoded>) =>
  composerApp({
    url: "/threads/thread-1",
    primary: {
      serverConfig: {
        providers: [replay, provider({ ...CODEX_ENCODED, ...changes })],
      },
    },
  });

it.effect("a provider with several backends lists each as a section that opens its models", () => {
  const fx = ProviderInstanceId.make("fx");
  const fxProvider = provider({
    instanceId: "fx",
    displayName: "fx",
    supportedRuntimeModes: [],
    subProviders: [{ name: "Bedrock" }, { name: "Vertex", unavailableReason: "Signed out." }],
    models: [
      { slug: "auto", name: "Auto", isCustom: false, capabilities: null },
      { slug: "opus", name: "Opus", subProvider: "Bedrock", isCustom: false, capabilities: null },
    ],
  });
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
  }).pipe(
    Effect.provide(
      composerApp({
        url: "/threads/thread-1",
        primary: { serverConfig: { providers: [fxProvider] } },
      }),
    ),
  );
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
      playComposerWithCodex({
        status: "error",
        auth: { status: "unauthenticated" },
        setup: { canAuthenticate: true, canInstall: false },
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
  }).pipe(Effect.provide(playComposerWithCodex({ enabled: false }))),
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
        playComposerWithCodex({
          updateRequiredModels: [{ slug: "gpt-6", name: "GPT-6", minVersion: "0.130.0" }],
        }),
      ),
    ),
);

// apps/web's /usage-limits: the selected provider's limits open in the banner dock.
const codexWithLimits = (usageLimits: boolean, resetCredits = 0) =>
  provider({
    instanceId: "codex",
    displayName: "Codex",
    auth: { status: "authenticated", label: "Pro" },
    slashCommands: [{ name: "usage-limits", description: "Show this provider's usage limits" }],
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
  });

const usageLimitsComposer = (
  usageLimits: boolean,
  resetCredits = 0,
  setup?: (server: FakeServer) => void,
) =>
  composerApp({
    url: "/threads/thread-1",
    primary: {
      serverConfig: { providers: [replay, codexWithLimits(usageLimits, resetCredits)] },
      ...(setup === undefined ? {} : { setup }),
    },
  });

// apps/web's ResetCredits: "Use reset" asks first, then says how the redemption went.
it.effect("a banked reset credit is spent from the usage limits after confirming", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("/usage-limits"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    yield* play.expect(Locator.text("1 reset credit banked")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Use reset" }));
    yield* play.expect(Locator.text("Use a reset credit?")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Use credit" }));
    yield* play.expect(Locator.text("Reset applied. Your windows have cleared.")).toExist();
  }).pipe(
    Effect.provide(
      usageLimitsComposer(true, 1, (server) => {
        answer(server.host, WS_METHODS.providerConsumeResetCredit, () => ({ outcome: "reset" }));
      }),
    ),
  ),
);

it.effect("sending /usage-limits opens the provider's usage limits, which Dismiss closes", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("/usage-limits"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    yield* play.expect(Locator.text("Usage limits")).toExist();
    yield* play.expect(Locator.text("Codex · Pro")).toExist();
    yield* play.expect(Locator.text("62% left")).toExist();
    yield* expectDraft(play, "");
    assert.strictEqual((yield* sentMessages).length, 0);

    yield* play.click(HtmlLocator.role("button", { name: "Dismiss usage limits" }));
    yield* play.expect(Locator.text("Usage limits")).toBeAbsent();
  }).pipe(Effect.provide(usageLimitsComposer(true))),
);

// apps/web's "Show usage consumed": the bars fill with what is used.
it.effect("usage limits read as used when Show usage consumed is on", () =>
  Effect.gen(function* () {
    const core = yield* SettingsCoreApi.SettingsCoreApi;
    yield* core.updateClientSettings({ usageLimitsShowUsed: true });
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("/usage-limits"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    yield* play.expect(Locator.text("38% used")).toExist();
    yield* play.expect(Locator.text("62% left")).toBeAbsent();
  }).pipe(Effect.provide(usageLimitsComposer(true))),
);

it.effect("picking /usage-limits in the slash menu opens the usage limits", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("/usage"));
    yield* play.click(HtmlLocator.role("option", { name: /\/usage-limits/ }));
    yield* play.expect(Locator.text("62% left")).toExist();
    yield* expectDraft(play, "");
  }).pipe(Effect.provide(usageLimitsComposer(true))),
);

it.effect("a modified Tab leaves the slash menu's highlighted command unpicked [#58654]", () =>
  Effect.gen(function* () {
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
  }).pipe(Effect.provide(usageLimitsComposer(true))),
);

it.effect("/usage-limits goes to a provider that reports no limits", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("/usage-limits"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    yield* expectDraft(play, "");
    assert.strictEqual((yield* sentMessages)[0]?.text, "/usage-limits");
    yield* play.expect(Locator.text("Usage limits")).toBeAbsent();
  }).pipe(Effect.provide(usageLimitsComposer(false))),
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
        threads: [
          thread({ id: "thread-1", projectId: "proj-1", activeProviderThreadId: "codex-thread-1" }),
        ],
        setup: (server) => {
          answer(server.host, WS_METHODS.providerUploadFeedback, (request) => {
            uploads.push(request);
            return { feedbackId: "feedback-1" };
          });
        },
      }),
    ),
  );
});

it.effect("/feedback asks for a Codex session first and keeps the draft", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("/feedback"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    yield* play.expect(Locator.text("Start a Codex thread first")).toExist();
    yield* play.expect(Locator.text("Send a message before you submit feedback.")).toExist();
    assert.strictEqual(yield* editorValue, "/feedback");
    assert.lengthOf(yield* sentMessages, 0);
  }).pipe(Effect.provide(playComposer())),
);

it.effect("/feedback holds every send while its upload is on its way", () => {
  const uploaded = Deferred.makeUnsafe<void>();
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("/feedback"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    yield* play.mounted(MountPromptEditor, edited("Ship it"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    assert.strictEqual(yield* editorValue, "Ship it");
    assert.lengthOf(yield* sentMessages, 0);
    yield* Deferred.succeed(uploaded, undefined);
    yield* play.expect(Locator.text("Feedback sent to OpenAI")).toExist();
  }).pipe(
    Effect.provide(
      playComposer({
        threads: [
          thread({ id: "thread-1", projectId: "proj-1", activeProviderThreadId: "codex-thread-1" }),
        ],
        setup: (server) => {
          answer(server.host, WS_METHODS.providerUploadFeedback, () =>
            Effect.as(Deferred.await(uploaded), { feedbackId: "feedback-1" }),
          );
        },
      }),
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
      threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make(match![2]!) }),
    );
    const attachment = Option.getOrThrow(draft).attachments[0];
    assert.strictEqual(attachment?.name, "notes.txt");
    // As a file attached in the composer: a machine switch later knows where it is.
    assert.strictEqual(attachment?.environmentId, PRIMARY_ENVIRONMENT_ID);
  }).pipe(Effect.provide(Layer.merge(composerApp(), TestMediaQueries.layer))),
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
      composerApp({
        url: "/threads/thread-1",
        primary: {
          serverConfig: {
            keybindings: [
              ...DEFAULT_RESOLVED_KEYBINDINGS,
              ...compileResolvedKeybindingsConfig([
                { key: "mod+alt+y", command: "modelPicker.toggle", when: "composerEmpty" },
              ]),
            ],
          },
        },
      }),
    ),
  ),
);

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
        playComposerWithCodex({ skills: [{ name: "readme", path: "README.md", enabled: true }] }),
      ),
    ),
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
      assert.deepStrictEqual(server.storedSecrets, [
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

it.effect(
  "a dismissed provider notice stays dismissed for the session, in every composer, as apps/web",
  () =>
    Effect.gen(function* () {
      const notice = Locator.text("Codex is unauthenticated");
      const first = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* first.expect(notice).toExist();
      yield* first.click(HtmlLocator.role("button", { name: "Dismiss Codex provider error" }));
      yield* first.expect(notice).toBeAbsent();
      // Another composer reads the session's dismissals, not a copy of its own.
      const second = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        threadId: ThreadId.make("thread-2"),
      });
      yield* second.expect(HtmlLocator.label("Message")).toExist();
      yield* second.expect(notice).toBeAbsent();
    }).pipe(
      Effect.provide(
        playComposerWithCodex({ status: "error", auth: { status: "unauthenticated" } }),
      ),
    ),
);

it.effect(
  "a provider Welcome can set up opens Welcome for it on its computer, as apps/web [#49783]",
  () =>
    Effect.gen(function* () {
      const router = yield* Router.Router;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.expect(Locator.text("Codex is not set up on Local")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Set up Codex" }));
      assert.strictEqual(router.location().url, "/welcome?setup=codex");
      assert.strictEqual(router.location().hash, `#agents:${PRIMARY_ENVIRONMENT_ID}`);
    }).pipe(
      Effect.provide(
        playComposerWithCodex({
          installed: false,
          status: "error",
          setup: { canInstall: true, canAuthenticate: true },
        }),
      ),
    ),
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

it.effect(
  "a pull request panel's ask joins the draft after what is typed, citing its comment, as apps/web",
  () =>
    Effect.gen(function* () {
      const handoff = explainPullRequestHandoff({
        number: 142,
        title: "Fix the sidebar",
        url: "https://github.com/pingdotgg/t3code/pull/142",
        headBranch: "fix/sidebar",
        baseBranch: "main",
        state: "open",
        isDraft: false,
      });
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited("First:"));
      const inbox = yield* ReviewCommentInbox;
      yield* inbox.deliver(
        threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") }),
        { _tag: "Handoff", handoff },
      );
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      const [sent] = yield* sentMessages;
      assert.isTrue(sent?.text.startsWith("First:\n\n"));
      assert.isTrue(sent?.text.endsWith("Explain this pull request."));
      assert.deepStrictEqual(
        sent?.context?.records.map((record) => record.contextId),
        [reviewCommentContextId(handoff.reviewComments[0]?.id ?? "")],
      );
    }).pipe(Effect.provide(playComposer())),
);

it.effect("a rewound file uploads again and goes with the send, not as unavailable context", () =>
  Effect.gen(function* () {
    const server = (yield* PlayServers).primary;
    const sent = {
      type: "file" as const,
      id: ChatAttachmentId.make("att-sent"),
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 5,
    };
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      request: {
        seq: 1,
        ask: ComposerAsk.Insert({
          text: `Read ${attachmentReference(sent)}`,
          restore: [
            {
              file: new File(["hello"], "notes.txt", { type: "text/plain" }),
              replaces: [attachmentContextId(sent)],
            },
          ],
        }),
      },
    });
    yield* play.expect(Locator.text("[notes.txt](t3-context:")).toExist();
    assert.strictEqual(server.uploads.length, 1);
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    const [message] = yield* sentMessages;
    assert.deepStrictEqual(
      message?.attachments.map((attachment) => attachment.name),
      ["notes.txt"],
    );
  }).pipe(Effect.provide(playComposer())),
);

/** A new-thread draft's composer, whose draft follows it to whichever machine is picked. */
const draftComposerProps = (environmentId: EnvironmentId) => ({
  ...threadComposerProps,
  threadId: undefined,
  sendsDirectly: false,
  draftKey: "draft:draft-1",
  environmentId,
});

const surface = Locator.attr("data-chat-composer-surface", "true");
// A 1×1 PNG, whole enough for the composer to read its size.
const ONE_PIXEL_PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  ),
  (character) => character.charCodeAt(0),
);
const pngFile = (name: string) => new File([ONE_PIXEL_PNG], name, { type: "image/png" });

it.effect(
  "a draft voice note whose URL can't be minted reads Unavailable at once, as apps/web [#55091]",
  () =>
    Effect.gen(function* () {
      const voice = {
        type: "file" as const,
        id: ChatAttachmentId.make("upload-voice"),
        name: "recording-1765000000000.wav",
        mimeType: "audio/wav",
        sizeBytes: 44 + 32_000 * 3,
        environmentId: PRIMARY_ENVIRONMENT_ID,
      };
      const api = yield* ComposerApi.ComposerApi;
      yield* api.saveDraft(
        threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") }),
        { text: attachmentReference(voice), attachments: [voice] },
      );
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      const contextId = attachmentContextId(voice);
      const chip = Effect.map(editorChips, (chips) =>
        chips.find((record) => record.contextId === contextId),
      );
      assert.deepInclude(yield* chip, { voiceSeconds: 3, previewUnavailable: false });
      yield* play.mounted(MountPromptEditor, { _tag: "RequestedVoiceSource", contextId });
      assert.deepInclude(yield* chip, { previewUrl: null, previewUnavailable: true });
    }).pipe(
      Effect.provide(
        playComposer({
          setup: (server) =>
            reject(
              server.host,
              WS_METHODS.assetsCreateUrl,
              new AssetAttachmentNotFoundError({
                resource: { _tag: "attachment", attachmentId: "upload-voice" },
              }),
            ),
        }),
      ),
    ),
);

it.effect("a reloaded draft's image goes up again on the new machine from its kept bytes", () =>
  Effect.gen(function* () {
    const laptop = (yield* PlayServers).byId.get(LAPTOP);
    const image = {
      type: "image" as const,
      id: ChatAttachmentId.make("upload-image"),
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 4,
      environmentId: PRIMARY_ENVIRONMENT_ID,
    };
    const api = yield* ComposerApi.ComposerApi;
    // The draft kept the image's bytes; this page's upload queue has none of them.
    yield* api.saveDraft("draft:draft-1", {
      text: "",
      attachments: [image],
      imageBytes: { [image.id]: "data:image/png;base64,iVBORw==" },
    });
    yield* HtmlPlay.make(HostedComposer, draftComposerProps(LAPTOP));
    assert.deepStrictEqual(
      laptop?.uploads.map((upload) => upload.contentType),
      ["image/png"],
    );
  }).pipe(
    Effect.provide(
      composerApp({ url: "/new", saved: [{ environmentId: LAPTOP, label: "Laptop" }] }),
    ),
  ),
);

it.effect(
  "an image pasted over selected text takes its place as a chip, as apps/web [#51660]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited("Draft"));
      yield* play.mounted(MountPromptEditor, {
        _tag: "PastedFiles",
        files: [pngFile("shot.png")],
        selection: { start: 0, end: 5 },
      });
      yield* TestClock.adjust("300 millis");
      const api = yield* ComposerApi.ComposerApi;
      const draft = Option.getOrThrow(
        yield* api.loadDraft(
          threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") }),
        ),
      );
      assert.notInclude(draft.text, "Draft");
      assert.strictEqual(collectComposerContextReferences(draft.text).length, 1);
    }).pipe(Effect.provide(playComposer())),
);

it.effect("a picked image keeps its uploaded bytes in the saved draft", () =>
  Effect.gen(function* () {
    const server = (yield* PlayServers).primary;
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.click(HtmlLocator.role("button", { name: "Attach files" }));
    yield* TestFiles.choose([pngFile("shot.png")]);
    yield* TestClock.adjust("1 second");
    const api = yield* ComposerApi.ComposerApi;
    const draft = Option.getOrThrow(
      yield* api.loadDraft(
        threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") }),
      ),
    );
    const uploaded = server.uploads[0]?.attachmentId ?? "";
    assert.match(draft.imageBytes?.[uploaded] ?? "", /^data:image\/png;base64,/);
  }).pipe(Effect.provide(Layer.merge(playComposer(), TestFiles.layer))),
);

it.effect("a draft saved while its file was uploading reopens with that file to attach again", () =>
  Effect.gen(function* () {
    const stored = yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.drop(surface, {
        files: [new File(["hello"], "notes.txt", { type: "text/plain" })],
      });
      yield* TestClock.adjust("300 millis");
      return yield* storedLocally;
    }).pipe(
      Effect.scoped,
      // The upload never lands before the page reloads.
      Effect.provide(
        composerApp({ url: "/threads/thread-1", primary: { upload: () => Effect.never } }),
      ),
    );
    yield* Effect.gen(function* () {
      yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      const chips = yield* editorChips;
      assert.deepInclude(
        chips.find((record) => record.title === "notes.txt"),
        { reattach: true },
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(composerApp({ url: "/threads/thread-1", storage: stored })),
    );
  }),
);

it.effect(
  "a draft saved while its image was uploading reopens with that image uploading again",
  () =>
    Effect.gen(function* () {
      const held = { primary: { upload: () => Effect.never } } as const;
      const stored = yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
        // With text in the prompt the image gets its own chip, as in apps/web.
        yield* play.mounted(MountPromptEditor, edited("Look "));
        yield* play.click(HtmlLocator.role("button", { name: "Attach files" }));
        yield* TestFiles.choose([pngFile("shot.png")]);
        yield* TestClock.adjust("1 second");
        return yield* storedLocally;
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.merge(composerApp({ url: "/threads/thread-1", ...held }), TestFiles.layer),
        ),
      );
      yield* Effect.gen(function* () {
        const server = (yield* PlayServers).primary;
        yield* HtmlPlay.make(HostedComposer, threadComposerProps);
        const chip = (yield* editorChips).find((record) => record.title === "shot.png");
        assert.deepInclude(chip, { upload: "uploading" });
        assert.isNotNull(chip?.previewUrl ?? null);
        assert.strictEqual(server.uploads.length, 1);
      }).pipe(
        Effect.scoped,
        Effect.provide(composerApp({ url: "/threads/thread-1", storage: stored, ...held })),
      );
    }),
);

it.effect("a drawing saved over a draft image takes its chip and is sent in its place", () =>
  Effect.gen(function* () {
    const server = (yield* PlayServers).primary;
    const shot = {
      type: "image" as const,
      id: ChatAttachmentId.make("att-shot"),
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 4,
    };
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      request: {
        seq: 1,
        ask: ComposerAsk.Insert({
          text: `Look at ${attachmentReference(shot)}`,
          attachments: [shot],
        }),
      },
    });
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    const lightbox = yield* ImageLightbox;
    yield* lightbox.saveEdit({ key: shot.id, file: pngFile("shot.png") });
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    const [message] = yield* sentMessages;
    assert.strictEqual(server.uploads.length, 1);
    assert.deepStrictEqual(
      message?.attachments.map((attachment) => attachment.id),
      [server.uploads[0]?.attachmentId],
    );
  }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "a draft moved to another machine uploads its kept files there, marks the rest to attach again, and moving back restores them",
  () =>
    Effect.gen(function* () {
      // An earlier visit uploaded lost.txt to this computer; this page has no bytes for it.
      const stored = yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(
          HostedComposer,
          draftComposerProps(PRIMARY_ENVIRONMENT_ID),
        );
        yield* play.drop(surface, {
          files: [new File(["lost"], "lost.txt", { type: "text/plain" })],
        });
        yield* TestClock.adjust("300 millis");
        return yield* storedLocally;
      }).pipe(Effect.scoped, Effect.provide(composerApp({ url: "/new" })));

      yield* Effect.gen(function* () {
        const servers = yield* PlayServers;
        const laptop = servers.byId.get(LAPTOP);
        const api = yield* ComposerApi.ComposerApi;
        const play = yield* HtmlPlay.make(
          HostedComposer,
          draftComposerProps(PRIMARY_ENVIRONMENT_ID),
        );
        yield* play.drop(surface, {
          files: [new File(["data"], "local.txt", { type: "text/plain" })],
        });
        const local = Option.getOrThrow(yield* api.loadDraft("draft:draft-1")).attachments.find(
          (attachment) => attachment.name === "local.txt",
        );
        assert.strictEqual(servers.primary.uploads.length, 1);

        play.root.setProps(draftComposerProps(LAPTOP));
        yield* play.expect(HtmlLocator.label("Message")).toExist();
        assert.deepStrictEqual(
          laptop?.uploads.map((upload) => upload.size),
          [new File(["data"], "local.txt").size],
        );
        assert.deepInclude(
          (yield* editorChips).find((record) => record.title === "lost.txt"),
          { reattach: true },
        );

        // Back on this computer, the draft takes up the upload it kept here.
        play.root.setProps(draftComposerProps(PRIMARY_ENVIRONMENT_ID));
        yield* play.expect(HtmlLocator.label("Message")).toExist();
        yield* TestClock.adjust("300 millis");
        const back = Option.getOrThrow(yield* api.loadDraft("draft:draft-1"));
        assert.deepInclude(back.attachments, local);
        assert.strictEqual(servers.primary.uploads.length, 1);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          composerApp({
            url: "/new",
            storage: stored,
            saved: [{ environmentId: LAPTOP, label: "Laptop" }],
          }),
        ),
      );
    }),
);

it.effect("an image too large to compress does not take the last attachment slot [#52411]", () =>
  Effect.gen(function* () {
    const server = (yield* PlayServers).primary;
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.drop(surface, {
      files: Array.from(
        { length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1 },
        (_, index) => new File(["x"], `held-${index}.txt`, { type: "text/plain" }),
      ),
    });
    yield* play.click(HtmlLocator.role("button", { name: "Attach files" }));
    yield* TestFiles.choose([
      new File([new Uint8Array(MAX_COMPRESSIBLE_SOURCE_BYTES + 1)], "huge.png", {
        type: "image/png",
      }),
      new File(["notes"], "notes.txt", { type: "text/plain" }),
    ]);
    yield* TestClock.adjust("1 second");
    assert.strictEqual(server.uploads.length, PROVIDER_SEND_TURN_MAX_ATTACHMENTS);
    yield* play.expect(Locator.text("[notes.txt](t3-context:")).toExist();
  }).pipe(Effect.provide(Layer.merge(playComposer(), TestFiles.layer))),
);

it.effect("`/side` opens the side chat it started in the thread's right panel, as apps/web", () =>
  Effect.gen(function* () {
    const server = (yield* PlayServers).primary;
    const router = yield* Router.Router;
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("/side what is this"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    const fork = server.commands.find((command) => command.type === "thread.fork");
    assert.isDefined(fork);
    const sideChat = fork?.type === "thread.fork" ? fork.targetThreadId : null;
    assert.deepStrictEqual(
      play.root.emitted.filter((event) => event._tag === "StartedSideChat"),
      [ComposerEvents.StartedSideChat({ threadId: sideChat! })],
    );
    // apps/web keeps the parent thread on screen; the side chat is a tab beside it.
    assert.strictEqual(router.location().url, "/threads/thread-1");
  }).pipe(Effect.provide(playComposer())),
);

it.effect("Mod+Enter sends and asks for the sidebar's next thread [#49032]", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("Ship it"));
    yield* play.keydown(HtmlLocator.label("Message"), "Enter", { meta: true, code: "Enter" });
    yield* play.mounted(MountPromptEditor, submitRequested(1, "Ship it"));
    assert.deepStrictEqual(
      (yield* sentMessages).map((message) => message.text),
      ["Ship it"],
    );
    assert.deepStrictEqual(
      play.root.emitted.filter(
        (event) => event._tag === "SentPrompt" || event._tag === "RequestedNextThread",
      ),
      [ComposerEvents.SentPrompt(), ComposerEvents.RequestedNextThread()],
    );
  }).pipe(Effect.provide(playComposer())),
);

it.effect("a failed send comes back after what was typed since, its files too, as apps/web", () => {
  const refused = Deferred.makeUnsafe<void>();
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.drop(surface, {
      files: [new File(["hello"], "notes.txt", { type: "text/plain" })],
    });
    yield* play.mounted(MountPromptEditor, edited("Ship it [notes.txt]"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    // The send is in flight while more is typed.
    yield* play.mounted(MountPromptEditor, edited("And the tests"));
    yield* Deferred.succeed(refused, undefined);
    yield* TestClock.adjust("300 millis");
    const api = yield* ComposerApi.ComposerApi;
    const draft = Option.getOrThrow(
      yield* api.loadDraft(
        threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") }),
      ),
    );
    assert.isTrue(draft.text.startsWith("And the tests\n\n"));
    assert.deepStrictEqual(
      draft.attachments.map((attachment) => attachment.name),
      ["notes.txt"],
    );
  }).pipe(
    Effect.provide(
      playComposer({
        dispatch: (command) =>
          Deferred.await(refused).pipe(
            Effect.andThen(
              Effect.fail(
                new OrchestrationV2DispatchCommandError({
                  commandId: command.commandId,
                  commandType: command.type,
                  message: "offline",
                }),
              ),
            ),
          ),
      }),
    ),
  );
});

it.effect("a recalled prompt brings back the threads it linked, which go with the send", () => {
  const linked = threadContextRecord(
    { environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-2") },
    "Fix the build",
  );
  const recalled = `Compare with ${formatComposerContextReference(linked)}`;
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      promptHistory: [recalled, "Ship it"],
      promptHistoryMentions: [
        [{ threadId: ThreadId.make("thread-2"), title: "Fix the build" }],
        [],
      ],
    });
    const prompt = HtmlLocator.label("Message");
    yield* play.keydown(prompt, "ArrowUp");
    yield* play.keydown(prompt, "ArrowUp");
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    const [sent] = yield* sentMessages;
    assert.strictEqual(sent?.text, recalled);
    assert.deepStrictEqual(sent?.context?.records, [linked]);
  }).pipe(Effect.provide(playComposer()));
});

it.effect("one ArrowUp loads at most one earlier page of prompt history", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      promptHistory: [],
      promptHistoryEarlier: "page-1",
    });
    yield* play.keydown(HtmlLocator.label("Message"), "ArrowUp");
    // An agent-started page holds no typed prompt, only a cursor further back.
    play.root.setProps({
      ...threadComposerProps,
      promptHistory: [],
      promptHistoryEarlier: "page-2",
    });
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    assert.deepStrictEqual(
      play.root.emitted.filter((event) => event._tag === "RequestedEarlierPrompts"),
      [ComposerEvents.RequestedEarlierPrompts()],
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

const askedQuestion: PendingQuestion = {
  requestId: RuntimeRequestId.make("req-ask"),
  dismissible: true,
  canRespond: true,
  questions: [
    {
      id: "db",
      header: "Database",
      question: "Which database?",
      options: [
        { label: "SQLite", description: "SQLite option", value: "SQLite" },
        { label: "Postgres", description: "Postgres option", value: "Postgres" },
      ],
      multiSelect: false,
      allowCustomAnswer: true,
    },
    {
      id: "tests",
      header: "Tests",
      question: "Which suites?",
      options: [
        { label: "unit", description: "unit option", value: "unit" },
        { label: "e2e", description: "e2e option", value: "e2e" },
      ],
      multiSelect: true,
      allowCustomAnswer: true,
    },
  ],
};
const askedProps = { ...threadComposerProps, pendingQuestion: askedQuestion };
const option = (label: string) => HtmlLocator.role("button", { name: new RegExp(`^${label}`) });
const answeredQuestions = <Event extends { readonly _tag: string }>(play: {
  readonly root: { readonly emitted: ReadonlyArray<Event> };
}) =>
  play.root.emitted.filter(
    (event): event is Extract<Event, { readonly _tag: "AnsweredQuestion" }> =>
      event._tag === "AnsweredQuestion",
  );
const threadDraftText = Effect.gen(function* () {
  const api = yield* ComposerApi.ComposerApi;
  const draft = yield* api.loadDraft(
    threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") }),
  );
  return Option.match(draft, { onNone: () => "", onSome: (saved) => saved.text });
});

it.effect("a question takes back the answers given before its composer was here", () =>
  Effect.gen(function* () {
    const first = yield* HtmlPlay.make(HostedComposer, askedProps);
    yield* first.mounted(MountPromptEditor, edited("MySQL"));
    yield* TestClock.adjust("1 second");
    // Another composer on the thread finds the typed answer where the first left it.
    const back = yield* HtmlPlay.make(HostedComposer, askedProps);
    yield* back.expect(Locator.text("Which database?")).toExist();
    assert.strictEqual(yield* editorValue, "MySQL");
  }).pipe(Effect.provide(playComposer())),
);

it.effect("a question is answered one card at a time and submitted together", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, askedProps);
    yield* play.click(option("SQLite"));
    // apps/web shows a single choice picked for a moment, then moves on.
    yield* play.expect(Locator.text("Which database?")).toExist();
    yield* TestClock.adjust("200 millis");
    yield* play.expect(Locator.text("Which suites?")).toExist();
    yield* play.click(option("unit"));
    yield* play.click(option("e2e"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit" }));
    assert.deepStrictEqual(answeredQuestions(play), [
      ComposerEvents.AnsweredQuestion({
        requestId: askedQuestion.requestId,
        answers: { db: "SQLite", tests: ["unit", "e2e"] },
        attachments: {},
      }),
    ]);
  }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "an option picked from the focused options keeps focus on the next question's options, as apps/web [#34637]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, askedProps);
      yield* play.focus(option("SQLite"));
      yield* play.click(option("SQLite"));
      yield* TestClock.adjust("200 millis");
      yield* play.expect(option("unit")).toBeFocused();
    }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "a dropped thread and an @-picked one go in the answer as chips, and reach the agent as links, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, askedProps);
      const chip = (id: string, title: string) =>
        formatComposerContextReference(
          threadContextRecord(
            { environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make(id) },
            title,
          ),
        );
      const link = (id: string, title: string) =>
        formatThreadLink(
          { environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make(id) },
          title,
        );
      yield* play.mounted(MountPromptEditor, edited("See"));
      yield* play.drop(surface, {
        data: {
          [THREAD_DRAG_TYPE]: threadKey({
            environmentId: PRIMARY_ENVIRONMENT_ID,
            threadId: ThreadId.make("thread-notes"),
          }),
        },
      });
      assert.strictEqual(yield* editorValue, `See ${chip("thread-notes", "Release notes")} `);
      yield* TestClock.adjust("300 millis");
      assert.strictEqual(yield* threadDraftText, "");
      // The answer's `@` searches threads as the prompt's does, and the pick goes in the answer.
      yield* play.mounted(MountPromptEditor, edited(`${yield* editorValue}and @rel`));
      yield* play.click(HtmlLocator.role("option", { name: /Relay fix/ }));
      assert.strictEqual(
        yield* editorValue,
        `See ${chip("thread-notes", "Release notes")} and ${chip("thread-relay", "Relay fix")} `,
      );
      yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
      yield* play.mounted(MountPromptEditor, submitRequested(1, yield* editorValue));
      yield* play.click(option("unit"));
      yield* play.click(HtmlLocator.role("button", { name: "Submit" }));
      assert.deepStrictEqual(answeredQuestions(play), [
        ComposerEvents.AnsweredQuestion({
          requestId: askedQuestion.requestId,
          answers: {
            db: `See ${link("thread-notes", "Release notes")} and ${link("thread-relay", "Relay fix")}`,
            tests: ["unit"],
          },
          attachments: {},
        }),
      ]);
    }).pipe(
      Effect.provide(
        playComposer({
          threads: [
            thread({ id: "thread-1", projectId: "proj-1" }),
            thread({ id: "thread-notes", projectId: "proj-1", title: "Release notes" }),
            thread({ id: "thread-relay", projectId: "proj-1", title: "Relay fix" }),
          ],
        }),
      ),
    ),
);

it.effect(
  "a question's files upload apart from the draft and go with its answer once uploaded",
  () => {
    const uploaded = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(HostedComposer, askedProps);
      yield* play.mounted(MountPromptEditor, edited("MySQL"));
      yield* play.drop(surface, { files: [new File(["hi"], "schema.sql")] });
      yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
      yield* play.mounted(MountPromptEditor, submitRequested(1, "MySQL"));
      yield* play.click(option("unit"));
      yield* play.click(HtmlLocator.role("button", { name: "Submit" }));
      // apps/web holds the answer until its files have uploaded.
      yield* play
        .expect(Locator.text("Wait for attachments to finish uploading, or remove failed uploads."))
        .toExist();
      assert.lengthOf(answeredQuestions(play), 0);
      yield* Deferred.succeed(uploaded, undefined);
      yield* play.click(HtmlLocator.role("button", { name: "Submit" }));
      const [answered] = answeredQuestions(play);
      assert.deepStrictEqual(answered?.answers, {
        db: "MySQL",
        tests: ["unit"],
      });
      assert.deepStrictEqual(
        answered?.attachments["db"]?.map(({ id }) => id),
        [server.uploads[0]?.attachmentId],
      );
      yield* TestClock.adjust("300 millis");
      assert.strictEqual(yield* threadDraftText, "");
    }).pipe(
      Effect.provide(playComposer({ upload: () => Effect.as(Deferred.await(uploaded), 200) })),
    );
  },
);

it.effect("a question refuses files while it cannot take them, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      pendingQuestion: {
        ...askedQuestion,
        questions: askedQuestion.questions.map((question) => ({
          ...question,
          allowCustomAnswer: false,
        })),
      },
    });
    yield* play.drop(surface, { files: [new File(["hi"], "notes.txt")] });
    yield* play.expect(Locator.text("This question cannot accept attachments.")).toExist();
    assert.strictEqual((yield* PlayServers).primary.uploads.length, 0);
  }).pipe(Effect.provide(playComposer())),
);

it.effect("a question refuses files until the server's config says whether answers take them", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, askedProps);
    yield* play.drop(surface, { files: [new File(["hi"], "notes.txt")] });
    yield* play.expect(Locator.text("This question cannot accept attachments.")).toExist();
    assert.strictEqual((yield* PlayServers).primary.uploads.length, 0);
  }).pipe(
    Effect.provide(
      playComposer({ setup: (server) => server.host.setDeferInitialConfig(Deferred.makeUnsafe()) }),
    ),
  ),
);

it.effect("a typed answer comes from the prompt, leaving the thread's draft alone", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, askedProps);
    yield* play.mounted(MountPromptEditor, edited("MySQL"));
    yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
    yield* play.mounted(MountPromptEditor, submitRequested(1, "MySQL"));
    yield* play.expect(Locator.text("Which suites?")).toExist();
    assert.strictEqual(yield* threadDraftText, "");
    yield* play.click(HtmlLocator.role("button", { name: "Previous question" }));
    assert.strictEqual(yield* editorValue, "MySQL");
  }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "an option picked over typed text sets the text aside in the thread's draft, and undo takes it back",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, askedProps);
      yield* play.mounted(MountPromptEditor, edited("Maybe both?"));
      yield* play.click(option("Postgres"));
      yield* play.expect(Locator.text("Your typed text was set aside")).toExist();
      assert.strictEqual(yield* threadDraftText, "Maybe both?");
      // Typing (or undoing) the answer back to the set-aside text takes it out of the draft.
      yield* play.mounted(MountPromptEditor, edited("Maybe both?"));
      yield* play.expect(option("Postgres")).toHaveAttribute("aria-pressed", "false");
      assert.strictEqual(yield* threadDraftText, "");
    }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "an option picked over typed text sets the answer's files aside with it, and undo brings them back, as apps/web",
  () => {
    const uploaded = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      const key = threadKey({
        environmentId: PRIMARY_ENVIRONMENT_ID,
        threadId: ThreadId.make("thread-1"),
      });
      const play = yield* HtmlPlay.make(HostedComposer, askedProps);
      yield* play.mounted(MountPromptEditor, edited("Maybe this"));
      yield* play.drop(surface, { files: [new File(["hi"], "shade.sql")] });
      yield* play.click(option("Postgres"));
      yield* play.expect(Locator.text("Your typed text was set aside")).toExist();
      // Still uploading when set aside, it lands in the thread's draft.
      yield* Deferred.succeed(uploaded, undefined);
      yield* play.expect(option("Postgres")).toHaveAttribute("aria-pressed", "true");
      const aside = Option.getOrThrow(yield* api.loadDraft(key));
      assert.strictEqual(aside.text, "Maybe this");
      assert.deepStrictEqual(
        aside.attachments.map((attachment) => attachment.name),
        ["shade.sql"],
      );
      yield* play.expect(Locator.text("shade.sql")).toBeAbsent();
      yield* play.mounted(MountPromptEditor, edited("Maybe this"));
      yield* play.expect(option("Postgres")).toHaveAttribute("aria-pressed", "false");
      assert.isTrue(Option.isNone(yield* api.loadDraft(key)));
      yield* play.expect(Locator.text("shade.sql")).toExist();
    }).pipe(
      Effect.provide(playComposer({ upload: () => Effect.as(Deferred.await(uploaded), 200) })),
    );
  },
);

it.effect("an option picked over a files-only answer sets the files aside [#49517]", () =>
  Effect.gen(function* () {
    const api = yield* ComposerApi.ComposerApi;
    const play = yield* HtmlPlay.make(HostedComposer, askedProps);
    yield* play.drop(surface, { files: [new File(["hi"], "shade.sql")] });
    yield* play.click(option("Postgres"));
    yield* play.expect(option("Postgres")).toHaveAttribute("aria-pressed", "true");
    yield* TestClock.adjust("300 millis");
    const aside = Option.getOrThrow(
      yield* api.loadDraft(
        threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") }),
      ),
    );
    assert.deepStrictEqual(
      aside.attachments.map((attachment) => attachment.name),
      ["shade.sql"],
    );
  }).pipe(Effect.provide(playComposer())),
);

it.effect("dictating while a question is open fills its answer, not the thread's draft", () =>
  Effect.gen(function* () {
    yield* chooseEnvironmentVoice;
    const play = yield* HtmlPlay.make(HostedComposer, askedProps);
    yield* play.mounted(MountPromptEditor, edited("Use"));
    yield* play.click(HtmlLocator.role("button", { name: "Start voice input" }));
    yield* speak;
    yield* play.click(HtmlLocator.role("button", { name: "Stop voice input" }));
    assert.strictEqual(yield* editorValue, "Use MySQL");
    yield* TestClock.adjust("300 millis");
    assert.strictEqual(yield* threadDraftText, "");
  }).pipe(Effect.provide(playComposer({ voice: { transcribe: () => Effect.succeed("MySQL") } }))),
);

it.effect(
  "a question's dictation fills the answer it started on after the card moves on, as apps/web",
  () =>
    Effect.gen(function* () {
      yield* chooseEnvironmentVoice;
      const play = yield* HtmlPlay.make(HostedComposer, askedProps);
      yield* play.mounted(MountPromptEditor, edited("Use"));
      yield* play.click(HtmlLocator.role("button", { name: "Start voice input" }));
      yield* speak;
      yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
      yield* play.mounted(MountPromptEditor, submitRequested(1, "Use"));
      yield* play.expect(Locator.text("Which suites?")).toExist();
      yield* play.click(option("unit"));
      // The answers wait for the first question's transcript.
      yield* play.click(HtmlLocator.role("button", { name: "Submit" }));
      assert.lengthOf(answeredQuestions(play), 0);
      yield* play.click(HtmlLocator.role("button", { name: "Stop voice input" }));
      yield* play.click(HtmlLocator.role("button", { name: "Submit" }));
      const [answered] = answeredQuestions(play);
      assert.deepStrictEqual(answered?.answers, {
        db: "Use MySQL",
        tests: ["unit"],
      });
    }).pipe(Effect.provide(playComposer({ voice: { transcribe: () => Effect.succeed("MySQL") } }))),
);

it.effect("a question that arrives while the user types waits until typing pauses", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("Ship"));
    play.root.setProps(askedProps);
    // The next keys still go to the draft, not to the question's answer.
    yield* play.mounted(MountPromptEditor, edited("Ship it"));
    yield* play.expect(Locator.text("Which database?")).toBeAbsent();
    yield* TestClock.adjust("1500 millis");
    yield* play.expect(Locator.text("Which database?")).toExist();
    assert.strictEqual(yield* threadDraftText, "Ship it");
  }).pipe(Effect.provide(playComposer())),
);

it.effect("a quote cited while a choice-only question is open is refused with a toast", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      pendingQuestion: {
        ...askedQuestion,
        questions: askedQuestion.questions.map((question) => ({
          ...question,
          allowCustomAnswer: false,
        })),
      },
    });
    const inbox = yield* PreviewComposerInbox;
    yield* inbox.deliverCitation(ThreadId.make("thread-1"), answerQuote);
    yield* play.expect(Locator.text("The composer is not ready")).toExist();
    yield* TestClock.adjust("300 millis");
    assert.strictEqual(yield* threadDraftText, "");
  }).pipe(Effect.provide(playComposer())),
);

it.effect("a dismissible question is dismissed without an answer", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, askedProps);
    yield* play.click(HtmlLocator.role("button", { name: "Dismiss question without answering" }));
    assert.deepStrictEqual(
      play.root.emitted.filter((event) => event._tag === "DismissedQuestion"),
      [ComposerEvents.DismissedQuestion({ requestId: askedQuestion.requestId })],
    );
  }).pipe(Effect.provide(playComposer())),
);

// A closed toast stays in the DOM, ending, until its exit plays.
const shownToast = Locator.and(
  Locator.attr("data-slot", "toast"),
  Locator.not(Locator.attr("data-ending-style", "")),
);
const placePrompt = (seq: number, hiddenCharacters: number, replace?: true) => ({
  seq,
  ask: ComposerAsk.PlacePrompt({ text: "Review the diff", hiddenCharacters, replace }),
});
const handledRequests = (play: {
  readonly root: { readonly emitted: ReadonlyArray<{ readonly _tag: string }> };
}) => play.root.emitted.filter((event) => event._tag === "HandledRequest");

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

it.effect(
  "a thread's prompt link asks before replacing its draft, and Replace draft places it",
  () =>
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      const key = threadKey({
        environmentId: PRIMARY_ENVIRONMENT_ID,
        threadId: ThreadId.make("thread-1"),
      });
      yield* api.saveDraft(key, { text: "My notes", attachments: [] });
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play
        .expect(Locator.text("This thread already has a draft. Replace it with the linked prompt?"))
        .toExist();
      const router = yield* Router.Router;
      assert.strictEqual(router.location().url, "/local/thread-1");
      assert.strictEqual(Option.getOrThrow(yield* api.loadDraft(key)).text, "My notes");
      yield* play.click(HtmlLocator.role("button", { name: "Replace draft" }));
      yield* play.expect(Locator.text("Prompt added from a link")).toExist();
      yield* play
        .expect(Locator.inside(shownToast, Locator.text("Linked prompt ready")))
        .toBeAbsent();
      assert.strictEqual(Option.getOrThrow(yield* api.loadDraft(key)).text, "Review the diff");
    }).pipe(
      Effect.provide(
        Layer.merge(
          composerApp({ url: "/local/thread-1?prompt=Review%20the%20diff" }),
          TestMediaQueries.layer,
        ),
      ),
    ),
);

it.effect(
  "a linked prompt asks before replacing an image-only draft, and Replace clears the image",
  () =>
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.drop(surface, { files: [pngFile("shot.png")] });
      yield* TestClock.adjust("1 second");
      yield* play.expect(HtmlLocator.role("button", { name: "Preview shot.png" })).toExist();
      play.root.setProps({ ...threadComposerProps, request: placePrompt(1, 0) });
      yield* play.expect(Locator.text("Linked prompt ready")).toExist();
      play.root.setProps({ ...threadComposerProps, request: placePrompt(2, 0, true) });
      yield* play.expect(HtmlLocator.role("button", { name: "Preview shot.png" })).toBeAbsent();
      yield* expectDraft(play, "Review the diff");
      const saved = Option.getOrThrow(
        yield* api.loadDraft(
          threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") }),
        ),
      );
      assert.lengthOf(saved.attachments, 0);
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

it.effect(
  "a draft's send while an image uploads is held until it lands, and an edit calls it off",
  () => {
    const uploaded = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, draftComposerProps(PRIMARY_ENVIRONMENT_ID));
      yield* play.mounted(MountPromptEditor, edited("Look at this"));
      yield* play.drop(surface, { files: [pngFile("shot.png")] });
      yield* TestClock.adjust("1 second");
      yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
      yield* play.mounted(MountPromptEditor, submitRequested(1, yield* editorValue));
      assert.isFalse(play.root.emitted.some((event) => event._tag === "SubmittedPrompt"));
      yield* play.mounted(MountPromptEditor, edited(`${yield* editorValue} please`));
      yield* Deferred.succeed(uploaded, undefined);
      yield* play.expect(HtmlLocator.role("button", { name: "Preview shot.png" })).toExist();
      assert.isFalse(play.root.emitted.some((event) => event._tag === "SubmittedPrompt"));
    }).pipe(
      Effect.provide(playComposer({ upload: () => Effect.as(Deferred.await(uploaded), 200) })),
    );
  },
);

it.effect("a model picked in a thread's composer is the one a new draft starts on", () => {
  const mini = { slug: "gpt-5-mini", name: "GPT-5 mini", isCustom: false, capabilities: null };
  const withMini = [
    ...modelOptions,
    {
      provider: ProviderInstanceId.make("codex"),
      providerLabel: "Codex",
      model: "gpt-5-mini",
      modelLabel: "GPT-5 mini",
    },
  ];
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      modelOptions: withMini,
    });
    yield* play.click(HtmlLocator.role("button", { name: /^GPT-5/ }));
    yield* play.type(HtmlLocator.label("Search models"), "mini");
    yield* play.keydown(HtmlLocator.label("Search models"), "Enter");
    assert.deepStrictEqual(
      play.root.emitted.filter((event) => event._tag === "SelectedModel"),
      [
        ComposerEvents.SelectedModel({
          provider: ProviderInstanceId.make("codex"),
          model: "gpt-5-mini",
        }),
      ],
    );
    const fresh = yield* HtmlPlay.make(HostedNewThreadView, {
      projects: [
        {
          id: ProjectId.make("proj-1"),
          environmentId: PRIMARY_ENVIRONMENT_ID,
          title: "codething-mvp",
          workspaceRoot: "/workspace/codething-mvp",
          defaultProvider: null,
          defaultModel: null,
        },
      ],
      modelOptions: withMini,
      primaryEnvironmentId: PRIMARY_ENVIRONMENT_ID,
    });
    yield* fresh.expect(Locator.text("What should we build in")).toExist();
    yield* fresh.mounted(MountPromptEditor, edited("Ship it"));
    yield* fresh.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
    yield* fresh.mounted(MountPromptEditor, submitRequested(1, "Ship it"));
    assert.deepStrictEqual(
      (yield* PlayServers).primary.launches.map((input) => input.modelSelection),
      [{ instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-mini" }],
    );
  }).pipe(
    Effect.provide(
      composerApp({
        url: "/new",
        primary: {
          vcs: CLEAN_MAIN_CHECKOUT,
          serverConfig: {
            providers: [
              replay,
              provider({ ...CODEX_ENCODED, models: [...CODEX_ENCODED.models, mini] }),
            ],
          },
        },
      }),
    ),
  );
});

// The desktop app with its server on this computer, so a chosen file has a path the agent can read.
const onThisComputer = (paths: Readonly<Record<string, string>>) => ({
  desktop: {
    getPathForFile: (file: File) => paths[file.name] ?? "",
    getLocalEnvironmentEnabled: () => true,
    getLocalEnvironmentBootstraps: () => [],
  },
});
const SCAN_LOG = { "scan.log": "/Users/me/scan.log" };
const scanLog = () => new File(["log"], "scan.log", { type: "text/plain" });
const caretAt = (value: string, cursor: number, selectionEnd?: number): PromptEditorEvent => ({
  _tag: "Edited",
  value,
  cursor,
  textChanged: false,
  ...(selectionEnd === undefined ? {} : { selectionEnd }),
});
const withoutUploads = { capabilities: { repositoryIdentity: true } };
const limitedToSupervised = (server: FakeServer) =>
  answer(server.host, WS_METHODS.serverGetProviderRuntimeModeLimits, () => ({
    limits: [{ mode: "full-access", reason: "managed-settings" }],
  }));

it.effect(
  "in full access, a file the server cannot take goes in at the caret as its local path [#49745]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        runtimeMode: "full-access",
      });
      yield* play.mounted(MountPromptEditor, edited("See and"));
      yield* play.mounted(MountPromptEditor, caretAt("See and", 3));
      yield* play.drop(surface, { files: [scanLog()] });
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      assert.strictEqual(yield* editorValue, "See [scan.log](/Users/me/scan.log) and");
      assert.lengthOf((yield* PlayServers).primary.uploads, 0);
    }).pipe(
      Effect.provide(
        Layer.merge(
          composerApp({
            url: "/threads/thread-1",
            primary: withoutUploads,
            ...onThisComputer(SCAN_LOG),
          }),
          TestFiles.layer,
        ),
      ),
    ),
);

it.effect.each([
  { mode: "approval-required" as const, limited: false },
  { mode: "full-access" as const, limited: true },
])(
  "a file the server cannot take is refused when the agent could not read its path ($mode, limited $limited) [#49745]",
  ({ mode, limited }) =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        runtimeMode: mode,
      });
      yield* play.drop(surface, { files: [scanLog()] });
      yield* play.expect(Locator.text("This server does not support file attachments.")).toExist();
      assert.strictEqual(yield* editorValue, "");
    }).pipe(
      Effect.provide(
        Layer.merge(
          composerApp({
            url: "/threads/thread-1",
            primary: { ...withoutUploads, ...(limited ? { setup: limitedToSupervised } : {}) },
            ...onThisComputer(SCAN_LOG),
          }),
          TestFiles.layer,
        ),
      ),
    ),
);

it.effect("in full access, a local path replaces the selected text", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      runtimeMode: "full-access",
    });
    yield* play.mounted(MountPromptEditor, edited("See this and"));
    yield* play.mounted(MountPromptEditor, caretAt("See this and", 4, 8));
    yield* play.drop(surface, { files: [scanLog()] });
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    assert.strictEqual(yield* editorValue, "See [scan.log](/Users/me/scan.log) and");
  }).pipe(
    Effect.provide(
      Layer.merge(
        composerApp({
          url: "/threads/thread-1",
          primary: withoutUploads,
          ...onThisComputer(SCAN_LOG),
        }),
        TestFiles.layer,
      ),
    ),
  ),
);

it.effect(
  "in full access, a file an answer cannot take goes into the answer as its path [#49745]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...askedProps,
        runtimeMode: "full-access",
      });
      yield* play.drop(surface, { files: [scanLog()] });
      yield* play.expect(Locator.text("Which database?")).toExist();
      assert.strictEqual(yield* editorValue, "[scan.log](/Users/me/scan.log) ");
      yield* TestClock.adjust("300 millis");
      assert.strictEqual(yield* threadDraftText, "");
    }).pipe(
      Effect.provide(
        composerApp({
          url: "/threads/thread-1",
          primary: withoutUploads,
          ...onThisComputer(SCAN_LOG),
        }),
      ),
    ),
);

// A file the agent could not otherwise get: past the usual cap, which a server with room still takes.
const dump = () => new File([new Uint8Array(PROVIDER_SEND_TURN_MAX_FILE_BYTES + 1)], "dump.bin");
const ROOMY = {
  capabilities: { repositoryIdentity: true, fileAttachments: { maxUploadBytes: 2 * 1024 ** 3 } },
};

it.effect(
  "in full access, a file past the usual cap goes in by path where the disk is shared [#51627]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        runtimeMode: "full-access",
      });
      yield* play.drop(surface, { files: [dump()] });
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      assert.strictEqual(yield* editorValue, "[dump.bin](/Users/me/dump.bin) ");
      assert.lengthOf((yield* PlayServers).primary.uploads, 0);
    }).pipe(
      Effect.provide(
        composerApp({
          url: "/threads/thread-1",
          primary: ROOMY,
          ...onThisComputer({ "dump.bin": "/Users/me/dump.bin" }),
        }),
      ),
    ),
);

// A saved loopback address can be a forward to another machine, so its disk is not trusted.
it.effect(
  "in full access, a file past the usual cap uploads to a machine saved at a loopback address [#51627]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        environmentId: LAPTOP,
        runtimeMode: "full-access",
      });
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      yield* play.drop(surface, { files: [dump()] });
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      assert.deepStrictEqual(
        (yield* editorChips).map((chip) => chip.title),
        ["dump.bin"],
      );
      assert.lengthOf((yield* PlayServers).byId.get(LAPTOP)?.uploads ?? [], 1);
    }).pipe(
      Effect.provide(
        composerApp({
          url: "/threads/thread-1",
          saved: [
            { environmentId: LAPTOP, label: "Laptop", origin: "http://127.0.0.1:4000", ...ROOMY },
          ],
          ...onThisComputer({ "dump.bin": "/Users/me/dump.bin" }),
        }),
      ),
    ),
);

it.effect(
  "an open permissions picker asks which modes the folder rules out, and lists them unavailable",
  () => {
    const asked: Array<unknown> = [];
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        runtimeMode: "approval-required",
      });
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      assert.lengthOf(asked, 0);
      yield* play.click(HtmlLocator.role("button", { name: /^Permissions:/ }));
      yield* play.expect(Locator.text("Your Claude settings turn auto mode off.")).toExist();
      yield* play
        .expect(HtmlLocator.role("menuitemradio", { name: /^Auto/ }))
        .toHaveAttribute("aria-disabled", "true");
      assert.deepStrictEqual(asked, [{ instanceId: "codex", cwd: "/workspace/codething-mvp" }]);
    }).pipe(
      Effect.provide(
        playComposer({
          setup: (server) =>
            answer(server.host, WS_METHODS.serverGetProviderRuntimeModeLimits, (request) => {
              asked.push(request);
              return { limits: [{ mode: "auto", reason: "user-settings" }] };
            }),
        }),
      ),
    );
  },
);

it.effect("an empty image is refused without a broken tile", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.drop(surface, { files: [new File([], "empty.png", { type: "image/png" })] });
    yield* TestClock.adjust("1 second");
    yield* play.expect(Locator.text("'empty.png' could not be read as an image.")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Preview empty.png" })).toBeAbsent();
    assert.lengthOf((yield* PlayServers).primary.uploads, 0);
    assert.deepStrictEqual(yield* editorChips, []);
  }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "a send retries a failed upload once, then keeps the draft until it is retried or removed",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited("See notes "));
      yield* play.drop(surface, { files: [new File(["hi"], "notes.txt")] });
      yield* play.expect(Locator.text("[notes.txt](t3-context:")).toExist();
      assert.lengthOf(server.uploads, 1);
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      yield* play.expect(Locator.text("Retry or remove failed uploads before sending.")).toExist();
      assert.lengthOf(server.uploads, 2);
      assert.lengthOf(server.messages(), 0);
      assert.isTrue((yield* editorValue).startsWith("See notes"));
    }).pipe(Effect.provide(playComposer({ upload: () => Effect.succeed(503) }))),
);

it.effect(
  "a thread's send while a file uploads clears the draft and goes once the file lands",
  () => {
    const uploaded = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited("Ship it "));
      yield* play.drop(surface, { files: [new File(["hi"], "notes.txt")] });
      yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
      yield* play.mounted(MountPromptEditor, submitRequested(1, yield* editorValue));
      // apps/web's held send: the composer is free at once, and the send carries the file.
      assert.isTrue(play.root.emitted.some((event) => event._tag === "SentPrompt"));
      assert.strictEqual(yield* editorValue, "");
      yield* expectDraft(play, "");
      assert.lengthOf(server.messages(), 0);
      yield* Deferred.succeed(uploaded, undefined);
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      const [sent] = server.messages();
      assert.deepStrictEqual(
        sent?.attachments.map((attachment) => attachment.name),
        ["notes.txt"],
      );
      assert.match(sent?.text ?? "", /^Ship it \[notes\.txt\]/);
    }).pipe(
      Effect.provide(playComposer({ upload: () => Effect.as(Deferred.await(uploaded), 200) })),
    );
  },
);

it.effect(
  "a held send whose upload failed comes back after what was typed since, its file too",
  () => {
    const failed = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited("Ship it "));
      yield* play.drop(surface, { files: [new File(["hi"], "notes.txt")] });
      yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
      yield* play.mounted(MountPromptEditor, submitRequested(1, yield* editorValue));
      assert.strictEqual(yield* editorValue, "");
      yield* play.mounted(MountPromptEditor, edited("Typed since"));
      yield* Deferred.succeed(failed, undefined);
      yield* play.expect(Locator.text("Upload rejected (500)")).toExist();
      const value = yield* editorValue;
      assert.match(value, /^Typed since\n\nShip it \[notes\.txt\]\(t3-context:[^)]*\)$/);
      assert.deepStrictEqual(
        (yield* editorChips).map((chip) => chip.title),
        ["notes.txt"],
      );
    }).pipe(Effect.provide(playComposer({ upload: () => Effect.as(Deferred.await(failed), 500) })));
  },
);

it.effect("removing a file while it uploads lets a draft's held send go without it", () =>
  Effect.gen(function* () {
    const server = (yield* PlayServers).primary;
    const play = yield* HtmlPlay.make(HostedComposer, draftComposerProps(PRIMARY_ENVIRONMENT_ID));
    yield* play.mounted(MountPromptEditor, edited("Ship it"));
    yield* play.drop(surface, { files: [pngFile("shot.png")] });
    yield* TestClock.adjust("1 second");
    yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
    yield* play.mounted(MountPromptEditor, submitRequested(1, yield* editorValue));
    assert.isFalse(play.root.emitted.some((event) => event._tag === "SubmittedPrompt"));
    yield* play.click(HtmlLocator.role("button", { name: "Remove shot.png" }));
    assert.deepStrictEqual(
      play.root.emitted.filter((event) => event._tag === "SubmittedPrompt"),
      [ComposerEvents.SubmittedPrompt({ text: "Ship it" })],
    );
    assert.lengthOf(server.uploads, 1);
  }).pipe(Effect.provide(playComposer({ upload: () => Effect.never }))),
);

it.effect(
  "an image tile shows its picture while it uploads and opens it at full size after",
  () => {
    const uploaded = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const lightbox = yield* ImageLightbox;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.drop(surface, { files: [pngFile("shot.png")] });
      yield* TestClock.adjust("1 second");
      const tile = HtmlLocator.role("button", { name: "Preview shot.png" });
      yield* play.expect(Locator.inside(tile, Locator.attr("src", /^blob:/))).toExist();
      yield* Deferred.succeed(uploaded, undefined);
      yield* play.click(tile);
      const gallery = Option.getOrThrow(yield* Stream.runHead(lightbox.galleries));
      assert.match(gallery.items[0]?.src ?? "", /^blob:/);
    }).pipe(
      Effect.provide(playComposer({ upload: () => Effect.as(Deferred.await(uploaded), 200) })),
    );
  },
);

it.effect(
  "a held send shows its video's first frame in the thread while it uploads, as apps/web [#57782]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const prompt = Locator.attr("data-composer-prompt", "true");
      yield* play.expect(prompt).toExist();
      yield* play.mounted(MountPromptEditor, edited("Watch this "));
      yield* play.drop(surface, { files: [new File(["clip"], "clip.mp4", { type: "video/mp4" })] });
      yield* TestClock.adjust("1 second");
      yield* play.keydown(prompt, "Enter", { code: "Enter" });
      yield* play.mounted(MountPromptEditor, submitRequested(1, yield* editorValue));
      const held = Locator.attr("data-held-send");
      yield* play.expect(Locator.inside(held, Locator.text("Watch this"))).toExist();
      yield* play.expect(Locator.inside(held, Locator.attr("src", /^blob:.*#t=0\.001$/))).toExist();
    }).pipe(
      Effect.provide(
        Layer.merge(
          composerApp({ url: "/local/thread-1", primary: { upload: () => Effect.never } }),
          TestMediaQueries.layer,
        ),
      ),
    ),
);

const CAPTURE_SOURCE = {
  kind: "snap-shot" as const,
  capturedAt: "2026-12-01T12:00:00.000Z",
  appName: "Safari",
  windowTitle: "Docs",
};
// The desktop app's window captures: it says one started, then that it is ready to read.
const desktopCaptures = () => {
  const listeners = new Set<(event: DesktopSnapShotEvent) => void>();
  const pending: Array<DesktopSnapShot> = [];
  const emit = (event: DesktopSnapShotEvent) => {
    for (const listener of listeners) listener(event);
  };
  return {
    desktop: {
      onSnapShotEvent: (listener: (event: DesktopSnapShotEvent) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      listPendingSnapShots: async () => pending.map(({ dataUrl: _, ...item }) => item),
      readSnapShot: async (id: string) => pending.find((capture) => capture.id === id)!,
      dismissSnapShotAnimation: async () => {},
      acknowledgeSnapShot: async (id: string) => {
        pending.splice(
          pending.findIndex((capture) => capture.id === id),
          1,
        );
      },
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
    },
    capture: (id: string) => {
      emit({ type: "started", id });
      pending.push({
        id,
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: ONE_PIXEL_PNG.length,
        source: CAPTURE_SOURCE,
        dataUrl: `data:image/png;base64,${btoa(String.fromCharCode(...ONE_PIXEL_PNG))}`,
      });
      emit({ type: "ready", id });
    },
  };
};

it.effect(
  "a desktop capture keeps its bytes and window details in the draft and the sent message",
  () => {
    const captures = desktopCaptures();
    return Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      const server = (yield* PlayServers).primary;
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      yield* core.updateClientSettings({
        snapShotEnabled: true,
        snapShotAnimations: false,
        snapShotPlaySound: false,
      });
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      captures.capture("c0ffee01");
      yield* TestClock.adjust("1 second");
      yield* play.expect(HtmlLocator.role("button", { name: "Preview shot.png" })).toExist();
      const saved = Option.getOrThrow(
        yield* api.loadDraft(
          threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") }),
        ),
      );
      const [attachment] = saved.attachments;
      assert.match(saved.imageBytes?.[attachment!.id] ?? "", /^data:image\/png;base64,/);
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      const [sent] = server.messages();
      assert.deepStrictEqual(
        sent?.attachments.map((sentAttachment) => sentAttachment.id),
        [attachment!.id],
      );
      // The window details go out on the image record, so the sent message keeps them.
      assert.deepInclude(sent?.context?.records[0], { kind: "image", source: CAPTURE_SOURCE });
    }).pipe(Effect.provide(composerApp({ url: "/threads/thread-1", desktop: captures.desktop })));
  },
);

const startVoice = HtmlLocator.role("button", { name: "Start voice input" });
const voiceSetup = Locator.text("Set up voice input");

it.effect(
  "reopening voice setup shows the model download still running, as apps/web [#51764]",
  () => {
    const downloaded = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      yield* chooseEnvironmentVoice;
      const microphone = yield* FakeMicrophone.FakeMicrophone;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.click(startVoice);
      yield* play.click(HtmlLocator.role("button", { name: "Download model" }));
      yield* play.expect(HtmlLocator.role("button", { name: "Downloading…" })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Close" }));
      yield* play.expect(HtmlLocator.role("dialog")).toBeAbsent();
      // The mic reopens setup on the running download instead of starting a second one.
      yield* play.click(startVoice);
      yield* play.expect(HtmlLocator.role("button", { name: "Downloading…" })).toExist();
      assert.strictEqual(microphone.opened(), 0);
      assert.lengthOf((yield* PlayServers).primary.voice.downloads, 1);
      yield* Deferred.succeed(downloaded, undefined);
    }).pipe(
      Effect.provide(
        playComposer({ voice: { model: "missing", download: () => Deferred.await(downloaded) } }),
      ),
    );
  },
);

it.effect(
  "on this computer a missing model downloads beside the mic, and a failed download opens setup, as apps/web",
  () => {
    const download = Deferred.makeUnsafe<void, FakeUnavailable>();
    return Effect.gen(function* () {
      yield* chooseEnvironmentVoice;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.click(startVoice);
      yield* play.expect(Locator.text("Starting…")).toExist();
      yield* play.expect(HtmlLocator.role("dialog")).toBeAbsent();
      yield* play.expect(HtmlLocator.role("button", { name: "Cancel download" })).toExist();
      yield* Deferred.fail(download, new FakeUnavailable());
      yield* play.expect(voiceSetup).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Try again" })).toExist();
    }).pipe(
      Effect.provide(
        composerApp({
          url: "/threads/thread-1",
          primary: {
            origin: "http://127.0.0.1:3773",
            voice: { model: "missing", download: () => Deferred.await(download) },
          },
        }),
      ),
    );
  },
);

it.effect("a dictation that heard nothing shows a quiet note that clears itself, as apps/web", () =>
  Effect.gen(function* () {
    yield* chooseEnvironmentVoice;
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.click(startVoice);
    yield* speak;
    yield* play.click(HtmlLocator.role("button", { name: "Stop voice input" }));
    // Silence is not a failure, so there is nothing to retry.
    yield* play.expect(Locator.text("No speech heard")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Record again" })).toBeAbsent();
    yield* TestClock.adjust(`${QUIET_NO_SPEECH_MS} millis`);
    yield* play.expect(Locator.text("No speech heard")).toBeAbsent();
    yield* play.expect(startVoice).toExist();
  }).pipe(Effect.provide(playComposer({ voice: { transcribe: () => Effect.succeed("  ") } }))),
);

it.effect("dictating in a quote's comment editor fills the comment, not the prompt", () =>
  Effect.gen(function* () {
    yield* chooseEnvironmentVoice;
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    const inbox = yield* PreviewComposerInbox;
    yield* inbox.deliverCitation(ThreadId.make("thread-1"), answerQuote);
    yield* play.mounted(MountPromptEditor, { _tag: "AnchoredCitation", start: 0 });
    yield* play.expect(HtmlLocator.label("Comment on selected text")).toExist();
    const prompt = yield* editorValue;
    yield* play.click(commentMic);
    // apps/web's TextFieldDictationCover: the empty comment, not the prompt, places the level.
    yield* play.expect(Locator.attr("data-citation-comment-dictation-level", "true")).toExist();
    yield* speak;
    yield* play.click(
      Locator.inside(
        Locator.attr("data-citation-comment-editor", "true"),
        HtmlLocator.role("button", { name: "Stop voice input" }),
      ),
    );
    yield* play.expect(HtmlLocator.label("Comment on selected text")).toHaveValue("Why here?");
    assert.strictEqual(yield* editorValue, prompt);
  }).pipe(
    Effect.provide(playComposer({ voice: { transcribe: () => Effect.succeed("Why here?") } })),
  ),
);

it.effect(
  "a fresh quote's comment opens at the quoted text, and at its chip once that text unloads",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      const inbox = yield* PreviewComposerInbox;
      yield* inbox.deliverCitation(ThreadId.make("thread-1"), answerQuote);
      yield* play.mounted(MountPromptEditor, { _tag: "AnchoredCitation", start: 0 });
      const comment = HtmlLocator.label("Comment on selected text");
      const sourceAnchor = Locator.attr("id", /-source$/);
      yield* play.expect(sourceAnchor).toExist();
      yield* play.type(comment, "Why");
      // The timeline virtualizes rows: the editor stays open, with what was typed, over the chip.
      yield* play.mounted(TrackCitationSource, "Lost");
      yield* play.expect(sourceAnchor).toBeAbsent();
      yield* play.expect(comment).toHaveValue("Why");
    }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "Right arrow in the model search picks the highlighted model and stays in the picker",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.click(HtmlLocator.role("button", { name: /^GPT-5/ }));
      const search = HtmlLocator.label("Search models");
      yield* play.type(search, "show");
      yield* play.keydown(search, "ArrowRight", { selectionStart: "show".length });
      assert.deepStrictEqual(
        play.root.emitted.filter((event) => event._tag === "SelectedModel"),
        [
          ComposerEvents.SelectedModel({
            provider: ProviderInstanceId.make("devReplay"),
            model: "showcase",
          }),
        ],
      );
      yield* play.expect(search).toExist();
    }).pipe(Effect.provide(playComposer())),
);

it.effect("an empty draft on a stopped thread resumes it instead of sending", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, { ...threadComposerProps, canResume: true });
    yield* play.click(HtmlLocator.role("button", { name: "Resume thread" }));
    assert.deepStrictEqual(
      play.root.emitted.filter((event) => event._tag === "RequestedResume"),
      [ComposerEvents.RequestedResume()],
    );
    assert.lengthOf((yield* PlayServers).primary.messages(), 0);
  }).pipe(Effect.provide(playComposer())),
);

it.effect("a fallback model notice's Use action switches back to the default model", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      modelFallback: {
        key: "claude:2026-12-04T00:00:00Z",
        fallbackModelName: "GPT-5",
        defaultProviderName: "Claude",
        defaultModelName: "Opus",
        resetsAt: null,
        defaultProvider: ProviderInstanceId.make("claude"),
        defaultModel: "opus",
      },
    });
    yield* play.click(HtmlLocator.role("button", { name: "Use Opus" }));
    assert.deepStrictEqual(
      play.root.emitted.filter((event) => event._tag === "SelectedModel"),
      [
        ComposerEvents.SelectedModel({
          provider: ProviderInstanceId.make("claude"),
          model: "opus",
        }),
      ],
    );
  }).pipe(Effect.provide(playComposer())),
);

/** The orchestration commands the composer dispatched, by type, in order. */
const commandTypes = Effect.map(PlayServers, (servers) =>
  servers.primary.commands.map((command) => command.type),
);

it.effect(
  "a standalone command goes on the picked model, options and permission mode, saving the branch, and leaves the draft",
  () =>
    Effect.gen(function* () {
      const props = {
        ...threadComposerProps,
        checkoutBranch: "main",
        runtimeMode: "full-access" as const,
        interactionMode: "plan" as const,
      };
      const play = yield* HtmlPlay.make(HostedComposer, props);
      yield* play.mounted(MountPromptEditor, edited("half a thought"));
      yield* play.click(HtmlLocator.role("button", { name: /^GPT-5/ }));
      yield* play.click(Locator.text("High"));
      yield* play.click(HtmlLocator.role("button", { name: "Permissions: Full access" }));
      yield* play.click(HtmlLocator.role("menuitemradio", { name: /^Auto/ }));
      // apps/web keeps the pick in the draft; the send saves it.
      assert.deepStrictEqual(
        play.root.emitted.filter((event) => event._tag === "SelectedRuntimeMode"),
        [ComposerEvents.SelectedRuntimeMode({ runtimeMode: "auto" })],
      );
      assert.deepStrictEqual(yield* commandTypes, []);
      play.root.setProps({
        ...props,
        request: {
          seq: 4,
          ask: ComposerAsk.SendCommand({
            text: "/goal resume",
            failureMessage: "Failed to resume goal.",
          }),
        },
      });
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      assert.deepStrictEqual(yield* commandTypes, [
        "thread.metadata.update",
        "thread.runtime-mode.set",
        "thread.interaction-mode.set",
        "message.dispatch",
      ]);
      const server = (yield* PlayServers).primary;
      const [sent] = server.messages();
      assert.strictEqual(sent?.text, "/goal resume");
      assert.deepStrictEqual(sent?.modelSelection?.options, [
        { id: "reasoningEffort", value: "high" },
      ]);
      assert.strictEqual(yield* editorValue, "half a thought");
      assert.isTrue(
        play.root.emitted.some((event) => event._tag === "HandledRequest" && event.seq === 4),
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
        dispatch: (command) =>
          Effect.fail(
            new OrchestrationV2DispatchCommandError({
              commandId: command.commandId,
              commandType: command.type,
              message: "offline",
            }),
          ),
      }),
    ),
  ),
);

it.effect.each([
  { branch: "main" as string | undefined, saved: ["thread.metadata.update", "message.dispatch"] },
  { branch: undefined, saved: ["message.dispatch"] },
])(
  "an ordinary send saves the checkout's branch ($branch) first, and nothing that already matches",
  ({ branch, saved }) =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        runtimeMode: "auto",
        ...(branch === undefined ? {} : { checkoutBranch: branch }),
      });
      yield* play.mounted(MountPromptEditor, edited("Carry on"));
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      assert.deepStrictEqual(yield* commandTypes, saved);
    }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "every send starts the thread back in the default mode, each time it is in plan mode",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const modeSets = () =>
        server.commands.filter((command) => command.type === "thread.interaction-mode.set").length;
      const plan = { ...threadComposerProps, interactionMode: "plan" as const };
      const play = yield* HtmlPlay.make(HostedComposer, plan);
      // apps/web's persistThreadSettingsForNextTurn sends the default mode, then the thread keeps it.
      yield* play.mounted(MountPromptEditor, edited("plan it"));
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      assert.strictEqual(modeSets(), 1);
      play.root.setProps({ ...plan, interactionMode: "default" });
      yield* play.mounted(MountPromptEditor, edited("carry on"));
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      assert.strictEqual(modeSets(), 1);
      // An agent put the thread back in plan mode: the next send resets it again.
      play.root.setProps(plan);
      yield* play.mounted(MountPromptEditor, edited("and again"));
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      assert.strictEqual(modeSets(), 2);
      assert.lengthOf(server.messages(), 3);
    }).pipe(Effect.provide(playComposer())),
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

// A chip's text grows when its upload lands (the pending id becomes the server's longer one), and
// the caret must move with it: Add to chat stages the next file without focusing the editor.
it.effect("a file added after another landed goes after its chip, not inside it", () =>
  Effect.gen(function* () {
    const inbox = yield* PreviewComposerInbox;
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      // The thread's view offers its composer to preview tools' Add to chat.
      previewFiles: {
        threadId: ThreadId.make("thread-1"),
        offered: true,
        operate: true,
        ready: true,
      },
      request: { seq: 1, ask: ComposerAsk.Insert({ text: "see " }) },
    });
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    yield* inbox.attachPreviewFile("thread-1", Effect.succeed(new File(["one"], "notes.txt")));
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    yield* inbox.attachPreviewFile("thread-1", Effect.succeed(new File(["two"], "more.txt")));
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    assert.match(yield* editorValue, /^see \[notes\.txt\]\([^)]+\) \[more\.txt\]\([^)]+\) $/);
  }).pipe(Effect.provide(playComposer({ idPrefix: "1f0c2e7a-91ee-411d-bab7-815216e56743" }))),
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

// Context copied from a message on the laptop: a picture and a terminal excerpt, with their chips.
const COPIED_SHOT = {
  version: 1 as const,
  kind: "image" as const,
  contextId: ComposerContextId.make("image_att-1"),
  label: "shot.png",
  attachmentId: "att-1",
  name: "shot.png",
  mimeType: "image/png",
  sizeBytes: ONE_PIXEL_PNG.length,
};
const COPIED_TERMINAL = {
  version: 1 as const,
  kind: "terminal" as const,
  contextId: ComposerContextId.make("terminal_t-1"),
  label: "Terminal 1 line 3",
  terminalId: "term-1",
  terminalLabel: "Terminal 1",
  lineStart: 3,
  lineEnd: 3,
  text: "npm ERR!",
};
const copiedFile = (attachmentId: string) => ({
  version: 1 as const,
  kind: "file" as const,
  contextId: ComposerContextId.make(`file_${attachmentId}`),
  label: "notes.txt",
  attachmentId,
  name: "notes.txt",
  mimeType: "text/plain",
  sizeBytes: 5,
});
const pastedFrom = (
  draft: string,
  records: ReadonlyArray<ImageContextRecord | FileContextRecord | TerminalContextRecord>,
  source: EnvironmentId = LAPTOP,
): PromptEditorEvent => ({
  _tag: "PastedContext",
  text: records.map((record) => formatComposerContextReference(record)).join(" and "),
  context: { version: 1, source: { environmentId: source }, records },
  selection: { start: draft.length, end: draft.length },
});
const laptopHolding = (attachments: NonNullable<FakeServerOptions["attachments"]>) =>
  composerApp({
    url: "/threads/thread-1",
    saved: [{ environmentId: LAPTOP, label: "Laptop", attachments }],
  });

it.effect(
  "pasted context brings its records back with their chips and reads the picture from its machine",
  () =>
    Effect.gen(function* () {
      const servers = yield* PlayServers;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited("Hi "));
      yield* play.mounted(MountPromptEditor, pastedFrom("Hi ", [COPIED_SHOT, COPIED_TERMINAL]));
      yield* TestClock.adjust("1 second");
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      assert.match(yield* editorValue, /^Hi !\[shot\.png\]\([^)]+\) and \[Terminal 1 line 3\]/);
      assert.deepStrictEqual(servers.byId.get(LAPTOP)?.assetReads, ["att-1"]);
      // Read from the laptop, the picture is attached again on this thread's machine.
      assert.lengthOf(servers.primary.uploads, 1);
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      const [sent] = servers.primary.messages();
      assert.deepStrictEqual(
        sent?.context?.records.map((record) => record.kind),
        ["image", "terminal"],
      );
    }).pipe(Effect.provide(laptopHolding({ "att-1": ONE_PIXEL_PNG }))),
);

it.effect(
  "a pasted picture from a machine this browser cannot reach says why and stops holding the send",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(
        MountPromptEditor,
        pastedFrom("", [COPIED_SHOT], EnvironmentId.make("gone")),
      );
      yield* play.expect(Locator.text("Couldn't bring shot.png into this message")).toExist();
      yield* play
        .expect(
          Locator.text(
            "The environment it came from is not reachable right now. Remove the chip or attach the file again.",
          ),
        )
        .toExist();
      yield* play.mounted(MountPromptEditor, edited(`${yield* editorValue} please`));
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      assert.lengthOf((yield* PlayServers).primary.messages(), 1);
    }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "a file with a held file's name, type and size is taken once, but a pasted chip keeps its own copy, as apps/web [#52922]",
  () => {
    const imported = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      const servers = yield* PlayServers;
      // A reloaded draft's notes.txt, whose bytes this page never read.
      yield* api.saveDraft(
        threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") }),
        {
          text: "",
          attachments: [
            {
              type: "file",
              id: ChatAttachmentId.make("att-notes"),
              name: "notes.txt",
              mimeType: "text/plain",
              sizeBytes: 5,
              environmentId: PRIMARY_ENVIRONMENT_ID,
            },
          ],
        },
      );
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited("See "));
      // A chip pasted from a message whose notes.txt was edited to the same size.
      yield* play.mounted(MountPromptEditor, pastedFrom("See ", [copiedFile("att-edited")]));
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      const notes = () => new File(["hello"], "notes.txt", { type: "text/plain" });
      yield* play.click(HtmlLocator.role("button", { name: "Attach files" }));
      yield* TestFiles.choose([
        notes(),
        notes(),
        new File(["other file"], "other.txt", { type: "text/plain" }),
      ]);
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      assert.deepStrictEqual(
        servers.primary.uploads.map((upload) => upload.size),
        [10],
      );
      yield* Deferred.succeed(imported, undefined);
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      // The pasted chip's notes.txt, read from the laptop, uploads as its own copy.
      assert.deepStrictEqual(
        servers.primary.uploads.map((upload) => upload.size),
        [10, 5],
      );
    }).pipe(
      Effect.provide(
        Layer.merge(
          laptopHolding({ "att-edited": Effect.as(Deferred.await(imported), "HELLO") }),
          TestFiles.layer,
        ),
      ),
    );
  },
);

it.effect(
  "a chosen file with a held file's name, type and size is kept when its bytes differ, as apps/web [#58010]",
  () =>
    Effect.gen(function* () {
      const servers = yield* PlayServers;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      const notes = (text: string) => new File([text], "notes.txt", { type: "text/plain" });
      yield* play.click(HtmlLocator.role("button", { name: "Attach files" }));
      yield* TestFiles.choose([notes("hello")]);
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Attach files" }));
      yield* TestFiles.choose([notes("hello"), notes("world")]);
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      const [sent] = servers.primary.messages();
      // The copy with the held bytes goes once; the edit with new bytes goes too.
      assert.lengthOf(sent?.attachments ?? [], 2);
    }).pipe(Effect.provide(Layer.merge(playComposer(), TestFiles.layer))),
);

it.effect(
  "a re-pasted file with the held file's bytes points its chip at the held one, as apps/web [#52922]",
  () =>
    Effect.gen(function* () {
      const servers = yield* PlayServers;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.click(HtmlLocator.role("button", { name: "Attach files" }));
      yield* TestFiles.choose([new File(["hello"], "notes.txt", { type: "text/plain" })]);
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      yield* play.mounted(MountPromptEditor, edited("See "));
      yield* play.mounted(
        MountPromptEditor,
        pastedFrom("See ", [copiedFile("att-same"), copiedFile("att-edit")]),
      );
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      const [sent] = servers.primary.messages();
      const attachmentIds = (sent?.attachments ?? []).map((attachment) => attachment.id);
      // The same bytes point at the file already attached; the edit is its own attachment.
      assert.lengthOf(attachmentIds, 2);
      assert.deepStrictEqual(collectComposerContextReferences(sent?.text ?? "").length, 2);
    }).pipe(
      Effect.provide(
        Layer.merge(laptopHolding({ "att-same": "hello", "att-edit": "world" }), TestFiles.layer),
      ),
    ),
);

it.effect(
  "a re-pasted picture's chip points at the copy the draft holds, as apps/web [#52456]",
  () =>
    Effect.gen(function* () {
      const servers = yield* PlayServers;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.drop(surface, { files: [pngFile("shot.png")] });
      yield* TestClock.adjust("1 second");
      yield* play.mounted(MountPromptEditor, edited(`${yield* editorValue}again `));
      yield* play.mounted(MountPromptEditor, pastedFrom(yield* editorValue, [COPIED_SHOT]));
      yield* TestClock.adjust("1 second");
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      const [sent] = servers.primary.messages();
      assert.lengthOf(sent?.attachments ?? [], 1);
    }).pipe(Effect.provide(laptopHolding({ "att-1": ONE_PIXEL_PNG }))),
);

const copiedShot = (id: string) => ({
  ...COPIED_SHOT,
  contextId: ComposerContextId.make(`image_${id}`),
  label: `${id}.png`,
  attachmentId: id,
  name: `${id}.png`,
});
const pastedIntoAnswer = (answer: string, id: string): PromptEditorEvent => ({
  _tag: "PastedContext",
  text: `Like ${formatComposerContextReference(copiedShot(id))}`,
  context: { version: 1, source: { environmentId: LAPTOP }, records: [copiedShot(id)] },
  selection: { start: answer.length, end: answer.length },
});
const answerFiles = (play: {
  readonly root: { readonly emitted: ReadonlyArray<ComposerEvents> };
}) =>
  answeredQuestions(play).flatMap((answered) =>
    Object.values(answered.attachments).flatMap((files) => files.map((file) => file.name)),
  );

it.effect(
  "a paste into an answer puts the text in the answer and the downloaded picture in its files",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, askedProps);
      yield* play.mounted(MountPromptEditor, pastedIntoAnswer("", "one"));
      yield* TestClock.adjust("1 second");
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      assert.strictEqual(yield* editorValue, "Like ");
      assert.strictEqual(yield* threadDraftText, "");
      yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
      yield* play.mounted(MountPromptEditor, submitRequested(1, "Like "));
      yield* play.click(option("unit"));
      yield* play.click(HtmlLocator.role("button", { name: "Submit" }));
      assert.deepStrictEqual(answerFiles(play), ["one.png"]);
    }).pipe(Effect.provide(laptopHolding({ one: ONE_PIXEL_PNG }))),
);

it.effect(
  "an option picked while a pasted screenshot downloads keeps it off the question [#49639]",
  () => {
    const downloaded = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, askedProps);
      yield* play.mounted(MountPromptEditor, pastedIntoAnswer("", "one"));
      yield* play.click(option("Postgres"));
      yield* Deferred.succeed(downloaded, undefined);
      yield* TestClock.adjust("1 second");
      yield* TestClock.adjust("200 millis");
      yield* play.click(option("unit"));
      yield* play.click(HtmlLocator.role("button", { name: "Submit" }));
      assert.deepStrictEqual(answerFiles(play), []);
      assert.lengthOf((yield* PlayServers).primary.uploads, 0);
    }).pipe(
      Effect.provide(laptopHolding({ one: Effect.as(Deferred.await(downloaded), ONE_PIXEL_PNG) })),
    );
  },
);

it.effect("a screenshot set aside by an option stays out of a replacement answer [#49906]", () => {
  const stale = Deferred.makeUnsafe<void>();
  const current = Deferred.makeUnsafe<void>();
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, askedProps);
    yield* play.mounted(MountPromptEditor, pastedIntoAnswer("", "one"));
    yield* play.click(option("Postgres"));
    yield* TestClock.adjust("200 millis");
    yield* play.click(HtmlLocator.role("button", { name: "Previous question" }));
    yield* play.mounted(MountPromptEditor, edited("Other "));
    yield* play.mounted(MountPromptEditor, pastedIntoAnswer("Other ", "two"));
    yield* Deferred.succeed(stale, undefined);
    yield* TestClock.adjust("1 second");
    yield* Deferred.succeed(current, undefined);
    yield* TestClock.adjust("1 second");
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
    yield* play.mounted(MountPromptEditor, submitRequested(1, yield* editorValue));
    yield* play.click(option("unit"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit" }));
    assert.deepStrictEqual(answerFiles(play), ["two.png"]);
  }).pipe(
    Effect.provide(
      laptopHolding({
        one: Effect.as(Deferred.await(stale), ONE_PIXEL_PNG),
        two: Effect.as(Deferred.await(current), ONE_PIXEL_PNG),
      }),
    ),
  );
});

it.effect(
  "an answer's picture set aside while it prepares calls off the draft's held send [#51677]",
  () => {
    const uploaded = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const draft = draftComposerProps(PRIMARY_ENVIRONMENT_ID);
      const play = yield* HtmlPlay.make(HostedComposer, draft);
      yield* play.mounted(MountPromptEditor, edited("Look at this"));
      yield* play.drop(surface, { files: [pngFile("shot.png")] });
      yield* TestClock.adjust("1 second");
      yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
      yield* play.mounted(MountPromptEditor, submitRequested(1, yield* editorValue));
      play.root.setProps({ ...draft, pendingQuestion: askedQuestion });
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      // The question waits out the typing pause before it takes the prompt.
      yield* TestClock.adjust("1500 millis");
      yield* play.expect(Locator.text("Which database?")).toExist();
      yield* play.mounted(MountPromptEditor, edited("Like this"));
      yield* play.drop(surface, { files: [pngFile("answer.png")] });
      // The picked option sets the answer and its picture aside into the draft, ending the hold.
      yield* play.click(option("Postgres"));
      yield* Deferred.succeed(uploaded, undefined);
      yield* TestClock.adjust("1 second");
      yield* play.expect(Locator.text("Which suites?")).toExist();
      assert.isFalse(play.root.emitted.some((event) => event._tag === "SubmittedPrompt"));
    }).pipe(
      Effect.provide(playComposer({ upload: () => Effect.as(Deferred.await(uploaded), 200) })),
    );
  },
);

it.effect(
  "restoring a custom answer brings back a picture set aside while it uploads [#49643]",
  () => {
    const uploaded = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      const play = yield* HtmlPlay.make(HostedComposer, askedProps);
      yield* play.mounted(MountPromptEditor, edited("Like this"));
      yield* play.drop(surface, { files: [pngFile("shot.png")] });
      yield* play.click(option("Postgres"));
      yield* TestClock.adjust("200 millis");
      // Back on the question, undo brings the answer back while the picture is still uploading.
      yield* play.click(HtmlLocator.role("button", { name: "Previous question" }));
      yield* play.mounted(MountPromptEditor, edited("Like this"));
      yield* Deferred.succeed(uploaded, undefined);
      yield* TestClock.adjust("1 second");
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      const saved = yield* api.loadDraft(
        threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") }),
      );
      assert.lengthOf(Option.getOrNull(saved)?.attachments ?? [], 0);
      yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
      yield* play.mounted(MountPromptEditor, submitRequested(1, "Like this"));
      yield* play.click(option("unit"));
      yield* play.click(HtmlLocator.role("button", { name: "Submit" }));
      assert.deepStrictEqual(answerFiles(play), ["shot.png"]);
    }).pipe(
      Effect.provide(playComposer({ upload: () => Effect.as(Deferred.await(uploaded), 200) })),
    );
  },
);

it.effect(
  "`@` names another machine, whose record the draft keeps and the message sends, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited("work on @lap"));
      yield* play.click(HtmlLocator.role("option", { name: /Laptop/ }));
      const record = environmentContextRecord(LAPTOP, "Laptop");
      assert.strictEqual(yield* editorValue, `work on ${formatComposerContextReference(record)} `);
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      const [sent] = (yield* PlayServers).primary.messages();
      assert.deepInclude(sent?.context?.records[0], { kind: "environment", environmentId: LAPTOP });
    }).pipe(Effect.provide(playComposerLinkedTo([]))),
);

it.effect("`@` offers no machines where the composer's environment offers no links", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("work on @lap"));
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    yield* play.expect(HtmlLocator.role("option", { name: /Laptop/ })).toBeAbsent();
    assert.strictEqual(yield* editorValue, "work on @lap");
  }).pipe(
    Effect.provide(
      composerApp({
        url: "/threads/thread-1",
        primary: {
          capabilities: { repositoryIdentity: true },
          peerLinks: [{ environmentId: LAPTOP, label: "Laptop" }],
        },
      }),
    ),
  ),
);

const longPaste = (): PromptEditorEvent => ({
  _tag: "PastedLongText",
  text: "x".repeat(40_000),
  selection: { start: 0, end: 0 },
});

it.effect(
  "folded pastes start at pasted-text.txt again once their chips are removed, as apps/web [#53533]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, longPaste());
      yield* play.mounted(MountPromptEditor, longPaste());
      yield* play.expect(Locator.text("[pasted-text-2.txt](t3-context:")).toExist();
      // Each chip opens its file, whose Remove from draft takes it out.
      for (const chip of yield* editorChips) {
        yield* play.mounted(MountPromptEditor, {
          _tag: "PressedAttachment",
          contextId: chip.contextId,
        });
        yield* play.click(HtmlLocator.role("button", { name: "Remove from draft" }));
      }
      assert.deepStrictEqual(yield* editorChips, []);
      yield* play.mounted(MountPromptEditor, longPaste());
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      assert.deepStrictEqual(
        (yield* editorChips).map((chip) => chip.title),
        ["pasted-text.txt"],
      );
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

const recordRawAudio = Effect.flatMap(SettingsCoreApi.SettingsCoreApi, (core) =>
  core.updateDevicePreferences({ voiceRawAudio: true }),
);

it.effect("a model that hears audio gets a recorded voice note attached, as apps/web", () =>
  Effect.gen(function* () {
    yield* chooseEnvironmentVoice;
    yield* recordRawAudio;
    const server = (yield* PlayServers).primary;
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.click(HtmlLocator.role("button", { name: "Record audio" }));
    yield* speak;
    yield* play.click(HtmlLocator.role("button", { name: "Stop voice input" }));
    yield* play.expect(startVoice).toBeAbsent();
    assert.match(yield* editorValue, /^\[Voice\]\(t3-context:/);
    assert.lengthOf(server.uploads, 1);
    assert.lengthOf(server.voice.transcriptions, 0);
  }).pipe(Effect.provide(playComposerHearingAudio)),
);

it.effect("a question no longer discards a voice note being recorded, as apps/web [#56073]", () =>
  Effect.gen(function* () {
    yield* chooseEnvironmentVoice;
    yield* recordRawAudio;
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.click(HtmlLocator.role("button", { name: "Record audio" }));
    play.root.setProps(askedProps);
    yield* play.expect(Locator.text("Which database?")).toExist();
    yield* speak;
    yield* play.click(HtmlLocator.role("button", { name: "Stop voice input" }));
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    // The note belongs to the thread's draft, not the question's answer.
    assert.match(yield* threadDraftText, /^\[Voice\]\(t3-context:/);
    assert.strictEqual(yield* editorValue, "");
  }).pipe(Effect.provide(playComposerHearingAudio)),
);

it.effect(
  "the first press on a model that hears audio dictates and says raw audio exists, once",
  () =>
    Effect.gen(function* () {
      yield* chooseEnvironmentVoice;
      const hint = Locator.text(
        "This model accepts audio. You can turn on raw audio in Voice settings.",
      );
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.click(startVoice);
      yield* play.expect(hint).toExist();
      yield* speak;
      yield* play.click(HtmlLocator.role("button", { name: "Stop voice input" }));
      assert.strictEqual(yield* editorValue, "hello world");
      yield* play.click(HtmlLocator.role("button", { name: "Dismiss notification" }));
      yield* play.click(startVoice);
      yield* play.expect(Locator.inside(shownToast, hint)).toBeAbsent();
      yield* play.click(HtmlLocator.role("button", { name: "Stop voice input" }));
    }).pipe(Effect.provide(playComposerHearingAudio)),
);

const consumeFork = (seq: number) => ({
  seq,
  ask: ComposerAsk.ConsumeFork({
    expected: "/fork",
    rangeStart: 0,
    rangeEnd: 5,
    sourceThreadId: ThreadId.make("thread-1"),
    runId: RunId.make("run-1"),
  }),
});
const forkEvents = (play: { readonly root: { readonly emitted: ReadonlyArray<ComposerEvents> } }) =>
  play.root.emitted.filter(
    (event) =>
      event._tag === "RequestedFork" ||
      event._tag === "ConfirmedFork" ||
      event._tag === "HandledRequest",
  );

it.effect(
  "/fork keeps the draft until the thread finds its reply, then forks there, as apps/web [#56335]",
  () =>
    Effect.gen(function* () {
      const forking = { ...threadComposerProps, fork: true };
      const play = yield* HtmlPlay.make(HostedComposer, forking);
      yield* play.mounted(MountPromptEditor, edited("/fork"));
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      assert.strictEqual(yield* editorValue, "/fork");
      // A draft edited while history loaded is the user's now: it stays, and nothing forks.
      yield* play.mounted(MountPromptEditor, edited("/fork it"));
      play.root.setProps({ ...forking, request: consumeFork(1) });
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      assert.strictEqual(yield* editorValue, "/fork it");
      yield* play.mounted(MountPromptEditor, edited("/fork"));
      play.root.setProps({ ...forking, request: consumeFork(2) });
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      assert.strictEqual(yield* editorValue, "");
      assert.deepStrictEqual(forkEvents(play), [
        ComposerEvents.RequestedFork({ expected: "/fork", rangeStart: 0, rangeEnd: 5 }),
        ComposerEvents.HandledRequest({ seq: 1 }),
        ComposerEvents.ConfirmedFork({
          sourceThreadId: ThreadId.make("thread-1"),
          runId: RunId.make("run-1"),
        }),
        ComposerEvents.HandledRequest({ seq: 2 }),
      ]);
      assert.lengthOf((yield* PlayServers).primary.messages(), 0);
    }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "/fork with no reply to fork stays in the draft instead of sending, as apps/web [#56335]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, { ...threadComposerProps, fork: false });
      yield* play.mounted(MountPromptEditor, edited("/fork"));
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      assert.strictEqual(yield* editorValue, "/fork");
      assert.lengthOf((yield* PlayServers).primary.messages(), 0);
    }).pipe(Effect.provide(playComposer())),
);

it.effect("favorites toggled one after another all land in the saved list", () =>
  Effect.gen(function* () {
    const core = yield* SettingsCoreApi.SettingsCoreApi;
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.click(HtmlLocator.role("button", { name: /^GPT-5/ }));
    const star = (row: string) =>
      Locator.inside(HtmlLocator.role("option", { name: row }), Locator.attr("aria-pressed"));
    const search = HtmlLocator.label("Search models");
    yield* play.click(star("GPT-5, Codex"));
    yield* play.type(search, "show");
    yield* play.click(star("Showcase, Replay (dev)"));
    yield* play.type(search, "gpt");
    yield* play.click(star("GPT-5, Codex"));
    const saved = yield* core.clientSettings.pipe(Stream.runHead);
    assert.deepStrictEqual(
      Option.getOrThrow(saved).favorites.map((favorite) => favorite.model),
      ["showcase"],
    );
  }).pipe(Effect.provide(playComposer())),
);

it.effect("a side chat's generated title starts from its message, or names its picture", () =>
  Effect.gen(function* () {
    const server = (yield* PlayServers).primary;
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("/side Why this way?"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    yield* play.drop(surface, { files: [pngFile("shot.png")] });
    yield* TestClock.adjust("1 second");
    yield* play.mounted(MountPromptEditor, edited(`/side ${yield* editorValue}`));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    assert.deepStrictEqual(
      server.messages().map((message) => message.titleSeed),
      ["Why this way?", "Attached image"],
    );
  }).pipe(Effect.provide(playComposer())),
);

it.effect("a side chat its message never reached is dropped, as apps/web", () =>
  Effect.gen(function* () {
    const server = (yield* PlayServers).primary;
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("/side Why this way?"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    const fork = server.commands.find((command) => command.type === "thread.fork");
    const dropped = server.commands.find((command) => command.type === "thread.delete");
    assert.deepStrictEqual(
      dropped?.type === "thread.delete"
        ? { threadId: dropped.threadId, onlyIfUnused: dropped.onlyIfUnused }
        : null,
      fork?.type === "thread.fork" ? { threadId: fork.targetThreadId, onlyIfUnused: true } : null,
    );
    assert.isFalse(play.root.emitted.some((event) => event._tag === "StartedSideChat"));
  }).pipe(
    Effect.provide(
      playComposer({
        dispatch: (command) =>
          command.type === "message.dispatch"
            ? Effect.fail(
                new OrchestrationV2DispatchCommandError({
                  commandId: command.commandId,
                  commandType: command.type,
                  message: "offline",
                }),
              )
            : Effect.void,
      }),
    ),
  ),
);

it.effect("a /feedback upload that fails keeps its reason for the banner", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("/feedback"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    yield* play.click(
      HtmlLocator.role("button", { name: "Show details: Could not send feedback to OpenAI" }),
    );
    yield* play.expect(Locator.text("Failed to upload feedback for thread thread-1.")).toExist();
  }).pipe(
    Effect.provide(
      playComposer({
        threads: [
          thread({ id: "thread-1", projectId: "proj-1", activeProviderThreadId: "codex-thread-1" }),
        ],
        setup: (server) =>
          reject(
            server.host,
            WS_METHODS.providerUploadFeedback,
            new ProviderUploadFeedbackError({ threadId: ThreadId.make("thread-1") }),
          ),
      }),
    ),
  ),
);

/** The thread's held and queued rows, as its timeline shows them, by text and whether held. */
const queuedRows = Effect.map(AtomRegistry.AtomRegistry, (registry) =>
  registry
    .get(
      PendingQueuedSends.family(
        threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") }),
      ),
    )
    .map((row) => ({ text: row.text, held: row.held === true })),
);

it.effect(
  "a message queued behind a turn shows as saving while it dispatches, and a failure rolls it back",
  () => {
    const refused = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        isRunning: true,
      });
      yield* play.mounted(MountPromptEditor, edited("Then the docs"));
      // Mod-click on Steer queues the message behind the running turn instead.
      yield* play.fire(HtmlLocator.role("button", { name: "Steer message" }), "click", {
        meta: true,
        ctrl: false,
      });
      assert.deepStrictEqual(yield* queuedRows, [{ text: "Then the docs", held: false }]);
      yield* Deferred.succeed(refused, undefined);
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      assert.deepStrictEqual(yield* queuedRows, []);
    }).pipe(
      Effect.provide(
        playComposer({
          dispatch: (command) =>
            Deferred.await(refused).pipe(
              Effect.andThen(
                Effect.fail(
                  new OrchestrationV2DispatchCommandError({
                    commandId: command.commandId,
                    commandType: command.type,
                    message: "offline",
                  }),
                ),
              ),
            ),
        }),
      ),
    );
  },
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
          dispatch: (command) =>
            Deferred.await(refused).pipe(
              Effect.andThen(
                Effect.fail(
                  new OrchestrationV2DispatchCommandError({
                    commandId: command.commandId,
                    commandType: command.type,
                    message: "offline",
                  }),
                ),
              ),
            ),
        }),
      ),
    );
  },
);

it.effect("disconnecting a machine that stayed unreachable hides its threads and goes home", () =>
  Effect.gen(function* () {
    const laptop = (yield* PlayServers).byId.get(LAPTOP)!;
    const router = yield* Router.Router;
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      environmentId: LAPTOP,
    });
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    laptop.host.endpointBehavior().failSocketOpen = true;
    laptop.host.dropSockets();
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    yield* TestClock.adjust("20 seconds");
    yield* play.click(HtmlLocator.role("button", { name: "Disconnect server" }));
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    assert.strictEqual(router.location().url, "/");
  }).pipe(
    Effect.provide(
      composerApp({
        url: "/threads/thread-1",
        saved: [{ environmentId: LAPTOP, label: "Laptop" }],
      }),
    ),
  ),
);

it.effect("a picture sent without text goes as apps/web sends it: a prompt and its record", () =>
  Effect.gen(function* () {
    const server = (yield* PlayServers).primary;
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.click(HtmlLocator.role("button", { name: "Attach files" }));
    yield* TestFiles.choose([pngFile("Screenshot.png")]);
    yield* TestClock.adjust("1 second");
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    const [sent] = server.messages();
    assert.strictEqual(sent?.text, ATTACHMENT_ONLY_BOOTSTRAP_PROMPT);
    // The picture has no chip in the text, yet its record goes, as apps/web's buildMessageContext.
    assert.deepStrictEqual(
      sent?.context?.records.map((record) => record.kind),
      ["image"],
    );
  }).pipe(Effect.provide(Layer.merge(playComposer(), TestFiles.layer))),
);

const BUILD_FAILURE = terminalContextRecord({
  id: "selection-1",
  terminalId: "default",
  terminalLabel: "Terminal 1",
  lineStart: 3,
  lineEnd: 4,
  text: "npm ERR! missing script: lint",
});

it.effect("a reloaded draft still holds the terminal excerpt and thread its chips cite", () =>
  Effect.gen(function* () {
    const threads = [
      thread({ id: "thread-1", projectId: "proj-1" }),
      thread({ id: "thread-notes", projectId: "proj-1", title: "Release notes" }),
    ];
    const stored = yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      const inbox = yield* PreviewComposerInbox;
      yield* inbox.deliverTerminal(ThreadId.make("thread-1"), BUILD_FAILURE);
      yield* play.drop(surface, {
        data: {
          [THREAD_DRAG_TYPE]: threadKey({
            environmentId: PRIMARY_ENVIRONMENT_ID,
            threadId: ThreadId.make("thread-notes"),
          }),
        },
      });
      yield* TestClock.adjust("300 millis");
      return yield* storedLocally;
    }).pipe(Effect.scoped, Effect.provide(playComposer({ threads })));
    yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited(`${yield* editorValue}see`));
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      const [sent] = (yield* PlayServers).primary.messages();
      assert.sameMembers(sent?.context?.records.map((record) => record.kind) ?? [], [
        "terminal",
        "thread",
      ]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        composerApp({ url: "/threads/thread-1", storage: stored, primary: { threads } }),
      ),
    );
  }),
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
    const [sent] = (yield* PlayServers).primary.messages();
    assert.deepStrictEqual(sent?.context?.records, [BUILD_FAILURE]);
  }).pipe(Effect.provide(playComposer())),
);

it.effect("a picked model starts with the traits last chosen for it, as apps/web", () => {
  const mini = {
    slug: "gpt-5-mini",
    name: "GPT-5 mini",
    isCustom: false,
    capabilities: CODEX_ENCODED.models[0]!.capabilities,
  };
  const withMini = [
    ...modelOptions,
    {
      provider: ProviderInstanceId.make("codex"),
      providerLabel: "Codex",
      model: "gpt-5-mini",
      modelLabel: "GPT-5 mini",
    },
  ];
  return Effect.gen(function* () {
    // Choosing a trait on GPT-5 remembers it for GPT-5.
    const onGpt5 = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      modelOptions: withMini,
    });
    yield* onGpt5.click(HtmlLocator.role("button", { name: /^GPT-5/ }));
    yield* onGpt5.click(Locator.text("High"));
    // A composer on another model that picks GPT-5 starts it with that trait.
    const onMini = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      model: "gpt-5-mini",
      modelOptions: withMini,
    });
    yield* onMini.click(Locator.attr("data-chat-provider-model-picker", "true"));
    yield* onMini.type(HtmlLocator.label("Search models"), "gpt-5 ");
    yield* onMini.keydown(HtmlLocator.label("Search models"), "Enter");
    assert.deepStrictEqual(
      onMini.root.emitted.filter((event) => event._tag === "SelectedModel"),
      [
        ComposerEvents.SelectedModel({
          provider: ProviderInstanceId.make("codex"),
          model: "gpt-5",
          options: [{ id: "reasoningEffort", value: "high" }],
        }),
      ],
    );
  }).pipe(
    Effect.provide(
      composerApp({
        url: "/threads/thread-1",
        primary: {
          serverConfig: {
            providers: [
              replay,
              provider({ ...CODEX_ENCODED, models: [...CODEX_ENCODED.models, mini] }),
            ],
          },
        },
      }),
    ),
  );
});
