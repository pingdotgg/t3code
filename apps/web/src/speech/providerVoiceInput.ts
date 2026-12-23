import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { messageFromError } from "@t3tools/client-runtime/errors";
import {
  getEnvironmentSpeechStreamUrl,
  openProviderSpeechStream,
  throwIfVoiceTranscriptionAborted,
  VoiceTranscriptionError,
  type VoiceInputFailure,
  type VoiceTranscriptionOptions,
} from "@t3tools/client-runtime/voice-input";
import type {
  ProviderInstanceId,
  SpeechStreamText,
  SpeechTranscriptionOptions,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { runEnvironmentSpeech } from "./runEnvironmentSpeech";

const isVoiceTranscriptionError = Schema.is(VoiceTranscriptionError);

const failure = (
  cause: unknown,
  code: "preparation-failed" | "transcription-failed",
): VoiceTranscriptionError =>
  isVoiceTranscriptionError(cause)
    ? cause
    : new VoiceTranscriptionError({
        code,
        ...messageFromError(cause instanceof Error ? cause : new Error(String(cause))),
        cause,
      });

/** Dictation captured by a provider on this machine; no browser audio or creator credentials move. */
export function createProviderVoiceInputPlatform(input: {
  readonly prepared: PreparedConnection;
  readonly providerInstanceId: ProviderInstanceId;
  readonly hasAudioConsent: () => boolean;
  readonly getTranscriptionOptions: () => SpeechTranscriptionOptions;
  readonly onText: (text: SpeechStreamText) => void;
  readonly onError: (failure: VoiceInputFailure) => void;
}) {
  let active:
    | {
        readonly stream: ReturnType<typeof openProviderSpeechStream>;
        readonly signal: AbortSignal;
      }
    | undefined;
  const finish = (current: ReturnType<typeof openProviderSpeechStream>, signal: AbortSignal) =>
    (async () => {
      try {
        const text = await current.finish();
        throwIfVoiceTranscriptionAborted(signal);
        return text;
      } catch (cause) {
        throw failure(cause, "transcription-failed");
      } finally {
        if (active?.stream === current) active = undefined;
      }
    })();

  return {
    recorder: {
      uri: null,
      prepareToRecordAsync: async (signal?: AbortSignal) => signal?.throwIfAborted(),
      record: () => undefined,
      stop: async () => undefined,
    },
    cancelRecording: () => {
      // The controller releases its audio session once before final transcription. Only an
      // aborted signal cancels provider capture; a normal Stop must leave the socket alive.
      if (active?.signal.aborted) {
        active.stream.cancel();
        active = undefined;
      }
    },
    deleteRecording: () => undefined,
    transcriber: {
      prepare: async (options: VoiceTranscriptionOptions) => {
        const url = await runEnvironmentSpeech(
          getEnvironmentSpeechStreamUrl(input.prepared),
          options,
        );
        throwIfVoiceTranscriptionAborted(options.signal);
        const current = openProviderSpeechStream({
          url,
          providerInstanceId: input.providerInstanceId,
          language: input.getTranscriptionOptions().speechLanguage,
          signal: options.signal,
          canSend: input.hasAudioConsent,
          onText: input.onText,
          onError: input.onError,
        });
        active = { stream: current, signal: options.signal };
        try {
          await current.ready;
          throwIfVoiceTranscriptionAborted(options.signal);
        } catch (cause) {
          current.cancel();
          if (active?.stream === current) active = undefined;
          throw failure(cause, "preparation-failed");
        }
        return {
          locale: "auto",
          streaming: { finish: () => finish(current, options.signal) },
          transcribe: () => finish(current, options.signal),
        };
      },
    },
  };
}
