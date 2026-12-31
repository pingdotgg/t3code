import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type ClientSettings, DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  type SpeechBenchmarkTier,
  type SpeechTranscriptionOptions,
} from "@t3tools/contracts/speech";
import { resolveSpeechVocabulary } from "@t3tools/shared/speech";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import { msg } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { desktopBridge } from "../../../lib/desktop.ts";
import * as ComposerApi from "../../../services/ComposerApi.ts";
import * as SettingsCoreApi from "../../../services/SettingsCoreApi.ts";
import { microphoneOrder } from "../../../domain/composer/microphones.ts";
import {
  type CoreDevicePreferences,
  DEFAULT_CORE_DEVICE_PREFERENCES,
} from "../../../domain/settings/CoreSettingsDomain.ts";
import type { VoiceError } from "../../composer/composerState.ts";
import { AppleSpeechError, appleSpeechBridge, transcribeWithAppleSpeech } from "./appleSpeech.ts";

/**
 * apps/web's useVoiceTranscriptionDestination: where this device's audio goes, from its consent
 * grant. Nothing is inferred from the draft's environment for a cloud provider.
 */
export type VoiceDestination =
  | { readonly _tag: "Unset" }
  | { readonly _tag: "Off" }
  | { readonly _tag: "Device" }
  | { readonly _tag: "Environment"; readonly environmentId: EnvironmentId }
  | { readonly _tag: "Cloud"; readonly target: ComposerApi.CloudVoiceTarget };

type CloudPreferences = Pick<
  CoreDevicePreferences,
  "voiceDestination" | "voiceEnvironmentId" | "voiceCloudProvider" | "voiceCloudModel"
>;

const sameCloudChoice = (left: CloudPreferences, right: CloudPreferences) =>
  left.voiceDestination === right.voiceDestination &&
  left.voiceEnvironmentId === right.voiceEnvironmentId &&
  left.voiceCloudProvider === right.voiceCloudProvider &&
  left.voiceCloudModel === right.voiceCloudModel;

const devicePreferences = (core: SettingsCoreApi.SettingsCoreApi["Service"]) =>
  Stream.runHead(core.devicePreferences).pipe(
    Effect.map(Option.getOrElse(() => DEFAULT_CORE_DEVICE_PREFERENCES)),
  );

export const voiceDestination = Effect.fn("dictation.destination")(function* (
  core: SettingsCoreApi.SettingsCoreApi["Service"],
): Effect.fn.Return<VoiceDestination> {
  const preferences = yield* devicePreferences(core);
  switch (preferences.voiceDestination) {
    case "unset":
      return { _tag: "Unset" };
    case "off":
      return { _tag: "Off" };
    // Apple Speech is in the macOS desktop app only; elsewhere the choice records nothing.
    case "device":
      return appleSpeechBridge ? { _tag: "Device" } : { _tag: "Off" };
    case "environment":
      return preferences.voiceEnvironmentId === null
        ? { _tag: "Off" }
        : { _tag: "Environment", environmentId: preferences.voiceEnvironmentId };
    case "cloud": {
      const { voiceEnvironmentId: environmentId, voiceCloudProvider: provider } = preferences;
      if (environmentId === null || provider === null) return { _tag: "Off" };
      return {
        _tag: "Cloud",
        target: {
          environmentId,
          provider,
          model: provider === "openrouter" ? preferences.voiceCloudModel : null,
          // apps/web's bindAudioGrant: the recording is bound to the choice that started it.
          stillChosen: devicePreferences(core).pipe(
            Effect.map((current) => sameCloudChoice(current, preferences)),
          ),
        },
      };
    }
  }
});

/** The environment this device transcribes on itself (not through a cloud provider), if any. */
export const localVoiceEnvironment = (core: SettingsCoreApi.SettingsCoreApi["Service"]) =>
  voiceDestination(core).pipe(
    Effect.map((destination) =>
      destination._tag === "Environment" ? destination.environmentId : null,
    ),
  );

/** Whether this device chose Apple Speech, which only the macOS desktop app offers. */
export const dictatesOnDevice = (core: SettingsCoreApi.SettingsCoreApi["Service"]) =>
  voiceDestination(core).pipe(Effect.map((destination) => destination._tag === "Device"));

/**
 * apps/web's `available` for a destination's readiness: Apple Speech on this Mac, or the chosen
 * environment (itself or its cloud provider) once ready. Until a destination is chosen the mic
 * opens Voice settings, which `offerSetup: false` hides instead, for editors whose draft wouldn't
 * survive the navigation.
 */
export const availableFrom = (
  readiness: SettingsCoreApi.CoreVoiceReadiness,
  options: { readonly offerSetup?: boolean } = {},
) => {
  switch (readiness.destination) {
    case "unset":
      return options.offerSetup !== false;
    case "off":
      return false;
    case "device":
      return appleSpeechBridge !== undefined;
    case "environment":
    case "cloud":
      return readiness.ready;
  }
};

/**
 * apps/web's chat composer (`offerSetup: false`): with no destination chosen, the mic shows only
 * when this computer's own environment transcribes, which a first press picks.
 */
export const composerVoiceAvailable = (
  readiness: SettingsCoreApi.CoreVoiceReadiness,
  environments: ReadonlyArray<SettingsCoreApi.CoreVoiceEnvironment>,
) =>
  readiness.destination === "unset"
    ? environments.some((entry) => entry.localDefault)
    : availableFrom(readiness);

/** apps/web's disconnected-destination toast, whose action opens "Transcribe with". */
export const VOICE_DESTINATION_DISCONNECTED_TOAST_ID = "voice-destination-disconnected";

/**
 * apps/web's disconnectedLabel: the chosen environment's name while it is known to be out of
 * reach, for a choice that sends audio there (itself or its cloud provider).
 */
export const disconnectedVoiceLabel = (
  readiness: SettingsCoreApi.CoreVoiceReadiness,
  environments: ReadonlyArray<SettingsCoreApi.CoreVoiceEnvironment>,
) => {
  if (readiness.destination !== "environment" && readiness.destination !== "cloud") return null;
  const entry = environments.find(
    (candidate) => candidate.environmentId === readiness.environmentId,
  );
  return entry?.disconnected === true ? entry.label : null;
};

/** The chosen destination's settled readiness, shared with every other reader. */
export const settledReadiness = (core: SettingsCoreApi.SettingsCoreApi["Service"]) =>
  core.voiceReadiness.pipe(Stream.filter((readiness) => !readiness.pending));

/** `availableFrom` for the choice saved now, once its environment has answered. */
export const dictationAvailable = Effect.fn("dictation.available")(function* (
  core: SettingsCoreApi.SettingsCoreApi["Service"],
  options: { readonly offerSetup?: boolean } = {},
) {
  const preferences = yield* devicePreferences(core);
  const readiness = yield* Stream.runHead(
    settledReadiness(core).pipe(
      Stream.filter(
        (current) =>
          current.destination === preferences.voiceDestination &&
          current.environmentId === preferences.voiceEnvironmentId,
      ),
    ),
  ).pipe(Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.succeedNone }));
  return Option.match(readiness, {
    onNone: () => false,
    onSome: (current) => availableFrom(current, options),
  });
});

const clientSettings = (core: SettingsCoreApi.SettingsCoreApi["Service"]) =>
  Stream.runHead(core.clientSettings).pipe(
    Effect.map(Option.getOrElse((): ClientSettings => DEFAULT_CLIENT_SETTINGS)),
  );

const cleanupEnabled = (core: SettingsCoreApi.SettingsCoreApi["Service"]) =>
  Stream.runHead(core.devicePreferences).pipe(
    Effect.map(
      (preferences) => Option.isSome(preferences) && preferences.value.voiceCleanupEnabled,
    ),
  );

/** apps/web's recording options: the voice settings, with the correction cue only under cleanup. */
const transcriptionOptions = (
  settings: ClientSettings,
  cleanup: boolean,
): SpeechTranscriptionOptions => {
  const cue = cleanup ? settings.speechCorrectionWord : "";
  const { speechCustomWords, speechHints } = resolveSpeechVocabulary({
    personal: settings.speechCustomWords,
    project: [],
    hints: [cue],
  });
  return {
    speechLanguage: settings.speechLanguage,
    speechTranslateToEnglish: settings.speechTranslateToEnglish,
    speechCustomWords,
    ...(speechHints.length > 0 ? { speechHints } : {}),
    speechRemoveFillerWords: settings.speechRemoveFillerWords,
    ...(cue.trim() ? { speechCorrectionWord: cue } : {}),
    speechSilenceFiltering: settings.speechSilenceFiltering,
  };
};

export type DictationStart =
  | { readonly _tag: "Recording" }
  /** No destination chosen yet: apps/web opens Settings → Voice at "Transcribe with". */
  | { readonly _tag: "NeedsDestination" }
  /** Voice input is off on this device; nothing records. */
  | { readonly _tag: "Off" }
  /** The environment has no speech model yet: apps/web offers its setup instead of recording. */
  | {
      readonly _tag: "NeedsModel";
      readonly modelId: string;
      readonly benchmarkTier: SpeechBenchmarkTier;
      /** The environment runs on this computer, so its model downloads beside the mic. */
      readonly clientHost: boolean;
    }
  | { readonly _tag: "Unavailable"; readonly reason: string };

/**
 * apps/web's first mic press with no destination chosen: when this computer's own environment
 * transcribes, the press is the consent and picks it, so the audio stays on this computer.
 */
const grantLocalDestination = Effect.fn("dictation.grantLocalDestination")(function* (
  core: SettingsCoreApi.SettingsCoreApi["Service"],
): Effect.fn.Return<VoiceDestination> {
  // Once each connected environment has said whether it transcribes.
  const environments = Option.getOrElse(
    Option.flatten(
      yield* core.voiceEnvironments.pipe(
        Stream.filter((entries) =>
          entries.every((entry) => !entry.connected || entry.voiceTranscription !== null),
        ),
        Stream.runHead,
        Effect.timeoutOption("2 seconds"),
      ),
    ),
    () => [],
  );
  const local = environments.find((entry) => entry.localDefault);
  if (local === undefined) return { _tag: "Unset" };
  yield* core.updateDevicePreferences({
    voiceDestination: "environment",
    voiceEnvironmentId: local.environmentId,
  });
  return { _tag: "Environment", environmentId: local.environmentId };
});

/**
 * Starts recording where the user chose to transcribe. The environment streams the audio, and
 * reports a live transcript, when it streams natively and Live transcription is on, or when it
 * buffers streams itself.
 */
export const startDictation = Effect.fn("dictation.start")(function* (
  api: ComposerApi.ComposerApi["Service"],
  core: SettingsCoreApi.SettingsCoreApi["Service"],
  /** `cleanup: false` is apps/web's model test: no correction cue, so you see what was heard. */
  options: { readonly cleanup?: boolean } = {},
): Effect.fn.Return<DictationStart, ComposerApi.VoiceCaptureError> {
  const settings = yield* clientSettings(core);
  const microphones = microphoneOrder(settings);
  const chosen = yield* voiceDestination(core);
  const destination = chosen._tag === "Unset" ? yield* grantLocalDestination(core) : chosen;
  switch (destination._tag) {
    case "Unset":
      return { _tag: "NeedsDestination" };
    case "Off":
      return { _tag: "Off" };
    case "Device":
      yield* api.voice.start(microphones);
      return { _tag: "Recording" };
    // apps/web records straight away: no status or model check, and no live stream.
    case "Cloud": {
      const { target } = destination;
      if (target.provider === "openrouter" && target.model === null) {
        return yield* new ComposerApi.VoiceCaptureError({
          stage: "prepare",
          cause: "missing-model",
          reason: msg("Choose an OpenRouter model in Settings → Voice."),
        });
      }
      yield* api.voice.requireCloudKey(target);
      yield* api.voice.start(microphones, {
        transcription: transcriptionOptions(
          settings,
          options.cleanup === false ? false : yield* cleanupEnabled(core),
        ),
        live: false,
        cloud: target,
      });
      return { _tag: "Recording" };
    }
    case "Environment":
      break;
  }
  const { environmentId } = destination;
  const status = yield* api.voice.status(environmentId);
  if (status !== null && !status.supported) {
    return { _tag: "Unavailable", reason: status.reason };
  }
  if (status?.state === "missing-model") {
    const environments = Option.getOrElse(
      Option.flatten(
        yield* core.voiceEnvironments.pipe(
          // Each environment starts unknown until its config arrives, which says if it hears here.
          Stream.filter((entries) =>
            entries.some(
              (entry) => entry.environmentId === environmentId && entry.voiceTranscription !== null,
            ),
          ),
          Stream.runHead,
          Effect.timeoutOption("2 seconds"),
        ),
      ),
      () => [],
    );
    return {
      _tag: "NeedsModel",
      modelId: status.modelId,
      benchmarkTier: status.benchmarkTier,
      clientHost: environments.some(
        (entry) => entry.environmentId === environmentId && entry.localDefault,
      ),
    };
  }
  const live =
    status !== null &&
    (status.supportsStreaming
      ? settings.speechStreaming
      : status.supportsBufferedStreaming === true);
  yield* api.voice.start(microphones, {
    transcription: transcriptionOptions(
      settings,
      options.cleanup === false ? false : yield* cleanupEnabled(core),
    ),
    live,
    environmentId,
  });
  return { _tag: "Recording" };
});

/** apps/web's speech prewarm on mic intent: only an environment's own model loads ahead. */
export class PrewarmDictation extends Command.Service<PrewarmDictation>()("t3/PrewarmDictation", {
  args: {},
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      return () =>
        Effect.gen(function* () {
          const destination = yield* voiceDestination(core);
          if (destination._tag === "Environment") {
            yield* api.voice.prewarm(destination.environmentId);
          }
          return Component.noop;
        });
    }),
  );
}

/**
 * apps/web's raw audio: the microphone records for a model that hears audio, with no transcription
 * destination, model or status check.
 */
export const startRawRecording = Effect.fn("dictation.startRaw")(function* (
  api: ComposerApi.ComposerApi["Service"],
  core: SettingsCoreApi.SettingsCoreApi["Service"],
) {
  yield* api.voice.start(microphoneOrder(yield* clientSettings(core)));
});

/** Ends the recording `startDictation` began and transcribes it where the user chose. */
export const finishDictation = Effect.fn("dictation.finish")(function* (
  api: ComposerApi.ComposerApi["Service"],
  core: SettingsCoreApi.SettingsCoreApi["Service"],
) {
  if (!(yield* dictatesOnDevice(core))) return yield* api.voice.stop;
  const pcm = yield* api.voice.stopRecording;
  if (pcm === null) return "";
  return yield* transcribeOnDevice(api, core, pcm);
});

/** Apple Speech, keeping a recording it failed on for Retry, as the environment path does. */
const transcribeOnDevice = Effect.fn("dictation.transcribeOnDevice")(function* (
  api: ComposerApi.ComposerApi["Service"],
  core: SettingsCoreApi.SettingsCoreApi["Service"],
  pcm: Uint8Array,
) {
  const settings = yield* clientSettings(core);
  return yield* transcribeWithAppleSpeech(pcm, settings.speechLanguage).pipe(
    Effect.catchIf(
      (error) => error.reason === "failed",
      (error) =>
        api.voice
          .keepRecording(pcm)
          .pipe(
            Effect.flatMap((recording) =>
              Effect.fail(
                new AppleSpeechError({ reason: "failed", cause: error.cause, recording }),
              ),
            ),
          ),
    ),
  );
});

/** apps/web's Retry: transcribes the recording a failed transcription kept, where it was heard. */
export const retryDictation = Effect.fn("dictation.retry")(function* (
  api: ComposerApi.ComposerApi["Service"],
  core: SettingsCoreApi.SettingsCoreApi["Service"],
  recording: string,
) {
  if (!(yield* dictatesOnDevice(core))) return yield* api.voice.retry(recording);
  const pcm = yield* api.voice.takeRecording(recording);
  if (pcm === null) return yield* new AppleSpeechError({ reason: "failed" });
  return yield* transcribeOnDevice(api, core, pcm);
});

/** apps/web's cleanupContext: at most 1,024 characters either side of the selection. */
const cleanupContext = (draft: {
  readonly text: string;
  readonly selection: { readonly start: number; readonly end: number };
}) => {
  const limit = 1_024;
  const { text, selection } = draft;
  const start = Math.max(0, Math.min(selection.start, text.length));
  const end = Math.max(start, Math.min(selection.end, text.length));
  const before = text.slice(Math.max(0, start - limit), start);
  const selected = text.slice(start, Math.min(end, start + limit));
  return {
    text: before + selected + text.slice(end, end + limit),
    selection: { start: before.length, end: before.length + selected.length },
  };
};

/**
 * Whether the transcript goes to cleanup: only with the separate cleanup consent, and never an
 * empty one.
 */
export const cleansUp = (core: SettingsCoreApi.SettingsCoreApi["Service"], transcript: string) =>
  transcript.trim().length === 0 ? Effect.succeed(false) : cleanupEnabled(core);

/** apps/web's transcript cleanup on the draft's environment, with the draft around the caret. */
export const cleanUpTranscript = Effect.fn("dictation.cleanUp")(function* (
  api: ComposerApi.ComposerApi["Service"],
  core: SettingsCoreApi.SettingsCoreApi["Service"],
  transcript: string,
  draft: {
    readonly text: string;
    readonly selection: { readonly start: number; readonly end: number };
  },
) {
  const settings = yield* clientSettings(core);
  const cue = settings.speechCorrectionWord;
  const { speechCustomWords } = resolveSpeechVocabulary({
    personal: settings.speechCustomWords,
    project: [],
    hints: [cue],
  });
  return yield* api.voice.cleanUp({
    transcript,
    draft: cleanupContext(draft),
    options: {
      speechCustomWords,
      speechPostProcessingPrompt: settings.speechPostProcessingPrompt,
      ...(cue.trim() ? { speechCorrectionWord: cue } : {}),
    },
  });
});

/** apps/web's preferredSpeechLanguages: the OS's languages first, as the packaged app pins en-US. */
export const preferredSpeechLanguages = () => {
  let system = desktopBridge?.getPreferredSystemLanguages?.() ?? [];
  if (system.length === 0) {
    const locale = desktopBridge?.getSystemLocale?.();
    if (locale) system = [locale];
  }
  return [...system, ...navigator.languages].map((tag) => tag.toLowerCase().split(/[-_]/)[0]!);
};

/**
 * apps/web's controller failures: a failed transcription keeps its recording for Retry, the
 * microphone and start failures offer Record again.
 */
export const voiceErrorOf = (
  error: ComposerApi.VoiceCaptureError | AppleSpeechError,
): VoiceError => {
  const recording = error.recording ?? null;
  if (error._tag === "AppleSpeechError") {
    return {
      message: error.message,
      code:
        error.reason === "failed"
          ? "transcription-failed"
          : error.reason === "unsupported-locale"
            ? "language-unsupported"
            : "unavailable",
      recording,
    };
  }
  switch (error.stage) {
    // A destination to fix in Settings (a missing key or model) has no short label.
    case "prepare":
      return {
        message: error.message,
        code: error.reason === undefined ? "start-failed" : null,
        recording,
      };
    // apps/web's controller: only a refused permission is a blocked microphone.
    case "microphone": {
      const name =
        typeof error.cause === "object" && error.cause !== null && "name" in error.cause
          ? error.cause.name
          : undefined;
      return name === "NotAllowedError"
        ? { message: error.message, code: "microphone-blocked", recording }
        : name === "NotFoundError"
          ? { message: msg("No microphone found."), code: "microphone-missing", recording }
          : { message: msg("Could not start voice recording."), code: "start-failed", recording };
    }
    case "record":
      return { message: error.message, code: "start-failed", recording };
    case "transcribe":
      return { message: error.message, code: "transcription-failed", recording };
    default:
      return { message: error.message, code: null, recording };
  }
};

/** apps/web's interruptRecording: a recording the microphone failed partway is dropped. */
export const interruptedVoiceError = (code: ComposerApi.VoiceInterruption): VoiceError => ({
  message:
    code === "microphone-disconnected"
      ? msg("The microphone disconnected.")
      : msg("Microphone processing failed."),
  code,
  recording: null,
});
