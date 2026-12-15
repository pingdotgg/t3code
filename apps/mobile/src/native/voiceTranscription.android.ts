import { requireOptionalNativeModule } from "expo";
import type { RecorderState, RecordingStatus } from "expo-audio";
import { msg, type Msg } from "gt-react-native";
import { translatableMessage } from "@t3tools/client-runtime/errors";
import { Platform } from "react-native";
import type { NativeVoiceRecorder } from "../features/voice-input/lazyVoiceRecorder";

import {
  VoiceTranscriptionError,
  throwIfVoiceTranscriptionAborted,
  type VoiceTranscriber,
  type VoiceTranscriptionOptions,
} from "@t3tools/client-runtime/voice-input";

type PreparedGoogleTranscription = { readonly locale: string; readonly mode: number };

type GoogleTranscriptionModule = {
  checkAvailability(): Promise<boolean>;
  prepare(id: number): Promise<PreparedGoogleTranscription>;
  transcribe(id: number, uri: string, locale: string, mode: number): Promise<string>;
  cancel(id: number): Promise<void>;
  readonly LiveVoiceRecorder?: new () => NativeVoiceRecorder<RecordingStatus, RecorderState>;
  startLive?(id: number, uri: string, locale: string, mode: number): Promise<string>;
};

const native = requireOptionalNativeModule<GoogleTranscriptionModule>("T3VoiceTranscription");

const nativeErrorMessages: Readonly<Record<string, string | Msg>> = {
  unavailable: msg("On-device voice transcription is not available for this device language."),
  storage: msg("Not enough storage for on-device dictation. Free device storage and retry."),
  quota: msg("On-device speech quota reached. Let the device rest or charge it, then retry."),
  "no-speech": msg("No speech was detected. Speak again and retry dictation."),
  busy: msg("On-device speech is busy. Wait for it to finish, then retry dictation."),
  "needs-update": msg`Update ${{ platform: "Android" }} and its on-device speech services, then retry dictation.`,
  "download-failed": msg("Speech model download failed. Check your network connection and retry."),
  "audio-overflow": msg(
    "The speech engine could not process the complete recording. No text was added. Retry dictation.",
  ),
  "incomplete-audio": msg(
    "Speech recognition could not process the complete recording. No text was added. Retry dictation.",
  ),
};

let nextOperationId = 0;
let activeOperation: { id: number; background: boolean } | null = null;

export function createLiveVoiceRecorder() {
  return Number(Platform.Version) >= 31 && native?.LiveVoiceRecorder
    ? new native.LiveVoiceRecorder()
    : null;
}

export async function getLocalVoiceTranscriber(): Promise<VoiceTranscriber | null> {
  if (!native || !(await native.checkAvailability())) return null;
  const module = native;
  return {
    prepare: async (options) => {
      const prepared = await runOperation(module, options, "preparation-failed", (id) =>
        module.prepare(id),
      );
      const startLive = module.startLive?.bind(module);
      return {
        locale: prepared.locale,
        ...(module.LiveVoiceRecorder && startLive
          ? {
              start: (uri: string, options: VoiceTranscriptionOptions) =>
                runOperation(module, options, "transcription-failed", (id) =>
                  startLive(id, uri, prepared.locale, prepared.mode),
                ),
            }
          : {}),
        transcribe: (uri, options) =>
          runOperation(module, options, "transcription-failed", (id) =>
            module.transcribe(id, uri, prepared.locale, prepared.mode),
          ),
      };
    },
  };
}

async function runOperation<T>(
  module: GoogleTranscriptionModule,
  { signal, background = false }: VoiceTranscriptionOptions,
  fallbackCode: "preparation-failed" | "transcription-failed",
  operation: (id: number) => Promise<T>,
): Promise<T> {
  throwIfVoiceTranscriptionAborted(signal);
  const previous = activeOperation;
  if (previous && background) throw new Error("voice-operation-busy");
  const id = ++nextOperationId;
  activeOperation = { id, background };
  let cancellation: Promise<void> | undefined;
  const abort = () => {
    cancellation = module.cancel(id).catch(() => {});
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    // Android has one speech slot. Reserve it for dictation while native cancellation drains.
    if (previous?.background) {
      await module.cancel(previous.id);
      throwIfVoiceTranscriptionAborted(signal);
    }
    const result = await operation(id);
    throwIfVoiceTranscriptionAborted(signal);
    return result;
  } catch (error) {
    throwIfVoiceTranscriptionAborted(signal);
    const code =
      typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    throw new VoiceTranscriptionError({
      code: code === "unavailable" || code === "unsupported-locale" ? code : fallbackCode,
      ...translatableMessage(
        (typeof code === "string" ? nativeErrorMessages[code] : undefined) ??
          (fallbackCode === "preparation-failed"
            ? msg`Voice transcription could not prepare this language. Check ${{ service: "Google speech services" }} and try again.`
            : msg("Voice transcription failed.")),
      ),
      cause: error,
    });
  } finally {
    if (activeOperation?.id === id) activeOperation = null;
    signal.removeEventListener("abort", abort);
    await cancellation;
  }
}
