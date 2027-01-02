import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ScopedThreadRef } from "@t3tools/contracts/environment";
import { textDirection } from "@t3tools/shared/textDirection";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Router from "effect/ui/Router";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { AppRoute, DraftId } from "../../routes.ts";
import * as AttachmentUploads from "../../services/AttachmentUploads.ts";
import * as ComposerApi from "../../services/ComposerApi.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import { Button, Spinner, Tooltip } from "../../ui/index.ts";
import { Toaster } from "../../ui/Toaster.ts";
import {
  attachmentReference,
  citationAt,
  withCitationComment,
} from "../../domain/composer/composerLogic.ts";
import type { AppleSpeechError } from "../desktop/speech/appleSpeech.ts";
import {
  cleansUp,
  cleanUpTranscript,
  finishDictation,
  interruptedVoiceError,
  retryDictation,
  voiceErrorOf,
} from "../desktop/speech/dictation.ts";
import {
  MountOwnerVoiceLevel,
  VOICE_LEVEL_PILL_METER,
  VOICE_LEVEL_PILL_SURFACE,
  QUIET_NO_SPEECH_MS,
  stopGlyph,
  VoiceErrorPill,
  voiceStatus,
} from "./ComposerVoice.ts";
import { VoiceTarget } from "./composerState.ts";
import { addQuestionTranscript, readQuestionAnswer } from "./questionDrafts.ts";
import { VoiceOwner, VoiceOwners, type VoiceOwnersService } from "./voiceOwners.ts";
import { recordingFile } from "./voiceRawAudio.ts";
import { saveVoiceRecording } from "../../lib/voiceRecordingStore.ts";

const VoiceOwnerIndicatorMessage = UiSchema.TaggedEnum({
  ChangedOwner: { owner: Schema.NullOr(VoiceOwner) },
  PressedOpen: {},
  PressedStop: {},
  PressedSkip: {},
  PressedRetry: {},
  PressedDismiss: {},
  StartedDetachedCleanUp: { key: Schema.String, transcript: Schema.String, target: VoiceTarget },
  InterruptedDetachedVoice: {
    code: Schema.Literals(["microphone-disconnected", "microphone-failed"]),
  },
});

/** A transcript added to a field of a stored draft; null when that field is gone. */
const withTranscript = (
  draft: string,
  target: Exclude<VoiceTarget, { readonly _tag: "Question" }>,
  text: string,
) => {
  const after = (field: string) => (field.length > 0 && !/\s$/.test(field) ? " " : "");
  if (target._tag === "Prompt") return `${draft}${after(draft)}${text}`;
  const comment = citationAt(draft, target.start)?.citation.comment ?? "";
  return (
    withCitationComment(draft, target.start, `${comment}${after(comment)}${text}`)?.text ?? null
  );
};

/**
 * The stored text of the field a detached dictation is for, which its cleanup reads as context,
 * as apps/web's session reads the persistent draft; null when that field is gone.
 */
const storedField = Effect.fn("VoiceOwnerIndicator.storedField")(function* (
  api: ComposerApi.ComposerApi["Service"],
  key: string,
  target: VoiceTarget,
) {
  if (target._tag === "Question") {
    return yield* readQuestionAnswer(key, target.requestId, target.questionId);
  }
  const draft = Option.getOrNull(yield* api.loadDraft(key))?.text ?? "";
  return target._tag === "Prompt"
    ? draft
    : (citationAt(draft, target.start)?.citation.comment ?? null);
});

/** Adds a detached dictation's transcript to the stored field it was for. */
const storeTranscript = Effect.fn("VoiceOwnerIndicator.storeTranscript")(function* (
  api: ComposerApi.ComposerApi["Service"],
  key: string,
  target: VoiceTarget,
  text: string,
) {
  if (target._tag === "Question") {
    yield* addQuestionTranscript(key, target.requestId, target.questionId, text);
    return;
  }
  const saved = Option.getOrNull(yield* api.loadDraft(key));
  const next = withTranscript(saved?.text ?? "", target, text);
  if (next !== null) yield* api.saveDraft(key, { ...(saved ?? { attachments: [] }), text: next });
});

/**
 * A detached dictation's transcript joins its draft: through the draft's composer when it is
 * back on screen, otherwise into the stored draft, as apps/web's session commits it.
 */
const deliverDetached = Effect.fn("VoiceOwnerIndicator.deliverDetached")(function* (
  owners: VoiceOwnersService,
  api: ComposerApi.ComposerApi["Service"],
  key: string,
  target: VoiceTarget,
  text: string,
) {
  if (!(yield* owners.deliver(key, text, target))) yield* storeTranscript(api, key, target, text);
  yield* owners.endDetached(key);
});

/** What follows a detached dictation's transcription, as in its composer: silence, cleanup or the draft. */
const afterTranscription = Effect.fn("VoiceOwnerIndicator.afterTranscription")(function* (
  owners: VoiceOwnersService,
  api: ComposerApi.ComposerApi["Service"],
  core: SettingsCoreApi.SettingsCoreApi["Service"],
  key: string,
  target: VoiceTarget,
  transcribed: Effect.Effect<string, ComposerApi.VoiceCaptureError | AppleSpeechError>,
) {
  const text = yield* transcribed.pipe(
    Effect.catch((error) =>
      Effect.as(owners.updateDetached(key, { voice: "failed", error: voiceErrorOf(error) }), null),
    ),
  );
  if (text === null) return Component.noop;
  // Silence is not a failure: its note clears itself, as the composer's does.
  if (text.trim().length === 0) {
    yield* owners.updateDetached(key, {
      voice: "failed",
      error: { message: msg("No speech was detected."), code: "no-speech", recording: null },
    });
    yield* Effect.sleep(QUIET_NO_SPEECH_MS);
    yield* owners.endDetached(key);
    return Component.noop;
  }
  if (yield* cleansUp(core, text)) {
    yield* owners.updateDetached(key, { voice: "cleaning", error: null, transcript: text });
    return VoiceOwnerIndicatorMessage.StartedDetachedCleanUp({ key, transcript: text, target });
  }
  yield* deliverDetached(owners, api, key, target, text);
  return Component.noop;
});

/** A failed cleanup adds the transcript as it was and says so, as the composer's does. */
const afterCleanUp = Effect.fn("VoiceOwnerIndicator.afterCleanUp")(function* (
  owners: VoiceOwnersService,
  api: ComposerApi.ComposerApi["Service"],
  toaster: Toaster["Service"],
  args: { readonly key: string; readonly target: VoiceTarget; readonly transcript: string },
  locale: string,
  cleaned: Effect.Effect<string, ComposerApi.VoiceCaptureError | AppleSpeechError>,
) {
  const text = yield* Effect.option(cleaned);
  yield* deliverDetached(
    owners,
    api,
    args.key,
    args.target,
    Option.getOrElse(text, () => args.transcript),
  );
  if (Option.isNone(text)) {
    const m = messagesFor(locale);
    yield* toaster.add({
      id: "composer-voice-cleanup",
      type: "warning",
      title: m(msg("Transcript cleanup failed")),
      description: m(msg("The original transcript was added.")),
    });
  }
  return Component.noop;
});

const DetachedArgs = { key: Schema.String, target: VoiceTarget };

/** Stops, or retries, the detached dictation of `key`, as its composer's Stop would. */
class FinishDetachedVoice extends Command.Service<FinishDetachedVoice>()(
  "t3/VoiceOwnerIndicator/FinishDetachedVoice",
  {
    args: { ...DetachedArgs, recording: Schema.NullOr(Schema.String) },
    success: Schema.Union([VoiceOwnerIndicatorMessage, Component.Noop]),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const owners = yield* VoiceOwners;
      const api = yield* ComposerApi.ComposerApi;
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      const registry = yield* AtomRegistry.AtomRegistry;
      return ({ key, target, recording }) =>
        Effect.andThen(
          owners.updateDetached(key, { voice: "transcribing", error: null }),
          afterTranscription(
            owners,
            api,
            core,
            key,
            target,
            recording === null ? finishDictation(api, core) : retryDictation(api, core, recording),
          ),
        ).pipe(Effect.provideService(AtomRegistry.AtomRegistry, registry));
    }),
  );
}

/**
 * apps/web's attachStoredVoiceRecording: a finished raw recording joins draft `key` through its
 * composer when one is mounted, else uploaded and added to the stored draft.
 */
export const attachRecordingToDraft = Effect.fn("VoiceOwners.attachRecordingToDraft")(function* (
  owners: VoiceOwnersService,
  api: ComposerApi.ComposerApi["Service"],
  uploads: AttachmentUploads.AttachmentUploads["Service"],
  key: string,
  environmentId: EnvironmentId,
  file: File,
) {
  if (yield* owners.deliverRecording(key, file)) return;
  yield* uploads.start({
    id: file.name,
    owner: key,
    environmentId,
    type: "file",
    name: file.name,
    mimeType: file.type,
    file,
  });
  const landed = yield* uploads.await(file.name);
  const attachment = {
    type: "file" as const,
    id: ChatAttachmentId.make(landed.id),
    name: landed.name,
    mimeType: landed.mimeType,
    sizeBytes: landed.sizeBytes,
    environmentId,
  };
  const saved = Option.getOrNull(yield* api.loadDraft(key));
  const text = saved?.text ?? "";
  const reference = attachmentReference(attachment);
  yield* api.saveDraft(key, {
    ...(saved ?? { attachments: [] }),
    text: text.length === 0 || /\s$/.test(text) ? `${text}${reference}` : `${text} ${reference}`,
    attachments: [...(saved?.attachments ?? []), attachment],
  });
});

/**
 * Stops the detached raw recording of `key` and attaches it to its draft, as apps/web's session
 * keeps the recording tied to the draft: through the draft's composer when it is back, otherwise
 * uploaded and added to the stored draft. It is never transcribed.
 */
class FinishDetachedRawVoice extends Command.Service<FinishDetachedRawVoice>()(
  "t3/VoiceOwnerIndicator/FinishDetachedRawVoice",
  { args: { key: Schema.String, environmentId: EnvironmentId }, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const owners = yield* VoiceOwners;
      const api = yield* ComposerApi.ComposerApi;
      const uploads = yield* AttachmentUploads.AttachmentUploads;
      return ({ key, environmentId }) =>
        Effect.gen(function* () {
          yield* owners.updateDetached(key, { voice: "transcribing", error: null });
          const pcm = yield* api.voice.stopRecording;
          if (pcm === null) return yield* owners.endDetached(key);
          const file = recordingFile(pcm, yield* Clock.currentTimeMillis);
          yield* Effect.sync(() => saveVoiceRecording(file));
          yield* attachRecordingToDraft(owners, api, uploads, key, environmentId, file);
          yield* owners.endDetached(key);
        }).pipe(
          // There is no transcription to retry; the pill only dismisses.
          Effect.catch(() =>
            owners.updateDetached(key, {
              voice: "failed",
              error: { message: msg("Upload failed"), code: null, recording: null },
            }),
          ),
          Effect.as(Component.noop),
        );
    }),
  );
}

class CleanUpDetachedVoice extends Command.Service<CleanUpDetachedVoice>()(
  "t3/VoiceOwnerIndicator/CleanUpDetachedVoice",
  {
    args: { ...DetachedArgs, transcript: Schema.String, locale: Schema.String },
    success: Component.Noop,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const owners = yield* VoiceOwners;
      const api = yield* ComposerApi.ComposerApi;
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      const toaster = yield* Toaster;
      const registry = yield* AtomRegistry.AtomRegistry;
      return ({ locale, ...args }) =>
        Effect.gen(function* () {
          const field = (yield* storedField(api, args.key, args.target)) ?? "";
          return yield* afterCleanUp(
            owners,
            api,
            toaster,
            args,
            locale,
            cleanUpTranscript(api, core, args.transcript, {
              text: field,
              selection: { start: field.length, end: field.length },
            }),
          );
        }).pipe(Effect.provideService(AtomRegistry.AtomRegistry, registry));
    }),
  );
}

/**
 * apps/web keeps transcription apart from the editor: a transcription or cleanup still under way
 * when its composer left finishes here, into the field it was for.
 */
class AdoptDetachedJob extends Command.Service<AdoptDetachedJob>()(
  "t3/VoiceOwnerIndicator/AdoptDetachedJob",
  {
    args: {
      ...DetachedArgs,
      transcript: Schema.NullOr(Schema.String),
      locale: Schema.String,
    },
    success: Schema.Union([VoiceOwnerIndicatorMessage, Component.Noop]),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const owners = yield* VoiceOwners;
      const api = yield* ComposerApi.ComposerApi;
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      const toaster = yield* Toaster;
      const registry = yield* AtomRegistry.AtomRegistry;
      return ({ key, target, transcript, locale }) =>
        Effect.gen(function* () {
          const job = yield* owners.takeJob(key);
          if (job === null) return Component.noop;
          // A composer that left between its transcription and its cleanup hands over the text.
          return job.stage === "transcription"
            ? yield* afterTranscription(owners, api, core, key, target, job.text)
            : yield* afterCleanUp(
                owners,
                api,
                toaster,
                { key, target, transcript: transcript ?? "" },
                locale,
                job.text,
              );
        }).pipe(Effect.provideService(AtomRegistry.AtomRegistry, registry));
    }),
  );
}

class DeliverDetachedVoice extends Command.Service<DeliverDetachedVoice>()(
  "t3/VoiceOwnerIndicator/DeliverDetachedVoice",
  { args: { ...DetachedArgs, text: Schema.String }, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const owners = yield* VoiceOwners;
      const api = yield* ComposerApi.ComposerApi;
      const registry = yield* AtomRegistry.AtomRegistry;
      return ({ key, target, text }) =>
        Effect.as(deliverDetached(owners, api, key, target, text), Component.noop).pipe(
          Effect.provideService(AtomRegistry.AtomRegistry, registry),
        );
    }),
  );
}

/** apps/web's interruptRecording for a dictation whose composer left: the take is dropped. */
class InterruptDetachedVoice extends Command.Service<InterruptDetachedVoice>()(
  "t3/VoiceOwnerIndicator/InterruptDetachedVoice",
  {
    args: {
      key: Schema.String,
      code: Schema.Literals(["microphone-disconnected", "microphone-failed"]),
    },
    success: Component.Noop,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const owners = yield* VoiceOwners;
      const api = yield* ComposerApi.ComposerApi;
      return ({ key, code }) =>
        Effect.andThen(
          api.voice.cancel,
          owners.updateDetached(key, { voice: "failed", error: interruptedVoiceError(code) }),
        ).pipe(Effect.as(Component.noop));
    }),
  );
}

class CancelDetachedVoice extends Command.Service<CancelDetachedVoice>()(
  "t3/VoiceOwnerIndicator/CancelDetachedVoice",
  { args: { key: Schema.String }, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const owners = yield* VoiceOwners;
      const api = yield* ComposerApi.ComposerApi;
      return ({ key }) =>
        Effect.andThen(api.voice.cancel, owners.endDetached(key)).pipe(Effect.as(Component.noop));
    }),
  );
}

/**
 * The new-thread page a detached dictation's draft lives on, which the indicator reopens: a draft
 * session by its id, or an unsaved `new:<projectKey>` draft on the new-thread page for its project.
 */
const draftRouteOf = (key: string) => {
  if (key.startsWith("draft:")) {
    return AppRoute.Draft({ params: { draftId: DraftId.make(key.slice("draft:".length)) } });
  }
  if (!key.startsWith("new:")) return null;
  const project = key.slice("new:".length);
  const separator = project.indexOf("\u0000");
  return AppRoute.NewThread({
    search:
      separator < 0
        ? {}
        : {
            env: EnvironmentId.make(project.slice(0, separator)),
            project: ProjectId.make(project.slice(separator + 1)),
          },
  });
};

export const VoiceOwnerIndicatorEvents = UiSchema.TaggedEnum({
  OpenedThread: { thread: ScopedThreadRef },
});

const AskOwner = Command.make(
  "t3/VoiceOwnerIndicator/AskOwner",
  {
    args: { key: Schema.String, request: Schema.Literals(["stop", "cancel", "retry", "skip"]) },
  },
  ({ key, request }) =>
    Effect.gen(function* () {
      const owners = yield* VoiceOwners;
      yield* owners.request(key, request);
      return Component.noop;
    }),
);

/**
 * apps/web's GlobalVoiceInputIndicator: while the draft a dictation records into is off screen,
 * this names it so it can be stopped or returned to.
 */
const VoiceOwnerIndicatorNoDeps = Html.component({
  name: "VoiceOwnerIndicator",
  props: Schema.Struct({}),
  model: Schema.Struct({ owner: Schema.NullOr(VoiceOwner) }),
  message: VoiceOwnerIndicatorMessage,
  events: VoiceOwnerIndicatorEvents,
  reads: { i18n: I18n },
}).make({
  init: () => ({ owner: null }),
  update: {
    ChangedOwner: ($, { owner }) => {
      const previous = $.model.owner;
      const step = $.evolve({ owner: () => owner });
      // The composer left while its transcription or cleanup ran: that work finishes here.
      const left =
        owner !== null &&
        owner.detached &&
        (owner.voice === "transcribing" || owner.voice === "cleaning") &&
        !(previous?.detached === true && previous.key === owner.key);
      return left
        ? step.run(
            AdoptDetachedJob.make({
              key: owner.key,
              target: owner.target,
              transcript: owner.voice === "cleaning" ? owner.transcript : null,
              locale: $.reads.i18n.locale,
            }),
          )
        : step;
    },
    PressedOpen: ($) => {
      const owner = $.model.owner;
      if (owner === null) return $.model;
      if (owner.thread !== null) {
        return $.emit(VoiceOwnerIndicatorEvents.OpenedThread({ thread: owner.thread }));
      }
      const route = draftRouteOf(owner.key);
      return route === null ? $.model : $.run(Router.push(AppRoute, route).pipe(Command.asNoop));
    },
    PressedStop: ($) => {
      const owner = $.model.owner;
      if (owner === null) return $.model;
      if (!owner.detached) return $.run(AskOwner.make({ key: owner.key, request: "stop" }));
      return owner.raw === undefined
        ? $.run(FinishDetachedVoice.make({ key: owner.key, target: owner.target, recording: null }))
        : $.run(
            FinishDetachedRawVoice.make({
              key: owner.key,
              environmentId: owner.raw.environmentId,
            }),
          );
    },
    PressedSkip: ($) => {
      const owner = $.model.owner;
      if (owner === null) return $.model;
      return owner.detached
        ? $.run(
            Command.interrupt(CleanUpDetachedVoice),
            Command.interrupt(AdoptDetachedJob),
            DeliverDetachedVoice.make({
              key: owner.key,
              target: owner.target,
              text: owner.transcript ?? "",
            }),
          )
        : $.run(AskOwner.make({ key: owner.key, request: "skip" }));
    },
    PressedRetry: ($) => {
      const owner = $.model.owner;
      if (owner === null) return $.model;
      if (!owner.detached) return $.run(AskOwner.make({ key: owner.key, request: "retry" }));
      // With its composer gone there is no new recording to start, only a kept one to retry.
      const recording = owner.error?.recording ?? null;
      return recording === null
        ? $.run(CancelDetachedVoice.make({ key: owner.key }))
        : $.run(FinishDetachedVoice.make({ key: owner.key, target: owner.target, recording }));
    },
    PressedDismiss: ($) =>
      $.model.owner === null
        ? $.model
        : $.model.owner.detached
          ? $.run(CancelDetachedVoice.make({ key: $.model.owner.key }))
          : $.run(AskOwner.make({ key: $.model.owner.key, request: "cancel" })),
    StartedDetachedCleanUp: ($, args) =>
      $.run(CleanUpDetachedVoice.make({ ...args, locale: $.reads.i18n.locale })),
    InterruptedDetachedVoice: ($, { code }) => {
      const owner = $.model.owner;
      return owner?.detached === true && owner.voice === "recording"
        ? $.run(InterruptDetachedVoice.make({ key: owner.key, code }))
        : $.model;
    },
  },
  subscriptions: ({ model }) => [
    Subscription.make(
      "voice-owner",
      Stream.unwrap(
        Effect.map(VoiceOwners, (owners) =>
          owners.owner.pipe(
            Stream.map((owner) => VoiceOwnerIndicatorMessage.ChangedOwner({ owner })),
          ),
        ),
      ),
    ),
    // With its composer gone, nothing else hears the microphone fail.
    model.owner?.detached === true &&
      model.owner.voice === "recording" &&
      Subscription.make(
        "detached-voice-interruptions",
        Stream.unwrap(
          Effect.map(ComposerApi.ComposerApi, (api) =>
            api.voice.interruptions.pipe(
              Stream.map((code) => VoiceOwnerIndicatorMessage.InterruptedDetachedVoice({ code })),
            ),
          ),
        ),
      ),
  ],
  view: (h, model) => {
    const owner = model.owner;
    if (
      owner === null ||
      owner.presented ||
      owner.voice === "idle" ||
      owner.voice === "unavailable"
    ) {
      return h.div.attr("hidden", "");
    }
    const m = messagesFor(h.reads.i18n.locale);
    const label = owner.label ?? m(msg("Untitled thread"));
    const recording = owner.voice === "recording";
    const opens = owner.thread !== null || draftRouteOf(owner.key) !== null;
    const stopLabel = m(msg("Stop voice input"));
    return h.div
      .attr("data-voice-owner-indicator", "")
      .class("pointer-events-none fixed inset-x-0 top-3 z-100 flex justify-center px-4")
      .children(
        h.div
          .class(
            VOICE_LEVEL_PILL_SURFACE,
            "pointer-events-auto flex max-w-full items-center gap-1 rounded-full p-0.5 [-webkit-app-region:no-drag]",
            // Drops into place from the top of the window, as the composer's capsule rises.
            "origin-top transition-[opacity,translate,scale] duration-260 ease-out starting:-translate-y-[3px] starting:scale-94 starting:opacity-0 motion-reduce:transition-none",
          )
          .children(
            owner.voice === "failed"
              ? Button(h, {
                  variant: "ghost",
                  size: "sm-pill",
                  disabled: !opens,
                  onPress: VoiceOwnerIndicatorMessage.PressedOpen(),
                })
                  .key("open")
                  .class("min-w-0 shrink")
                  .children(
                    h.span.class("truncate").attr("dir", textDirection(label)).children(label),
                  )
              : // The level is the whole face of the pill, drawn as the composer's but shorter, so
                // it clears the header; the thread it records into is its tooltip.
                Tooltip.Trigger(h, {
                  key: "tooltip-open",
                  label,
                  render: (trigger) =>
                    trigger(
                      Button(h, {
                        variant: "ghost",
                        size: "sm-pill",
                        disabled: !opens,
                        onPress: VoiceOwnerIndicatorMessage.PressedOpen(),
                      })
                        .class("shrink-0")
                        .children(
                          h.span.class("sr-only").children(label),
                          h.div
                            .class(VOICE_LEVEL_PILL_METER, "w-28 text-foreground")
                            .onMount(MountOwnerVoiceLevel({})),
                        ),
                    ),
                }),
            owner.error?.code === "no-speech"
              ? h.span
                  .key("no-speech")
                  .attr("role", "status")
                  .class("px-3 text-sm text-muted-foreground")
                  .children(m(msg("No speech heard")))
              : owner.voice === "failed" && owner.error !== null
                ? VoiceErrorPill(h, {
                    error: owner.error,
                    m,
                    disabled: false,
                    onDismiss: VoiceOwnerIndicatorMessage.PressedDismiss(),
                    onRetry: VoiceOwnerIndicatorMessage.PressedRetry(),
                  })
                : recording
                  ? Tooltip.Trigger(h, {
                      key: "tooltip-stop",
                      label: stopLabel,
                      render: (trigger) =>
                        trigger(
                          Button(h, {
                            variant: "ghost",
                            size: "icon-sm-pill",
                            onPress: VoiceOwnerIndicatorMessage.PressedStop(),
                          })
                            .attr("aria-label", stopLabel)
                            .class("shrink-0")
                            .children(stopGlyph(h)),
                        ),
                    })
                  : h.span
                      .key("status")
                      .attr("role", "status")
                      .attr(
                        "aria-label",
                        // apps/web: a raw recording is saved to its draft, not transcribed.
                        owner.raw !== undefined && owner.voice === "transcribing"
                          ? m(msg("Saving…"))
                          : (voiceStatus(owner.voice, m) ?? undefined),
                      )
                      .class("flex size-8 shrink-0 items-center justify-center sm:size-7")
                      .children(Spinner(h, { size: 14, resolve: m }).attr("aria-hidden", "true")),
            owner.voice === "cleaning" &&
              Button(h, {
                variant: "ghost",
                size: "sm-pill",
                onPress: VoiceOwnerIndicatorMessage.PressedSkip(),
              })
                .key("skip")
                .class("shrink-0")
                .children(m(msg({ context: "verb, skips cleaning up the transcript" })`Skip`)),
          ),
      );
  },
});

export const VoiceOwnerIndicator = VoiceOwnerIndicatorNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      FinishDetachedVoice.layer,
      FinishDetachedRawVoice.layer,
      CleanUpDetachedVoice.layer,
      AdoptDetachedJob.layer,
      DeliverDetachedVoice.layer,
      CancelDetachedVoice.layer,
      InterruptDetachedVoice.layer,
    ),
  ),
);
