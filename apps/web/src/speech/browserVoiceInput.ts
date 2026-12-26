import {
  cloudSpeechLanguages,
  effectiveSpeechLanguage,
  encodeSpeechPcm16,
} from "@t3tools/shared/speech";
import {
  requireCloudSpeechKey,
  transcribeCloudPcm,
  getEnvironmentSpeechStatus,
  getEnvironmentSpeechStreamUrl,
  openSpeechStream,
  throwIfVoiceTranscriptionAborted,
  transcribeEnvironmentPcm,
  type VoiceInputFailure,
  VoiceTranscriptionError,
  refusesVoiceTranscription,
  type VoiceTranscriptionOptions,
} from "@t3tools/client-runtime/voice-input";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import type {
  SpeechTranscriptionOptions,
  SpeechStreamText,
  EnvironmentSpeechStatus,
  CloudSpeechModelId,
  CloudSpeechProvider,
} from "@t3tools/contracts/speech";
import * as Schema from "effect/Schema";

import { readAppleSpeechLocales, resolveAppleSpeechLocale } from "./appleSpeech";
import { createBrowserPcmCapture } from "./browserPcmCapture";
import { runEnvironmentSpeech } from "./runEnvironmentSpeech";
import { msg } from "gt-react";
import { translatableMessage } from "@t3tools/client-runtime/errors";

const isVoiceTranscriptionError = Schema.is(VoiceTranscriptionError);

export function createBrowserVoiceInputPlatform(input: {
  /** Read per request, so a recording made across a reconnect still reaches its environment. */
  readonly getPrepared: () => PreparedConnection;
  readonly cloudProvider?: CloudSpeechProvider | undefined;
  /** The exact OpenRouter model the grant names; required with that provider. */
  readonly cloudModel?: CloudSpeechModelId | undefined;
  readonly hasAudioConsent: () => boolean;
  readonly getTranscriptionOptions: () => SpeechTranscriptionOptions;
  readonly getStatusListener?: () => ((status: EnvironmentSpeechStatus) => void) | undefined;
  readonly getStreamingEnabled: () => boolean;
  /** False when the recording's editor shows no live transcript. */
  readonly getPartialText?: () => boolean;
  readonly getMicrophoneId: () => string | Promise<string>;
  readonly onLevel: (level: number) => void;
  readonly onText: (text: SpeechStreamText) => void;
  readonly onError: (failure: VoiceInputFailure) => void;
}) {
  let takeOptions: SpeechTranscriptionOptions;
  return createBrowserPcmCapture(
    input,
    async (options, canStream, recording, loseStream, again) => {
      // A listener told of a refusal cancels, which would delete a finished take instead of keeping
      // it for Retry.
      const onStatus = again ? undefined : input.getStatusListener?.();
      // A take keeps the preferences it was started with.
      if (!again) takeOptions = input.getTranscriptionOptions();
      const recordingOptions = takeOptions;
      const streamingEnabled = input.getStreamingEnabled();
      const transcribeRecording = async (
        uri: string,
        { signal: transcriptionSignal }: VoiceTranscriptionOptions,
      ) => {
        try {
          const response = await fetch(uri, { signal: transcriptionSignal });
          const recording = await response.arrayBuffer();
          // PCM16 halves the upload; older environments only take the recorder's Float32.
          const prepared = input.getPrepared();
          const pcm = prepared.descriptor?.capabilities.voicePcm16
            ? { s16le: encodeSpeechPcm16(new Float32Array(recording)) }
            : new Uint8Array(recording);
          const result = await runEnvironmentSpeech(
            input.cloudProvider
              ? transcribeCloudPcm(
                  prepared,
                  input.cloudProvider,
                  pcm,
                  recordingOptions,
                  input.hasAudioConsent,
                  input.cloudModel,
                )
              : transcribeEnvironmentPcm(prepared, pcm, recordingOptions, input.hasAudioConsent),
            { signal: transcriptionSignal },
          );
          throwIfVoiceTranscriptionAborted(transcriptionSignal);
          return result.text;
        } catch (cause) {
          throwIfVoiceTranscriptionAborted(transcriptionSignal);
          if (isVoiceTranscriptionError(cause)) throw cause;
          throw new VoiceTranscriptionError({
            code: "transcription-failed",
            ...translatableMessage(
              msg("Voice transcription failed. Check the destination in Settings → Voice."),
            ),
            cause,
          });
        }
      };
      if (input.cloudProvider) {
        if (input.cloudProvider === "openrouter" && !input.cloudModel)
          throw new VoiceTranscriptionError({
            code: "unavailable",
            ...translatableMessage(msg("Choose an OpenRouter model in Settings → Voice.")),
          });
        await runEnvironmentSpeech(
          requireCloudSpeechKey(input.getPrepared(), input.cloudProvider),
          options,
        );
        throwIfVoiceTranscriptionAborted(options.signal);
        return {
          locale: effectiveSpeechLanguage(cloudSpeechLanguages, recordingOptions.speechLanguage),
          transcribe: transcribeRecording,
        };
      }
      const status = await runEnvironmentSpeech(
        getEnvironmentSpeechStatus(input.getPrepared()),
        options,
      );
      throwIfVoiceTranscriptionAborted(options.signal);
      onStatus?.(status);
      throwIfVoiceTranscriptionAborted(options.signal);
      if (!status.supported)
        throw new VoiceTranscriptionError({ code: "unavailable", message: status.reason });
      if (status.state === "missing-model")
        throw new VoiceTranscriptionError({
          code: "unavailable",
          ...translatableMessage(msg("Could not start voice input")),
        });
      const language = status.languages
        ? effectiveSpeechLanguage(
            {
              languages: status.languages,
              supportsLanguageDetection: status.supportsLanguageDetection ?? false,
            },
            recordingOptions.speechLanguage,
          )
        : "auto";
      const nativeStreaming = status.supportsStreaming && streamingEnabled;
      const batchLocale =
        status.supportsTranslation && recordingOptions.speechTranslateToEnglish ? "en" : language;
      const batch = { locale: batchLocale, transcribe: transcribeRecording };
      if (
        !canStream() ||
        (status.supportsStreaming ? !nativeStreaming : !status.supportsBufferedStreaming)
      ) {
        return batch;
      }
      // The environment closes a stream that hears nothing for 15 seconds, and the
      // browser's microphone prompt can stay open longer than that.
      await recording;
      if (!canStream()) return batch;
      const url = await runEnvironmentSpeech(
        getEnvironmentSpeechStreamUrl(input.getPrepared()),
        options,
      );
      if (!canStream()) return batch;
      return {
        locale: nativeStreaming ? language : batchLocale,
        transcribe: transcribeRecording,
        streaming: openSpeechStream({
          url,
          canSend: input.hasAudioConsent,
          options: recordingOptions,
          audioEncoding: status.supportsStreamPcm16 ? "pcm16" : "float32",
          partialText: input.getPartialText?.() ?? true,
          signal: options.signal,
          onText: input.onText,
          onError: loseStream,
        }),
      };
    },
    (cause) => !refusesVoiceTranscription(cause),
  );
}

async function waitForAppleSpeech<T>(request: Promise<T>, signal: AbortSignal): Promise<T> {
  const aborted = Promise.withResolvers<never>();
  const onAbort = () => aborted.reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  try {
    return await Promise.race([request, aborted.promise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** Records like the environment path, then transcribes in the desktop main process; audio stays on this Mac. */
export function createAppleSpeechVoiceInputPlatform(input: {
  readonly hasAudioConsent: () => boolean;
  readonly getTranscriptionOptions: () => SpeechTranscriptionOptions;
  readonly getMicrophoneId: () => string | Promise<string>;
  readonly onLevel: (level: number) => void;
  readonly onError: (failure: VoiceInputFailure) => void;
}) {
  return createBrowserPcmCapture(input, async ({ signal }) => {
    const appleSpeech = window.desktopBridge?.appleSpeech;
    const { speechLanguage } = input.getTranscriptionOptions();
    // The packaged app pins `navigator.language` to en-US, so "auto" asks the OS.
    const system = window.desktopBridge?.getPreferredSystemLanguages?.() ?? [];
    if (!appleSpeech) throw new Error("Apple Speech is not available.");
    signal.throwIfAborted();
    const prepared = await waitForAppleSpeech(
      appleSpeech.prepare(
        resolveAppleSpeechLocale(readAppleSpeechLocales(), speechLanguage, system) ??
          navigator.language,
      ),
      signal,
    );
    throwIfVoiceTranscriptionAborted(signal);
    if (!prepared.ok) {
      if (prepared.code === "failed") throw new Error("Apple Speech could not prepare.");
      throw new VoiceTranscriptionError({
        code: prepared.code,
        ...translatableMessage(
          prepared.code === "unsupported-locale"
            ? msg("Apple Speech does not support this language.")
            : msg("Apple Speech is not available on this Mac."),
        ),
      });
    }
    const locale = prepared.value;
    return {
      locale,
      transcribe: async (uri, { signal: transcriptionSignal }) => {
        const response = await fetch(uri, { signal: transcriptionSignal });
        const pcm = new Uint8Array(await response.arrayBuffer());
        throwIfVoiceTranscriptionAborted(transcriptionSignal);
        if (!input.hasAudioConsent())
          throw new VoiceTranscriptionError({
            code: "cancelled",
            ...translatableMessage(msg("Voice transcription was cancelled.")),
          });
        const result = await waitForAppleSpeech(
          appleSpeech.transcribe({ locale, pcm }),
          transcriptionSignal,
        );
        throwIfVoiceTranscriptionAborted(transcriptionSignal);
        if (!result.ok) throw new Error("Apple Speech could not transcribe.");
        return result.value;
      },
    };
  });
}
