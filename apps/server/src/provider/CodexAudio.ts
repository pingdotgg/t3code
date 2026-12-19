import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

// Codex budgets a turn's audio as 24 kHz PCM16 after decoding, not as bytes on disk.
export const codexDecodedAudioBudget = 64 * 1024 * 1024;

/** Estimates a WAV's decoded size from its fmt byte rate and data chunk length. */
export const codexDecodedWavBytes = Effect.fn("CodexAudio.codexDecodedWavBytes")(function* (
  file: FileSystem.File,
  size: number,
) {
  let byteRate = 0;
  for (let at = 12, chunks = 0; at + 8 <= size && chunks < 64; chunks++) {
    const header = yield* file.readAlloc(24, { position: BigInt(at) });
    if (Option.isNone(header) || header.value.length < 8) return size;
    const bytes = Buffer.from(header.value);
    const id = bytes.toString("latin1", 0, 4);
    const length = bytes.readUInt32LE(4);
    if (id === "fmt " && bytes.length >= 20) byteRate = bytes.readUInt32LE(16);
    if (id === "data") {
      if (byteRate === 0) return size;
      // Streaming encoders can leave the data length unknown.
      const data = length === 0 || at + 8 + length > size ? size - at - 8 : length;
      return Math.ceil((data * 24_000) / byteRate) * 2;
    }
    // RIFF pads odd-sized chunks to an even length.
    at += 8 + length + (length % 2);
  }
  return size;
});
