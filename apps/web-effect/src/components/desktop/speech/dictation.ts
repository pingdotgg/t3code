import {
  type ClientSettings,
  DEFAULT_CLIENT_SETTINGS,
  type SpeechBenchmarkTier,
  type SpeechTranscriptionOptions,
} from "@t3tools/contracts";
import { resolveSpeechVocabulary } from "@t3tools/shared/speech";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { desktopBridge } from "../../../lib/desktop.ts";
import type * as ComposerApi from "../../../services/ComposerApi.ts";
import type * as SettingsCoreApi from "../../../services/SettingsCoreApi.ts";
import { microphoneOrder } from "../../../domain/composer/microphones.ts";
import { AppleSpeechError, appleSpeechBridge, transcribeWithAppleSpeech } from "./appleSpeech.ts";

/** Whether this device chose Apple Speech, which only the macOS desktop app offers. */
export const dictatesOnDevice = (core: SettingsCoreApi.SettingsCoreApi["Service"]) =>
  appleSpeechBridge
    ? Stream.runHead(core.devicePreferences).pipe(
        Effect.map(
          (preferences) =>
            Option.isSome(preferences) && preferences.value.voiceDestination === "device",
        ),
      )
    : Effect.succeed(false);

/** Whether dictation works here: Apple Speech on this Mac, or the environment's transcriber. */
export const dictationAvailable = Effect.fn("dictation.available")(function* (
  api: ComposerApi.ComposerApi["Service"],
  core: SettingsCoreApi.SettingsCoreApi["Service"],
) {
  // Apple Speech dictates on this Mac without the environment's transcriber.
  return (yield* dictatesOnDevice(core)) || (yield* api.voice.available);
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
  /** The environment has no speech model yet: apps/web offers its setup instead of recording. */
  | {
      readonly _tag: "NeedsModel";
      readonly modelId: string;
      readonly benchmarkTier: SpeechBenchmarkTier;
    }
  | { readonly _tag: "Unavailable"; readonly reason: string };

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
  if (yield* dictatesOnDevice(core)) {
    yield* api.voice.start(microphones);
    return { _tag: "Recording" };
  }
  const status = yield* api.voice.status;
  if (status !== null && !status.supported) {
    return { _tag: "Unavailable", reason: status.reason };
  }
  if (status?.state === "missing-model") {
    return {
      _tag: "NeedsModel",
      modelId: status.modelId,
      benchmarkTier: status.benchmarkTier,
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
  });
  return { _tag: "Recording" };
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
