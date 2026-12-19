import type { SpeechCleanupStyle } from "@t3tools/contracts";
import {
  VoiceTranscriptionError,
  throwIfVoiceTranscriptionAborted,
  type VoiceTranscriber,
} from "@t3tools/client-runtime/voice-input";
import type { SpeechPcm } from "@t3tools/shared/speech";
import { msg } from "gt-i18n";

import { translatableMessage } from "@t3tools/client-runtime/errors";

export function createEnvironmentTranscriber(input: {
  readonly canSend: () => boolean;
  readonly prepare: (signal: AbortSignal) => Promise<string>;
  readonly decode: (path: string) => Promise<Uint8Array>;
  readonly upload: (
    pcm: SpeechPcm,
    signal: AbortSignal,
    style: SpeechCleanupStyle,
  ) => Promise<string>;
}): VoiceTranscriber {
  function check(signal: AbortSignal) {
    throwIfVoiceTranscriptionAborted(signal);
    if (!input.canSend()) {
      throw new VoiceTranscriptionError({
        code: "cancelled",
        ...translatableMessage(msg("Your transcription choice changed.")),
      });
    }
  }
  return {
    async prepare({ cleanupStyle = "clean", signal }) {
      check(signal);
      let locale = "auto";
      const ready = input.prepare(signal).then((resolved) => {
        check(signal);
        locale = resolved;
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
              ...translatableMessage(msg("This recording couldn’t be read. Try recording again.")),
            });
          }
          const text = await input.upload({ s16le: decoded }, transcribeSignal, cleanupStyle);
          check(transcribeSignal);
          return text;
        },
      };
    },
  };
}
