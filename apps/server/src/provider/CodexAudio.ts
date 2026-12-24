import { hasWavHeader } from "@t3tools/provider-core/server/attachmentPrompt";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import { attachmentFileExtension } from "../attachmentStore.ts";
import { mp3Duration, mp3FrameAt } from "../speech/synthesisTimings.ts";

// Codex chooses the audio MIME type from the saved path, even for files with no declared type.
export const codexAudioExtensions = new Set([".wav", ".mp3", ".m4a", ".ogg", ".webm"]);

function isOggAudio(bytes: Buffer) {
  if (bytes.length < 28 || bytes.toString("latin1", 0, 6) !== "OggS\x00\x02") return false;
  const packet = 27 + bytes[26]!;
  if (packet === 27 || bytes[27]! < 8) return false;
  let end = packet;
  for (let i = 27; i < packet; i++) end += bytes[i]!;
  // Another beginning-of-stream page can introduce a video stream.
  if (
    end + 27 > bytes.length ||
    bytes.toString("latin1", end, end + 4) !== "OggS" ||
    (bytes[end + 5]! & 2) !== 0
  )
    return false;
  const signature = bytes.toString("latin1", packet, packet + 8);
  return (
    signature === "OpusHead" ||
    signature.startsWith("\x01vorbis") ||
    signature.startsWith("\x7fFLAC") ||
    signature === "Speex   "
  );
}

// Phone recordings can use the same ftyp brand as video. Follow box sizes past
// the media payload to the track handlers, even when moov comes last.
const isAudioMp4 = Effect.fn("CodexAudio.isAudioMp4")(function* (
  file: FileSystem.File,
  size: number,
) {
  let at = 0;
  let audio = false;
  let movieEnd: number | undefined;
  let windowStart = 0;
  let chunk = Buffer.alloc(0);
  for (let boxes = 0; at < (movieEnd ?? size) && boxes < 48; boxes++) {
    if (at + 28 > windowStart + chunk.length) {
      const header = yield* file.readAlloc(4096, { position: BigInt(at) });
      if (Option.isNone(header) || header.value.length < 8) return false;
      chunk = Buffer.from(header.value);
      windowStart = at;
    }
    const bytes = chunk.subarray(at - windowStart);
    const size32 = bytes.readUInt32BE(0);
    const type = bytes.toString("latin1", 4, 8);
    const headerLength = size32 === 1 ? 16 : 8;
    const end = movieEnd ?? size;
    if (headerLength === 16 && bytes.length < 16) return false;
    // ISO BMFF size 0 means a top-level box extends to the end of the file.
    const bigLength =
      headerLength === 16
        ? bytes.readBigUInt64BE(8)
        : BigInt(size32 === 0 && movieEnd === undefined ? end - at : size32);
    if (bigLength < BigInt(headerLength) || bigLength > BigInt(end - at)) return false;
    const length = Number(bigLength);
    if (at === 0 && type !== "ftyp") return false;
    if (type === "moov") {
      if (movieEnd !== undefined) return false;
      movieEnd = at + length;
    }
    if (movieEnd !== undefined && type === "hdlr") {
      if (length < headerLength + 12 || bytes.length < headerLength + 12) return false;
      const handler = bytes.toString("latin1", headerLength + 8, headerLength + 12);
      if (handler === "vide") return false;
      if (handler === "soun") audio = true;
    }
    at += type === "moov" || type === "trak" || type === "mdia" ? headerLength : length;
  }
  return at === movieEnd && audio;
});

// Walk EBML elements by size. Searching the prefix for codec names also finds them in
// metadata and cannot rule out a second, video track after the audio track.
function webmElement(bytes: Buffer, at: number) {
  // An EBML variable-length integer has one byte plus one per leading zero bit.
  const idLength = Math.clz32(bytes[at] ?? 0) - 23;
  const sizeAt = at + idLength;
  const sizeLength = Math.clz32(bytes[sizeAt] ?? 0) - 23;
  const start = sizeAt + sizeLength;
  if (idLength > 4 || sizeLength > 8 || start > bytes.length) return;
  let size = bytes[sizeAt]! & (0xff >> sizeLength);
  for (let i = sizeAt + 1; i < start; i++) size = size * 256 + bytes[i]!;
  // All data bits set means unknown size. Streaming segments can use a single 0xff.
  const end = size === 2 ** (7 * sizeLength) - 1 ? Infinity : start + size;
  return { id: bytes.readUIntBE(at, idLength), start, end };
}

function isAudioWebm(bytes: Buffer) {
  const header = webmElement(bytes, 0);
  if (header?.id !== 0x1a45dfa3 || !bytes.subarray(header.start, header.end).includes("webm"))
    return false;
  const segment = webmElement(bytes, header.end);
  if (segment?.id !== 0x18538067) return false;
  let at = segment.start;
  while (at < segment.end) {
    const element = webmElement(bytes, at);
    if (!element || element.end > bytes.length || element.end > segment.end) return false;
    at = element.end;
    if (element.id !== 0x1654ae6b) continue; // Tracks
    let audio = false;
    for (let pos = element.start; pos < element.end;) {
      const field = webmElement(bytes, pos);
      if (!field || field.end > element.end) return false;
      // Descend into TrackEntry only. Skip codec data and other nested elements.
      pos = field.id === 0xae ? field.start : field.end;
      if (field.id === 0x83) {
        const width = field.end - field.start;
        if (width < 1 || width > 4 || bytes.readUIntBE(field.start, width) !== 2) return false;
        audio = true;
      }
    }
    return audio;
  }
  return false;
}

// Codex budgets a turn's audio as 24 kHz PCM16 after decoding, not as bytes on disk.
const codexDecodedAudioBudget = 64 * 1024 * 1024;
const mp3ChunkBytes = 64 * 1024;

function mp3AudioStart(bytes: Uint8Array) {
  if (bytes.length < 10 || bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return 0;
  // ID3 artwork can be much larger than the first audio frame.
  const tagSize = (bytes[6]! << 21) | (bytes[7]! << 14) | (bytes[8]! << 7) | bytes[9]!;
  const footerSize = bytes[3] === 4 && (bytes[5]! & 0x10) !== 0 ? 10 : 0;
  return 10 + tagSize + footerSize;
}

function decodedPcm16Bytes(seconds: number) {
  // Subtract a tiny epsilon so accumulated float rounding across thousands of MP3 frames does
  // not bump an exact sample count up by one sample.
  return Math.ceil(seconds * 24_000 - 1e-3) * 2;
}

const mp3DecodedAudioBytes = Effect.fn("CodexAudio.mp3DecodedAudioBytes")(function* (
  file: FileSystem.File,
  size: number,
) {
  const duration = mp3Duration();
  for (let at = 0; at < size;) {
    const chunk = yield* file.readAlloc(Math.min(mp3ChunkBytes, size - at), {
      position: BigInt(at),
    });
    if (Option.isNone(chunk) || chunk.value.length === 0) break;
    if (at === 0) {
      const start = mp3AudioStart(chunk.value);
      if (start >= size) return size;
      if (start >= chunk.value.length) {
        at = start;
        continue;
      }
      duration.push(chunk.value.subarray(start));
    } else {
      duration.push(chunk.value);
    }
    at += chunk.value.length;
    if (duration.seconds > 0) {
      const decoded = decodedPcm16Bytes(duration.seconds);
      if (decoded > codexDecodedAudioBudget) return decoded;
    }
  }
  return duration.seconds > 0 ? decodedPcm16Bytes(duration.seconds) : size;
});

// Estimates a WAV or MP3's decoded 24 kHz PCM16 size. Other formats count their size on
// disk, which underestimates compressed audio.
const codexDecodedAudioBytes = Effect.fn("CodexAudio.codexDecodedAudioBytes")(function* (
  file: FileSystem.File,
  extension: string,
  size: number,
) {
  if (extension === ".mp3") return yield* mp3DecodedAudioBytes(file, size);
  if (extension !== ".wav") return size;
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

export const isCodexAudio = Effect.fn("CodexAudio.isCodexAudio")(function* (
  file: FileSystem.File,
  extension: string,
  size: number,
) {
  if (extension === ".m4a") return yield* isAudioMp4(file, size);
  const header = yield* file.readAlloc(extension === ".webm" ? 64 * 1024 : 2048);
  if (Option.isNone(header) || header.value.length < 12) return false;
  const bytes = Buffer.from(header.value);
  switch (extension) {
    case ".wav":
      return hasWavHeader(bytes, size);
    case ".mp3": {
      const start = mp3AudioStart(bytes);
      if (start === 0) return mp3FrameAt(bytes, 0)?.offset === 0;
      if (start >= size) return false;
      const frame = yield* file.readAlloc(2048, { position: BigInt(start) });
      return Option.isSome(frame) && mp3FrameAt(frame.value, 0)?.offset === 0;
    }
    case ".ogg":
      return isOggAudio(bytes);
    case ".webm":
      return isAudioWebm(bytes);
    default:
      return false;
  }
});

const codexEncodedAudioBudget = 50 * 1024 * 1024;
// Codex caps each audio data URL at 50 MiB, `data:audio/wav;base64,` prefix included. Base64 comes
// in 4-character blocks, so reserving 24 gives the exact boundary for any 21-24 character prefix.
const codexAudioFileBudget = ((codexEncodedAudioBudget - 24) / 4) * 3;

/** The saved clips Codex can hear; none unless every clip and the request as a whole fit its limits. */
export const codexNativeAudioPaths = Effect.fn("CodexAudio.codexNativeAudioPaths")(function* (
  fileSystem: FileSystem.FileSystem,
  paths: ReadonlyArray<string>,
) {
  const native = new Set<string>();
  let audioBytes = 0;
  let decodedAudioBytes = 0;
  for (const path of paths) {
    const extension = attachmentFileExtension(path);
    // A queued message can outlive the original file size.
    const audio = yield* Effect.gen(function* () {
      const file = yield* fileSystem.open(path);
      const size = Number((yield* file.stat).size);
      if (!(yield* isCodexAudio(file, extension, size))) return undefined;
      return {
        size,
        decoded:
          size > codexEncodedAudioBudget - audioBytes
            ? size
            : yield* codexDecodedAudioBytes(file, extension, size),
      };
    }).pipe(
      Effect.scoped,
      Effect.orElseSucceed(() => undefined),
    );
    if (audio === undefined) continue;
    audioBytes += audio.size;
    decodedAudioBytes += audio.decoded;
    if (
      audio.size > codexAudioFileBudget ||
      audioBytes > codexEncodedAudioBudget ||
      decodedAudioBytes > codexDecodedAudioBudget
    )
      return new Set<string>();
    native.add(path);
  }
  return native;
});
