import {
  VoiceTranscriptionError,
  throwIfVoiceTranscriptionAborted,
  type VoiceTranscriber,
} from "@t3tools/client-runtime/voice-input";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";

export function createEnvironmentTranscriber(input: {
  readonly canSend: () => boolean;
  readonly prepare: (signal: AbortSignal) => Promise<string>;
  readonly decode: (path: string) => Promise<Uint8Array>;
  readonly upload: (pcm: Uint8Array, signal: AbortSignal) => Promise<string>;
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
          if (decoded.length % 2) {
            throw new VoiceTranscriptionError({
              code: "transcription-failed",
              message: m(msg("This recording couldn’t be read. Try recording again.")),
            });
          }
          const samples =
            decoded.byteOffset % 2 === 0
              ? new Int16Array(decoded.buffer, decoded.byteOffset, decoded.byteLength / 2)
              : new Int16Array(Uint8Array.from(decoded).buffer);
          if (!samples.some((sample) => sample !== 0)) return "";
          const pcm = new Float32Array(samples.length);
          for (let i = 0; i < samples.length; i++) pcm[i] = samples[i]! / 32768;
          const text = await input.upload(new Uint8Array(pcm.buffer), transcribeSignal);
          check(transcribeSignal);
          return text;
        },
      };
    },
  };
}
