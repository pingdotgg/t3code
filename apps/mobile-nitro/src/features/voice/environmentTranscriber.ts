import {
  VoiceTranscriptionError,
  throwIfVoiceTranscriptionAborted,
  type VoiceTranscriber,
} from "@t3tools/client-runtime/voice-input";
import type { SpeechAudioEncoding } from "@t3tools/contracts";
import { decodeSpeechPcm16 } from "@t3tools/shared/speech";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";

export function createEnvironmentTranscriber(input: {
  readonly canSend: () => boolean;
  /** `supportsPcm16` comes from the environment; older ones need Float32 uploads. */
  readonly prepare: (
    signal: AbortSignal,
  ) => Promise<{ readonly locale: string; readonly supportsPcm16: boolean }>;
  readonly decode: (path: string) => Promise<Uint8Array>;
  readonly upload: (
    pcm: Uint8Array,
    audioEncoding: SpeechAudioEncoding,
    signal: AbortSignal,
  ) => Promise<string>;
}): VoiceTranscriber {
  function check(signal: AbortSignal) {
    throwIfVoiceTranscriptionAborted(signal);
    if (!input.canSend()) {
      throw new VoiceTranscriptionError({
        code: "cancelled",
        message: m(msg("Your transcription choice changed.")),
      });
    }
  }
  return {
    async prepare({ signal }) {
      check(signal);
      let locale = "auto";
      let supportsPcm16 = false;
      const ready = input.prepare(signal).then((resolved) => {
        check(signal);
        locale = resolved.locale;
        supportsPcm16 = resolved.supportsPcm16;
      });
      void ready.catch(() => {});
      return {
        get locale() {
          return locale;
        },
        async start(_path, { signal: startSignal }) {
          await ready;
          check(startSignal);
          return null;
        },
        async transcribe(path, { signal: transcribeSignal }) {
          await ready;
          check(transcribeSignal);
          const decoded = await input.decode(path);
          check(transcribeSignal);
          if (!decoded.length || decoded.length % 2) {
            throw new VoiceTranscriptionError({
              code: "transcription-failed",
              message: m(msg("This recording couldn’t be read. Try recording again.")),
            });
          }
          const text = supportsPcm16
            ? await input.upload(decoded, "pcm16", transcribeSignal)
            : await input.upload(
                new Uint8Array(decodeSpeechPcm16(decoded).buffer),
                "float32",
                transcribeSignal,
              );
          check(transcribeSignal);
          return text;
        },
      };
    },
  };
}
