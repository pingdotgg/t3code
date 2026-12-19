import type { SpeechCleanupStyle } from "@t3tools/contracts";
import { translatableMessage } from "@t3tools/client-runtime/errors";
import { msg } from "gt-react-native";

import {
  VoiceTranscriptionError,
  throwIfVoiceTranscriptionAborted,
  type VoiceTranscriber,
  type VoiceTranscriptSegment,
} from "@t3tools/client-runtime/voice-input";
import type { SpeechPcm } from "@t3tools/shared/speech";

const PCM_BYTES_PER_MS = 32; // 16 kHz mono, signed 16-bit little-endian.

// Environment and cloud engines return plain text. Cut at the quietest 100 ms near
// each 12 s boundary, keeping a short tail with the preceding phrase.
function nextWindowEnd(pcm: DataView, start: number) {
  const target = start + 12_000 * PCM_BYTES_PER_MS;
  if (pcm.byteLength <= target + 2_000 * PCM_BYTES_PER_MS) return pcm.byteLength;
  const stride = 100 * PCM_BYTES_PER_MS;
  let end = target;
  let quietest = Infinity;
  for (let at = target; at >= target - 2_000 * PCM_BYTES_PER_MS; at -= stride) {
    let volume = 0;
    for (let i = at - stride / 2; i < at + stride / 2; i += 2) {
      volume += Math.abs(pcm.getInt16(i, true));
    }
    if (volume < quietest) {
      end = at;
      quietest = volume;
      if (volume === 0) break;
    }
  }
  return end;
}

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
    async prepare({ cleanupStyle = "clean", signal, onSegments }) {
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
          if (!onSegments) {
            const text = await input.upload({ s16le: decoded }, signal, cleanupStyle);
            check(signal);
            return text;
          }
          const segments: VoiceTranscriptSegment[] = [];
          const pcm = new DataView(decoded.buffer, decoded.byteOffset, decoded.byteLength);
          for (let start = 0; start < decoded.byteLength;) {
            const end = nextWindowEnd(pcm, start);
            const text = (
              await input.upload({ s16le: decoded.subarray(start, end) }, signal, cleanupStyle)
            ).trim();
            check(signal);
            if (text) {
              segments.push({
                startMs: Math.round(start / PCM_BYTES_PER_MS),
                endMs: Math.round(end / PCM_BYTES_PER_MS),
                text,
              });
            }
            start = end;
          }
          onSegments(segments);
          return segments.map(({ text }) => text).join(" ");
        },
      };
    },
  };
}
