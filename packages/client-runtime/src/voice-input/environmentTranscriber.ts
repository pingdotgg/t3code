import type { SpeechUpload } from "@t3tools/shared/speech";
import { msg } from "gt-i18n";

import type { PreparedConnection } from "../connection/index.ts";
import { translatableMessage } from "../errors/translatable.ts";
import {
  VoiceTranscriptionError,
  refusesVoiceTranscription,
  throwIfVoiceTranscriptionAborted,
  type VoiceTranscriber,
} from "./transcription.ts";

/** The chosen environment's connection for one request; without one, the recording waits for Retry. */
export function requireVoiceConnection(connection: PreparedConnection | null): PreparedConnection {
  if (connection) return connection;
  throw new VoiceTranscriptionError({
    code: "transcription-failed",
    ...translatableMessage(
      msg("Connection lost. Your recording is saved; retry once reconnected."),
    ),
  });
}

/** Records to a file, then sends it. Apps supply the file access, decoding and requests. */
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
            if (refusesVoiceTranscription(error)) throw error;
          }
          check(startSignal);
          return null;
        },
        async transcribe(path, { signal: transcribeSignal }) {
          try {
            await ready;
          } catch {
            check(transcribeSignal);
            // Ask again even after a refusal: the host may have been fixed before this Retry.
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
