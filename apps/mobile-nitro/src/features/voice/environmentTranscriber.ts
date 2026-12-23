import {
  VoiceTranscriptionError,
  throwIfVoiceTranscriptionAborted,
  type VoiceTranscriber,
} from "@t3tools/client-runtime/voice-input";
import type { SpeechUpload } from "@t3tools/shared/speech";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { translatableMessage } from "@t3tools/client-runtime/errors";

const isVoiceTranscriptionError = Schema.is(VoiceTranscriptionError);

/** The host answered that it can't transcribe, or the choice changed. Anything else can be retried. */
const refusesVoice = (error: unknown) =>
  isVoiceTranscriptionError(error) && error.code !== "transcription-failed";

export function createEnvironmentTranscriber(input: {
  readonly canSend: () => boolean;
  readonly prepare: (signal: AbortSignal) => Promise<string>;
  readonly readM4a?: ((path: string) => Promise<Uint8Array>) | undefined;
  readonly decode: (path: string) => Promise<Uint8Array>;
  readonly upload: (pcm: SpeechUpload, signal: AbortSignal) => Promise<string>;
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
    async prepare({ signal }) {
      check(signal);
      let locale = "auto";
      const prepare = (signal: AbortSignal) =>
        input.prepare(signal).then((resolved) => {
          check(signal);
          locale = resolved;
        });
      let ready = prepare(signal);
      void ready.catch(() => {});
      return {
        get locale() {
          return locale;
        },
        async start(_path, { signal: startSignal }) {
          try {
            await ready;
          } catch (error) {
            // A dropped connection must not stop the recording; transcribe checks again.
            if (refusesVoice(error)) throw error;
          }
          check(startSignal);
          return null;
        },
        async transcribe(path, { signal: transcribeSignal }) {
          try {
            await ready;
          } catch (error) {
            check(transcribeSignal);
            if (refusesVoice(error)) throw error;
            ready = prepare(transcribeSignal);
            await ready;
          }
          check(transcribeSignal);
          const m4a = path.endsWith(".m4a") ? input.readM4a : undefined;
          const decoded = await (m4a ?? input.decode)(path);
          check(transcribeSignal);
          if (!decoded.length || (!m4a && decoded.length % 2)) {
            throw new VoiceTranscriptionError({
              code: "transcription-failed",
              ...translatableMessage(msg("This recording couldn’t be read. Try recording again.")),
            });
          }
          const text = await input.upload(
            m4a ? { m4a: decoded } : { s16le: decoded },
            transcribeSignal,
          );
          check(transcribeSignal);
          return text;
        },
      };
    },
  };
}
