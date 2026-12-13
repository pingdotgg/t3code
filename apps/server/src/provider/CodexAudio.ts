import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

const MPEG1_LAYER3_KBPS = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MPEG2_LAYER3_KBPS = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const MPEG1_RATES = [44100, 48000, 32000];

function frameAt(bytes: Uint8Array, at: number) {
  const [sync, flags, info] = [bytes[at], bytes[at + 1], bytes[at + 2]];
  if (sync !== 0xff || flags === undefined || info === undefined || (flags & 0xe0) !== 0xe0)
    return undefined;
  const version = (flags >> 3) & 3;
  if (version === 1 || ((flags >> 1) & 3) !== 1) return undefined;
  const mpeg1 = version === 3;
  const kbps = (mpeg1 ? MPEG1_LAYER3_KBPS : MPEG2_LAYER3_KBPS)[info >> 4];
  const base = MPEG1_RATES[(info >> 2) & 3];
  if (!kbps || base === undefined) return undefined;
  const rate = mpeg1 ? base : version === 2 ? base / 2 : base / 4;
  const samples = mpeg1 ? 1152 : 576;
  return {
    length: Math.floor(((samples / 8) * kbps * 1000) / rate) + ((info >> 1) & 1),
    seconds: samples / rate,
  };
}

function mp3FrameAt(bytes: Uint8Array, seconds: number) {
  let at =
    bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33 && bytes.length >= 10
      ? 10 + ((bytes[6]! << 21) | (bytes[7]! << 14) | (bytes[8]! << 7) | bytes[9]!)
      : 0;
  let elapsed = 0;
  while (at + 4 <= bytes.length) {
    const frame = frameAt(bytes, at);
    if (!frame) {
      at++;
      continue;
    }
    if (at + frame.length > bytes.length) return undefined;
    if (elapsed + frame.seconds > seconds) return { offset: at, seconds: elapsed };
    elapsed += frame.seconds;
    at += frame.length;
  }
  return undefined;
}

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
    if (at + 20 > windowStart + chunk.length) {
      const header = yield* file.readAlloc(4096, { position: BigInt(at) });
      if (Option.isNone(header) || header.value.length < 8) return false;
      chunk = Buffer.from(header.value);
      windowStart = at;
    }
    const bytes = chunk.subarray(at - windowStart);
    const length = bytes.readUInt32BE(0);
    const type = bytes.toString("latin1", 4, 8);
    if (length < 8 || at + length > (movieEnd ?? size) || (at === 0 && type !== "ftyp"))
      return false;
    if (type === "moov") {
      if (movieEnd !== undefined) return false;
      movieEnd = at + length;
    }
    if (movieEnd !== undefined && type === "hdlr") {
      if (length < 20 || bytes.length < 20) return false;
      const handler = bytes.toString("latin1", 16, 20);
      if (handler === "vide") return false;
      if (handler === "soun") audio = true;
    }
    at += type === "moov" || type === "trak" || type === "mdia" ? 8 : length;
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
    case ".wav": {
      if (
        size <= 44 ||
        bytes.toString("latin1", 0, 4) !== "RIFF" ||
        bytes.toString("latin1", 8, 12) !== "WAVE"
      )
        return false;
      // Streaming encoders can leave the RIFF length unknown.
      const length = bytes.readUInt32LE(4);
      return length === 0xffffffff || length + 8 <= size;
    }
    case ".mp3": {
      if (bytes.toString("latin1", 0, 3) !== "ID3") return mp3FrameAt(bytes, 0)?.offset === 0;
      // ID3 artwork can be much larger than the first audio frame.
      const tagSize = (bytes[6]! << 21) | (bytes[7]! << 14) | (bytes[8]! << 7) | bytes[9]!;
      const footerSize = bytes[3] === 4 && (bytes[5]! & 0x10) !== 0 ? 10 : 0;
      const start = 10 + tagSize + footerSize;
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
