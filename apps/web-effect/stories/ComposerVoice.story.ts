import { CloudSpeechError } from "@t3tools/contracts/speech";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { DESKTOP_WINDOW } from "../testkit/FakeDesktop.ts";
import * as Component from "effect/ui/Component";
import * as Router from "effect/ui/Router";
import * as Html from "effect/ui/html/Html";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestFiles from "effect/ui/html/testing/TestFiles";
import * as TestMediaQueries from "effect/ui/html/testing/TestMediaQueries";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { Composer } from "../src/components/Composer.ts";
import { VoiceOwnerIndicator } from "../src/components/composer/VoiceOwnerIndicator.ts";

import { MountPromptEditor } from "../src/components/composer/promptEditor/PromptEditor.ts";
import { PreviewComposerInbox } from "../src/components/preview/PreviewComposerInbox.ts";
import * as ComposerApi from "../src/services/ComposerApi.ts";
import { Toast } from "../src/ui/index.ts";
import { Toaster, ToasterRelay } from "../src/ui/Toaster.ts";
import { Confirmations } from "../src/ui/Confirmations.ts";
import { QUIET_NO_SPEECH_MS } from "../src/components/composer/ComposerVoice.ts";
import * as SettingsCoreApi from "../src/services/SettingsCoreApi.ts";
import { I18n } from "../src/i18n/I18n.ts";
import { PlayServers, PRIMARY_ENVIRONMENT_ID } from "../testkit/PlayApp.ts";
import * as FakeMicrophone from "../testkit/FakeMicrophone.ts";
import { FakeUnavailable } from "../testkit/FakeServer.ts";

import {
  HostedComposer,
  answerQuote,
  chooseEnvironmentVoice,
  commentMic,
  composerApp,
  edited,
  editorDisabled,
  editorValue,
  expectDraft,
  playComposer,
  playComposerHearingAudio,
  recordRawAudio,
  shownToast,
  sentMessages,
  speak,
  nextEditReport,
  submitRequested,
  threadComposerProps,
} from "../testkit/ComposerHost.ts";

const dictationLevel = Locator.attr("data-chat-composer-dictation-level", "true");
const dictationPill = Locator.attr("data-chat-composer-dictation-pill", "true");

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

const startVoice = HtmlLocator.role("button", { name: "Start voice input" });
const voiceSetup = Locator.text("Set up voice input", { exact: false });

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
    assert.lengthOf(yield* sentMessages, 0);
    // A hardware Enter, whose key code is set, still sends there.
    yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
    yield* play.mounted(MountPromptEditor, submitRequested(1, "Ship"));
    assert.deepStrictEqual(
      (yield* sentMessages).map((message) => message.text),
      ["Ship"],
    );
  }).pipe(Effect.provide(Layer.merge(playComposer(), TestMediaQueries.layer))),
);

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
      yield* play.expect(Locator.text("Cleaning up…", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Skip" }));
      yield* expectDraft(play, "hello world");
      yield* play.expect(dictationPill).toBeAbsent();
    }).pipe(
      // Cleanup never answers, so only Skip can finish the dictation.
      Effect.provide(playComposer({ voice: { cleanUp: () => Effect.never } })),
    ),
);

it.effect(
  "the dictation shortcut starts nothing behind a dialog but still stops a running dictation, as apps/web",
  () =>
    Effect.gen(function* () {
      yield* chooseEnvironmentVoice;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.press("d", { meta: true, shift: true, modal: true });
      yield* play.expectIgnored();
      yield* play.expect(HtmlLocator.role("button", { name: "Start voice input" })).toExist();

      yield* play.click(HtmlLocator.role("button", { name: "Start voice input" }));
      yield* speak;
      yield* play.press("d", { meta: true, shift: true, modal: true });
      yield* expectDraft(play, "hello world");
      yield* play.expect(HtmlLocator.role("button", { name: "Stop voice input" })).toBeAbsent();
    }).pipe(Effect.provide(playComposer())),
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

it.effect(
  "a mic that disconnects mid-recording fails the dictation instead of recording silence, here and in the indicator once the page left, as apps/web [#60513]",
  () =>
    Effect.gen(function* () {
      yield* chooseEnvironmentVoice;
      const mic = yield* FakeMicrophone.FakeMicrophone;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.click(startVoice);
      yield* play.expect(HtmlLocator.role("button", { name: "Stop voice input" })).toExist();
      mic.interrupt("microphone-disconnected");
      yield* play.expect(Locator.text("Mic disconnected", { exact: false })).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Stop voice input" })).toBeAbsent();
      assert.lengthOf((yield* PlayServers).primary.voice.transcriptions, 0);

      // With its composer gone, the indicator is what hears the microphone fail.
      const indicator = Locator.attr("data-voice-owner-indicator", "");
      const draft = yield* HtmlPlay.make(DraftComposerPage, { shown: true });
      yield* draft.click(startVoice);
      yield* draft.expect(HtmlLocator.role("button", { name: "Stop voice input" })).toExist();
      draft.root.setProps({ shown: false });
      yield* draft.expect(indicator).toExist();
      mic.interrupt("microphone-disconnected");
      yield* draft
        .expect(Locator.inside(indicator, Locator.text("Mic disconnected", { exact: false })))
        .toExist();
      yield* draft
        .expect(Locator.inside(indicator, HtmlLocator.role("button", { name: "Stop voice input" })))
        .toBeAbsent();
    }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "dictation over part of the draft replaces that part, and over all of it adds after it, as apps/web [#60867]",
  () =>
    Effect.gen(function* () {
      yield* chooseEnvironmentVoice;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited("Fix the bug now"));
      yield* play.mounted(MountPromptEditor, {
        _tag: "Edited",
        seq: nextEditReport(),
        value: "Fix the bug now",
        cursor: 4,
        selectionEnd: 11,
        textChanged: false,
      });
      yield* play.click(startVoice);
      yield* speak;
      yield* play.click(HtmlLocator.role("button", { name: "Stop voice input" }));
      yield* expectDraft(play, "Fix hello world now");

      // A select-all is usually left over from copying the draft, so the transcript follows it.
      yield* play.mounted(MountPromptEditor, {
        _tag: "Edited",
        seq: nextEditReport(),
        value: "Fix hello world now",
        cursor: 0,
        selectionEnd: 19,
        textChanged: false,
      });
      yield* play.click(startVoice);
      yield* speak;
      yield* play.click(HtmlLocator.role("button", { name: "Stop voice input" }));
      yield* expectDraft(play, "Fix hello world now hello world");
    }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "dictating after Select All keeps a draft led by a heading, and after a bare list marker leaves its space, as apps/web (#60865)",
  () =>
    Effect.gen(function* () {
      yield* chooseEnvironmentVoice;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited("# Plan"));
      // Native Select All spans the editable text, so its offsets skip the heading's `# `.
      yield* play.mounted(MountPromptEditor, {
        _tag: "Edited",
        seq: nextEditReport(),
        value: "# Plan",
        cursor: 2,
        selectionEnd: 6,
        selectsAll: true,
        textChanged: false,
      });
      yield* play.click(startVoice);
      yield* speak;
      yield* play.click(HtmlLocator.role("button", { name: "Stop voice input" }));
      yield* expectDraft(play, "# Plan hello world");

      // A marker with nothing after it would join the transcript into one word.
      yield* play.mounted(MountPromptEditor, edited("# Plan hello world\n-"));
      yield* play.click(startVoice);
      yield* speak;
      yield* play.click(HtmlLocator.role("button", { name: "Stop voice input" }));
      yield* expectDraft(play, "# Plan hello world\n- hello world");
    }).pipe(Effect.provide(playComposer())),
);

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
      yield* play.expect(Locator.text("Transcript cleanup failed", { exact: false })).toExist();
      yield* play.expect(indicator).toBeAbsent();
      const stored = yield* api.loadDraft("draft:draft-1");
      assert.strictEqual(Option.getOrNull(stored)?.text, "hello world");
    }).pipe(
      Effect.provide(
        playComposer({ voice: { cleanUp: () => Effect.fail(new FakeUnavailable()) } }),
      ),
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

    yield* play.expect(Locator.text("Transcription failed", { exact: false })).toExist();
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
    yield* play.expect(Locator.text("Transcription failed", { exact: false })).toBeAbsent();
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
    yield* play.expect(Locator.text("Mic blocked", { exact: false })).toExist();
    assert.strictEqual(microphone.opened(), 0);
    yield* play.click(HtmlLocator.role("button", { name: "Record again" }));
    yield* play.expect(HtmlLocator.role("button", { name: "Stop voice input" })).toExist();
    assert.strictEqual(microphone.opened(), 1);
    yield* play.expect(Locator.text("Mic blocked", { exact: false })).toBeAbsent();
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
    yield* play.expect(Locator.text("No mic found", { exact: false })).toExist();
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
    yield* play.expect(Locator.text("Set up voice input", { exact: false })).toBeAbsent();
    assert.strictEqual(server.voice.statusReads.length, 0);
    assert.strictEqual(server.voice.cloudKeyReads.length, 1);
    assert.deepStrictEqual(
      server.voice.transcriptions.map((transcription) => transcription.cloudProvider),
      ["openai"],
    );

    // Choosing another destination mid-recording drops audio still meant for OpenAI.
    yield* play.click(HtmlLocator.role("button", { name: "Start voice input" }));
    yield* speak;
    yield* chooseEnvironmentVoice;
    yield* play.click(HtmlLocator.role("button", { name: "Stop voice input" }));
    assert.deepStrictEqual(
      server.voice.transcriptions.map((transcription) => transcription.cloudProvider),
      ["openai"],
    );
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
      const mic = HtmlLocator.role("button", { name: "Start voice input" });
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      yield* play.expect(mic).toBeAbsent();
      // Choosing where audio goes is what brings the mic.
      yield* chooseEnvironmentVoice;
      yield* play.expect(mic).toExist();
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
        .expect(Locator.text("That microphone is unplugged. Pick another one.", { exact: false }))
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

it.effect(
  "the mic stays while the chosen environment is offline and a press says so without recording, as apps/web [#69319]",
  () =>
    Effect.gen(function* () {
      yield* chooseEnvironmentVoice;
      const { host } = (yield* PlayServers).primary;
      const microphone = yield* FakeMicrophone.FakeMicrophone;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      const mic = HtmlLocator.role("button", { name: "Start voice input" });
      yield* play.expect(mic).toExist();

      // The environment drops while the choice stays: nothing would hear the audio, but a mic
      // that vanished with its machine left no way to learn why.
      host.endpointBehavior().failSocketOpen = true;
      host.dropSockets();
      yield* play
        .expect(HtmlLocator.role("button", { name: "Environment disconnected" }))
        .toExist();
      yield* play.click(mic);
      yield* play
        .expect(Locator.inside(shownToast, Locator.text("is not connected.", { exact: false })))
        .toExist();
      assert.strictEqual(microphone.opened(), 0);
      yield* play.expect(HtmlLocator.role("button", { name: "Stop voice input" })).toBeAbsent();
      host.endpointBehavior().failSocketOpen = false;
      yield* TestClock.adjust("1 minute");
      yield* play.expect(mic).toExist();
    }).pipe(Effect.provide(playComposer())),
);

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

// The page's own server is this computer's when the page is on a loopback address, or in the desktop app.
it.effect.each([
  { where: "a loopback page", origin: "http://127.0.0.1:3773", desktop: false },
  { where: "the desktop app", origin: undefined, desktop: true },
])(
  "on this computer ($where) a missing model downloads beside the mic, and a failed download opens setup, as apps/web",
  ({ origin, desktop }) => {
    const download = Deferred.makeUnsafe<void, FakeUnavailable>();
    return Effect.gen(function* () {
      yield* chooseEnvironmentVoice;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.click(startVoice);
      yield* play.expect(Locator.text("Starting…", { exact: false })).toExist();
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
            ...(origin === undefined ? {} : { origin }),
            voice: { model: "missing", download: () => Deferred.await(download) },
          },
          ...(desktop
            ? {
                desktop: {
                  ...DESKTOP_WINDOW,
                },
              }
            : {}),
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
    yield* play.expect(Locator.text("No speech heard", { exact: false })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Record again" })).toBeAbsent();
    yield* TestClock.adjust(`${QUIET_NO_SPEECH_MS} millis`);
    yield* play.expect(Locator.text("No speech heard", { exact: false })).toBeAbsent();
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
    assert.lengthOf(server.attachments.uploads, 1);
    assert.lengthOf(server.voice.transcriptions, 0);
  }).pipe(Effect.provide(playComposerHearingAudio)),
);

it.effect("a voice note read after its composer left still joins that composer's draft", () =>
  Effect.gen(function* () {
    yield* chooseEnvironmentVoice;
    yield* recordRawAudio;
    const microphone = yield* FakeMicrophone.FakeMicrophone;
    const api = yield* ComposerApi.ComposerApi;
    const release = yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.click(HtmlLocator.role("button", { name: "Record audio" }));
      yield* speak;
      const release = microphone.holdNextStop();
      yield* play.click(HtmlLocator.role("button", { name: "Stop voice input" }));
      return release;
    }).pipe(Effect.scoped);
    // The composer is gone while the recording is read.
    yield* release;
    yield* TestClock.adjust("1 second");
    const saved = Option.getOrNull(yield* api.loadDraft("local\u0000thread-1"));
    assert.match(saved?.text ?? "", /\[Voice\]\(t3-context:/);
    assert.lengthOf(saved?.attachments ?? [], 1);
  }).pipe(Effect.provide(playComposerHearingAudio)),
);

it.effect(
  "the first press on a model that hears audio dictates and says raw audio exists, once",
  () =>
    Effect.gen(function* () {
      yield* chooseEnvironmentVoice;
      const hint = Locator.text(
        "This model accepts audio. You can turn on raw audio in Voice settings.",
        { exact: false },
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

it.effect(
  "a Retry that fails again keeps the recording for the next, which transcribes it once",
  () => {
    let attempts = 0;
    return Effect.gen(function* () {
      yield* chooseEnvironmentVoice;
      const server = (yield* PlayServers).primary;
      const microphone = yield* FakeMicrophone.FakeMicrophone;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      const retry = Locator.and(
        HtmlLocator.role("button", { name: "Retry transcription" }),
        Locator.className("ms-auto"),
      );
      yield* play.click(startVoice);
      yield* speak;
      yield* play.click(HtmlLocator.role("button", { name: "Stop voice input" }));
      yield* play.click(retry);
      // The second failure still holds the audio, so Retry needs no new recording.
      yield* play.expect(Locator.text("Transcription failed", { exact: false })).toExist();
      yield* play.click(retry);
      yield* expectDraft(play, "hello world");
      assert.strictEqual(server.voice.transcriptions.length, 3);
      assert.strictEqual(microphone.opened(), 1);
      // Taken once: nothing is left to transcribe again.
      yield* play.expect(retry).toBeAbsent();
      yield* play.expect(startVoice).toExist();
    }).pipe(
      Effect.provide(
        playComposer({
          voice: {
            transcribe: () =>
              attempts++ < 2 ? Effect.fail(new FakeUnavailable()) : Effect.succeed("hello world"),
          },
        }),
      ),
    );
  },
);

it.effect(
  "dictation records from the first saved microphone that is plugged in, else the default",
  () =>
    Effect.gen(function* () {
      yield* chooseEnvironmentVoice;
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      const microphone = yield* FakeMicrophone.FakeMicrophone;
      yield* core.updateClientSettings({
        voiceMicrophones: [
          { kind: "device", deviceId: "usb-mic-1", label: "USB Mic" },
          { kind: "default" },
        ],
      });
      yield* microphone.setDevices([
        { deviceId: "mic-1", label: "Microphone" },
        { deviceId: "usb-mic-1", label: "USB Mic" },
      ]);
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      const stop = HtmlLocator.role("button", { name: "Stop voice input" });
      yield* play.click(startVoice);
      yield* play.click(stop);
      yield* play.expect(startVoice).toExist();
      // Unplugged, it gives way to the next in the order: the default input.
      yield* microphone.setDevices([{ deviceId: "mic-1", label: "Microphone" }]);
      yield* play.click(startVoice);
      yield* play.click(stop);
      assert.deepStrictEqual(microphone.openedDevices(), ["usb-mic-1", null]);
    }).pipe(Effect.provide(playComposer())),
);

it.effect("samples a resampler pushed past ±1 reach the server clamped, as apps/web", () =>
  Effect.gen(function* () {
    yield* chooseEnvironmentVoice;
    const server = (yield* PlayServers).primary;
    const microphone = yield* FakeMicrophone.FakeMicrophone;
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.click(startVoice);
    microphone.say(Float32Array.from([1.5, -2, 0.25]));
    yield* play.click(HtmlLocator.role("button", { name: "Stop voice input" }));
    yield* expectDraft(play, "hello world");
    const [transcription] = server.voice.transcriptions;
    assert.deepStrictEqual(Array.from(transcription?.samples ?? []), [1, -1, 0.25]);
  }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "a cloud recording goes to the provider's route with the chosen model, and its refusal says why",
  () => {
    let attempts = 0;
    return Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      const server = (yield* PlayServers).primary;
      yield* core.updateDevicePreferences({
        voiceDestination: "cloud",
        voiceEnvironmentId: PRIMARY_ENVIRONMENT_ID,
        voiceCloudProvider: "openrouter",
        voiceCloudModel: "openai/whisper-large-v3",
      });
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.click(startVoice);
      yield* speak;
      yield* play.click(HtmlLocator.role("button", { name: "Stop voice input" }));
      yield* expectDraft(play, "hello world");
      assert.deepStrictEqual(
        server.voice.transcriptions.map(({ cloudProvider, model }) => [cloudProvider, model]),
        [["openrouter", "openai/whisper-large-v3"]],
      );
      // The provider's refusal is what the error pill explains, as apps/web's.
      yield* play.click(startVoice);
      yield* speak;
      yield* play.click(HtmlLocator.role("button", { name: "Stop voice input" }));
      yield* play
        .expect(
          HtmlLocator.role("status", {
            name: "OpenRouter reached a usage limit. Check the account's quota or try again later.",
          }),
        )
        .toHaveText("Transcription failed");
    }).pipe(
      Effect.provide(
        playComposer({
          voice: {
            cloudKeys: { openai: false, xai: false, openrouter: true },
            transcribe: () =>
              attempts++ === 0
                ? Effect.succeed("hello world")
                : Effect.fail(
                    new CloudSpeechError({ provider: "openrouter", reason: "rate-limit" }),
                  ),
          },
        }),
      ),
    );
  },
);

// Cancel has no Retry to offer afterwards, so the kept audio is checked on the service itself.
it.effect("cancel drops a kept recording, so nothing is left to transcribe", () =>
  Effect.gen(function* () {
    const api = yield* ComposerApi.ComposerApi;
    const recording = yield* api.voice.keepRecording(new Uint8Array(8));
    yield* api.voice.cancel;
    assert.isNull(yield* api.voice.takeRecording(recording));
  }).pipe(Effect.provide(playComposer())),
);

it.effect("a kept recording is taken once: a second Retry of it has nothing to transcribe", () =>
  Effect.gen(function* () {
    const api = yield* ComposerApi.ComposerApi;
    const server = (yield* PlayServers).primary;
    const recording = yield* api.voice.keepRecording(
      new Uint8Array(Float32Array.from([0.1, 0.2]).buffer),
    );
    assert.strictEqual(yield* api.voice.retry(recording), "hello world");
    const dropped = yield* Effect.flip(api.voice.retry(recording));
    assert.isUndefined(dropped.recording);
    assert.lengthOf(server.voice.transcriptions, 1);
  }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "a Steer while dictating waits for the transcript and keeps that first choice, as apps/web [#68157]",
  () =>
    Effect.gen(function* () {
      yield* chooseEnvironmentVoice;
      const microphone = yield* FakeMicrophone.FakeMicrophone;
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        isRunning: true,
      });
      yield* play.mounted(MountPromptEditor, edited("Also"));
      yield* play.click(startVoice);
      yield* speak;
      const release = microphone.holdNextStop();
      // Steer stops the recording and waits for its transcript.
      yield* play.click(HtmlLocator.role("button", { name: "Steer message" }));
      assert.lengthOf(yield* sentMessages, 0);
      // The draft it will send stays as it is until then.
      assert.isTrue(yield* editorDisabled);
      // A Queue pressed while it waits doesn't change what the first press chose.
      const mac = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? "");
      yield* play.press(mac ? "Meta" : "Control", mac ? { meta: true } : { ctrl: true });
      yield* play.click(HtmlLocator.role("button", { name: "Queue message" }));
      assert.lengthOf(yield* sentMessages, 0);
      yield* release;
      yield* expectDraft(play, "");
      assert.isFalse(yield* editorDisabled);
      const sent = yield* sentMessages;
      assert.deepStrictEqual(
        sent.map((message) => [message.text, message.deliveryIntent, message.dispatchMode.type]),
        [["Also hello world", "steer", "start_immediately"]],
      );
    }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "a send waiting on the transcript shuts the model picker and drops Attach until it goes, as apps/web",
  () =>
    Effect.gen(function* () {
      yield* chooseEnvironmentVoice;
      const microphone = yield* FakeMicrophone.FakeMicrophone;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      const picker = HtmlLocator.role("button", { name: /^GPT-5/ });
      const attach = HtmlLocator.role("button", { name: "Attach files" });
      yield* play.mounted(MountPromptEditor, edited("Also"));
      yield* play.expect(attach).toExist();
      yield* play.click(startVoice);
      yield* speak;
      yield* play.click(picker);
      yield* play.expect(HtmlLocator.label("Search models")).toExist();
      const release = microphone.holdNextStop();
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      yield* play.expect(HtmlLocator.label("Search models")).toBeAbsent();
      yield* play.expect(attach).toBeAbsent();
      // The picker stays shut while the send waits.
      yield* play.click(picker);
      yield* play.expect(HtmlLocator.label("Search models")).toBeAbsent();
      yield* release;
      yield* expectDraft(play, "");
      yield* play.expect(attach).toExist();
      yield* play.expect(HtmlLocator.label("Search models")).toBeAbsent();
      assert.deepStrictEqual(
        (yield* sentMessages).map((message) => message.text),
        ["Also hello world"],
      );
    }).pipe(Effect.provide(Layer.merge(playComposer(), TestFiles.layer))),
);
