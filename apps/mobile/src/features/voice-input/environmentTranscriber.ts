import type { SpeechCleanupStyle } from "@t3tools/contracts";
import { translatableMessage } from "@t3tools/client-runtime/errors";
import { msg } from "gt-react-native";

import {
  VoiceTranscriptionError,
  throwIfVoiceTranscriptionAborted,
  type VoiceTranscriber,
} from "@t3tools/client-runtime/voice-input";
import type { SpeechPcm } from "@t3tools/shared/speech";

export function createEnvironmentTranscriber(input: {
  readonly canSend: () => boolean;
  readonly prepare: (signal: AbortSignal) => Promise<string>;
  readonly decode: (uri: string) => Promise<Uint8Array>;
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
        async start(_uri, { signal }) {
          await ready;
          check(signal);
          return null;
        },
        async transcribe(uri, { signal }) {
          await ready;
          check(signal);
          const decoded = await input.decode(uri);
          check(signal);
          if (!decoded.length || decoded.length % 2) {
            throw new VoiceTranscriptionError({
              code: "transcription-failed",
              ...translatableMessage(msg("This recording couldn’t be read. Try recording again.")),
            });
          }
          // Upload the full recording once; plain-text engines do not supply speech timestamps.
          const text = await input.upload({ s16le: decoded }, signal, cleanupStyle);
          check(signal);
          return text;
        },
      };
    },
  };
}
