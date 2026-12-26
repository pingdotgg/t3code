import { SpeechBenchmarkTier } from "@t3tools/contracts/speech";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import { Mic, X } from "lucide";

import { CoreSpeechModel } from "../../domain/settings/CoreSettingsDomain.ts";
import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as ComposerApi from "../../services/ComposerApi.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import { Button, LucideIcon, Toast } from "../../ui/index.ts";
import { QUIET_NO_SPEECH_MS, QuietNoSpeech, SpeechControls } from "../composer/ComposerVoice.ts";
import {
  dictationAvailable,
  finishDictation,
  PrewarmDictation,
  startDictation,
} from "../desktop/speech/dictation.ts";
import { modelCard } from "./VoiceModelCard.ts";

// apps/web's TranscriptionTest: the selected model's card gets a "Test model" button that records
// through the same dictation path the composer uses, without cleanup, and shows the transcript.

// `silent`: apps/web's useQuietNoSpeech note for a recording that heard nothing.
const Phase = Schema.Literals(["idle", "starting", "recording", "transcribing", "silent"]);

const Preview = Schema.Struct({ committed: Schema.String, tentative: Schema.String });

export const TranscriptionTestProps = Schema.Struct({
  model: CoreSpeechModel,
  comparisonLanguages: Schema.Array(Schema.String),
  recommendation: Schema.optional(Schema.Literals(["recommended", "faster", "accurate"])),
  benchmarkTier: Schema.optional(SpeechBenchmarkTier),
  busy: Schema.Boolean,
  canCancel: Schema.Boolean,
  /** Filtered out of the list: stays mounted, so a test in progress survives a search. */
  hidden: Schema.Boolean,
});

export const TranscriptionTestMessage = UiSchema.TaggedEnum({
  CheckedAvailable: { available: Schema.Boolean },
  PressedTest: {},
  /** The pointer or focus reached Test model, so the model can load before the press. */
  ReachedTest: {},
  StartedRecording: {},
  /** The environment can't transcribe; null when it has no model yet. */
  Unavailable: { reason: Schema.NullOr(Schema.String) },
  FailedVoice: { message: Schema.String },
  ReceivedPreview: { preview: Schema.NullOr(Preview) },
  PressedFinish: {},
  Transcribed: { transcript: Schema.String },
  ElapsedQuietNoSpeech: {},
  PressedCancel: {},
  PressedClose: {},
  Cancelled: {},
  PressedSelect: {},
  PressedDelete: {},
  PressedCancelDownload: {},
});

/** What the model card's own buttons ask of the browser, which owns the catalog. */
export const TranscriptionTestEvents = UiSchema.TaggedEnum({
  PressedSelect: {},
  PressedDelete: {},
  PressedCancelDownload: {},
});

export class CheckDictation extends Command.Service<CheckDictation>()(
  "settings/voice/CheckDictation",
  { success: TranscriptionTestMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      return () =>
        dictationAvailable(core).pipe(
          Effect.map((available) => TranscriptionTestMessage.CheckedAvailable({ available })),
        );
    }),
  );
}

export class StartTest extends Command.Service<StartTest>()("settings/voice/StartTest", {
  success: TranscriptionTestMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      return () =>
        startDictation(api, core, { cleanup: false }).pipe(
          Effect.map((started) =>
            started._tag === "Recording"
              ? TranscriptionTestMessage.StartedRecording()
              : TranscriptionTestMessage.Unavailable({
                  reason: started._tag === "Unavailable" ? started.reason : null,
                }),
          ),
          Effect.catch((error) =>
            Effect.succeed(TranscriptionTestMessage.FailedVoice({ message: error.message })),
          ),
        );
    }),
  );
}

export class FinishTest extends Command.Service<FinishTest>()("settings/voice/FinishTest", {
  success: TranscriptionTestMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      return () =>
        finishDictation(api, core).pipe(
          Effect.map((transcript) => TranscriptionTestMessage.Transcribed({ transcript })),
          Effect.catch((error) =>
            Effect.succeed(TranscriptionTestMessage.FailedVoice({ message: error.message })),
          ),
        );
    }),
  );
}

export class CancelTest extends Command.Service<CancelTest>()("settings/voice/CancelTest", {
  success: TranscriptionTestMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      return () => api.voice.cancel.pipe(Effect.as(TranscriptionTestMessage.Cancelled()));
    }),
  );
}

export const TranscriptionTest = Html.component({
  name: "TranscriptionTest",
  props: TranscriptionTestProps,
  model: Schema.Struct({
    /** Null until the environment says whether it can transcribe. */
    available: Schema.NullOr(Schema.Boolean),
    phase: Phase,
    showTranscript: Schema.Boolean,
    transcript: Schema.NullOr(Schema.String),
    preview: Schema.NullOr(Preview),
    unavailableReason: Schema.NullOr(Schema.String),
  }),
  message: TranscriptionTestMessage,
  events: TranscriptionTestEvents,
  reads: { i18n: I18n },
  // A recording doesn't survive leaving the page.
  restore: false,
})
  .make({
    init: ($) =>
      $.set({
        available: null,
        phase: "idle",
        showTranscript: false,
        transcript: null,
        preview: null,
        unavailableReason: null,
      }).run(CheckDictation.make({})),
    update: {
      CheckedAvailable: ($, { available }) => $.evolve({ available }),
      ReachedTest: ($) => $.run(PrewarmDictation.make({})),
      PressedTest: ($) =>
        $.model.phase !== "idle"
          ? $.model
          : $.evolve({
              phase: "starting",
              showTranscript: true,
              transcript: null,
              preview: null,
              unavailableReason: null,
            }).run(StartTest.make({})),
      StartedRecording: ($) =>
        $.model.phase === "starting" ? $.evolve({ phase: "recording" }) : $.model,
      // As apps/web's useEnvironmentSpeechInput: an environment that can't transcribe is a toast.
      Unavailable: ($, { reason }) =>
        $.evolve({ phase: "idle", unavailableReason: reason }).send(
          Toast.Owner,
          Toast.add({
            id: "transcription-test",
            variant: "error",
            title: messagesFor($.reads.i18n.locale)(msg("Voice input is not available")),
            description: reason ?? undefined,
          }),
        ),
      FailedVoice: ($, { message }) => {
        const m = messagesFor($.reads.i18n.locale);
        return $.evolve({ phase: "idle", preview: null }).send(
          Toast.Owner,
          Toast.add({
            id: "transcription-test",
            variant: "error",
            title: m(msg("Could not start voice input")),
            description: m(message),
          }),
        );
      },
      ReceivedPreview: ($, { preview }) =>
        $.model.phase === "recording" ? $.evolve({ preview }) : $.model,
      PressedFinish: ($) =>
        $.model.phase !== "recording"
          ? $.model
          : $.evolve({ phase: "transcribing" }).run(FinishTest.make({})),
      // Silence is not a failure: a quiet note that clears itself, as apps/web.
      Transcribed: ($, { transcript }) =>
        transcript.trim().length === 0
          ? $.evolve({ phase: "silent", preview: null })
          : $.evolve({ phase: "idle", preview: null, transcript }),
      ElapsedQuietNoSpeech: ($) =>
        $.model.phase === "silent" ? $.evolve({ phase: "idle" }) : $.model,
      PressedCancel: ($) =>
        $.model.phase === "idle" || $.model.phase === "silent"
          ? $.evolve({ phase: "idle" })
          : $.evolve({ phase: "idle", preview: null }).run(CancelTest.make({})),
      PressedClose: ($) =>
        $.evolve({ phase: "idle", preview: null, showTranscript: false, transcript: null }).run(
          ...($.model.phase === "idle" || $.model.phase === "silent" ? [] : [CancelTest.make({})]),
        ),
      Cancelled: ($) => $.model,
      PressedSelect: ($) => $.emit(TranscriptionTestEvents.PressedSelect()),
      PressedDelete: ($) => $.emit(TranscriptionTestEvents.PressedDelete()),
      PressedCancelDownload: ($) => $.emit(TranscriptionTestEvents.PressedCancelDownload()),
    },
    subscriptions: ({ model }) => [
      model.phase === "silent" &&
        Subscription.make(
          "transcription-test-quiet",
          Stream.fromEffect(
            Effect.as(
              Effect.sleep(QUIET_NO_SPEECH_MS),
              TranscriptionTestMessage.ElapsedQuietNoSpeech(),
            ),
          ),
        ),
      model.phase === "recording" &&
        Subscription.make(
          "transcription-test-preview",
          Stream.unwrap(
            Effect.map(ComposerApi.ComposerApi, (api) =>
              api.voice.activity.pipe(
                Stream.map((activity) => activity.preview),
                Stream.changes,
                Stream.map((preview) => TranscriptionTestMessage.ReceivedPreview({ preview })),
              ),
            ),
          ),
        ),
    ],
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const props = h.props;
      const testControls = h.div
        .class(
          "order-last flex min-w-0 max-w-full basis-full items-center gap-1 @min-[28rem]/model:order-none @min-[28rem]/model:basis-auto",
        )
        .children(
          model.phase === "idle"
            ? null
            : model.phase === "silent"
              ? QuietNoSpeech(h, m)
              : // apps/web's ComposerSpeechControls: the mic that becomes Stop, as the composer's.
                SpeechControls(h, {
                  voice: model.phase,
                  error: null,
                  m,
                  shortcut: null,
                  disabled: false,
                  size: "default",
                  onStart: TranscriptionTestMessage.PressedTest(),
                  onStop: TranscriptionTestMessage.PressedFinish(),
                  onCancel: TranscriptionTestMessage.PressedCancel(),
                  onSkip: TranscriptionTestMessage.PressedFinish(),
                }),
          model.available === true
            ? model.phase === "idle"
              ? Button(h, {
                  size: "sm",
                  variant: "outline",
                  onPress: TranscriptionTestMessage.PressedTest(),
                })
                  .on("pointerenter", TranscriptionTestMessage.ReachedTest())
                  .on("focus", TranscriptionTestMessage.ReachedTest())
                  .children(LucideIcon(h, Mic, { size: 16 }), m(msg("Test model")))
              : null
            : h.span
                .class("text-xs text-muted-foreground")
                .children(
                  model.unavailableReason ?? m(msg("Waiting for the environment to connect")),
                ),
        );
      const heard = model.preview !== null || model.transcript !== null;
      const transcriptPanel = model.showTranscript
        ? h.div
            .class(
              "mt-3 flex items-start gap-3 rounded-lg border border-border/60 bg-muted/30 py-1 ps-3 pe-1",
            )
            .children(
              h.div.class("min-w-0 flex-1 py-1.5").children(
                heard
                  ? h.p
                      .attr("role", "status")
                      .attr("aria-label", m(msg("Test transcript")))
                      .class("select-text whitespace-pre-wrap break-words text-sm leading-relaxed")
                      .children(
                        model.preview !== null
                          ? [
                              model.preview.committed,
                              h.span
                                .class("text-muted-foreground")
                                .children(model.preview.tentative),
                            ]
                          : model.transcript || m(msg("No speech recognized. Try again.")),
                      )
                  : h.p
                      .class("text-xs text-muted-foreground")
                      .children(
                        m(
                          msg(
                            "Say a sentence. Cleanup is skipped, so you see exactly what the model heard.",
                          ),
                        ),
                      ),
              ),
              Button(h, {
                size: "icon-sm",
                variant: "ghost-muted",
                onPress: TranscriptionTestMessage.PressedClose(),
              })
                .attr("aria-label", m(msg("Close model test")))
                .children(LucideIcon(h, X, { size: 16 })),
            )
        : null;
      return h.div
        .attr("id", "transcription-test")
        .attr("hidden", props.hidden ? "" : undefined)
        .children(
          modelCard(h, m, h.reads.i18n.locale, {
            model: props.model,
            comparisonLanguages: props.comparisonLanguages,
            recommendation: props.recommendation,
            benchmarkTier: props.benchmarkTier,
            busy: props.busy,
            canCancel: props.canCancel,
            onDownload: TranscriptionTestMessage.PressedSelect(),
            onSelect: TranscriptionTestMessage.PressedSelect(),
            onCancel: TranscriptionTestMessage.PressedCancelDownload(),
            onDelete: TranscriptionTestMessage.PressedDelete(),
            testControls,
            stacked: model.showTranscript,
            children: transcriptPanel,
          }),
        );
    },
  })
  .pipe(
    Component.provide(CheckDictation.layer),
    Component.provide(StartTest.layer),
    Component.provide(PrewarmDictation.layer),
    Component.provide(FinishTest.layer),
    Component.provide(CancelTest.layer),
  );
