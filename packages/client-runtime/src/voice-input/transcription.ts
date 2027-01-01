import { msg } from "gt-i18n";
import { MarkedText, translatableMessage } from "../errors/translatable.ts";
import * as Schema from "effect/Schema";

/** Cancellation is cooperative: settle only after the underlying work has stopped. */
export type VoiceTranscriptionOptions = {
  readonly signal: AbortSignal;
};

export type VoiceStreamingSession = {
  readonly finish: (options: VoiceTranscriptionOptions) => Promise<string>;
};

export type PreparedVoiceTranscription = {
  readonly locale: string;
  /**
   * Runs alongside capture once recording starts. Resolves with the transcript when it
   * transcribed live, or null when `transcribe` still runs after the recording stops.
   * A rejection stops the recording.
   */
  readonly start?: (uri: string, options: VoiceTranscriptionOptions) => Promise<string | null>;
  readonly transcribe: (uri: string, options: VoiceTranscriptionOptions) => Promise<string>;
  /** Present when audio streams during capture; `finish` then replaces `transcribe`. */
  readonly streaming?: VoiceStreamingSession | undefined;
};

export type VoiceTranscriber = {
  readonly prepare: (options: VoiceTranscriptionOptions) => Promise<PreparedVoiceTranscription>;
};

const VoiceTranscriptionErrorCode = Schema.Literals([
  "unavailable",
  "unsupported-locale",
  "preparation-failed",
  "transcription-failed",
  "cancelled",
]);
export type VoiceTranscriptionErrorCode = typeof VoiceTranscriptionErrorCode.Type;

export class VoiceTranscriptionError extends Schema.TaggedError<VoiceTranscriptionError>()(
  "VoiceTranscriptionError",
  {
    code: VoiceTranscriptionErrorCode,
    message: Schema.String,
    i18nMessage: Schema.optionalKey(MarkedText),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/**
 * The languages on-device dictation tries, in order: the keyboard's, then all of the device's.
 * The keyboard's can repeat, because a recognizer may accept a substitute only for a device language.
 */
export function onDeviceDictationLocales(
  keyboard: string | null | undefined,
  device: readonly string[],
): string[] {
  return keyboard ? [keyboard, ...device] : [...device];
}

export function throwIfVoiceTranscriptionAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new VoiceTranscriptionError({
      code: "cancelled",
      ...translatableMessage(msg("Voice transcription was cancelled.")),
    });
  }
}
