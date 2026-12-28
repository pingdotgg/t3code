import {
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
  MAX_TOOL_OUTPUT_IMAGES,
} from "@t3tools/shared/toolOutput";
import * as Predicate from "effect/Predicate";

/** Audio past this many bytes stays out of the result: it costs the model as much as it holds. */
export const MAX_AUDIO_BYTES = 1024 * 1024;
// Enough of the start to find a WAV's fmt and data chunk headers.
const HEADER_BASE64_CHARS = 4_096;

export type StudioMedia =
  | {
      readonly type: "image";
      readonly mimeType: "image/png";
      readonly data: string;
      readonly width: number;
      readonly height: number;
    }
  | {
      readonly type: "audio";
      readonly mimeType: "audio/wav";
      readonly data: string;
      readonly seconds: number;
      readonly bytes: number;
    };

const isMediaKey = (key: string) =>
  key === "dataBase64" || key === "pngBase64" || key.endsWith("PngBase64");

const byteLength = (base64: string) =>
  Math.floor((base64.length * 3) / 4) - (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0);

const sizeText = (bytes: number) =>
  bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    : `${Math.round(bytes / 1024)} KB`;

const pngSize = (header: Buffer) =>
  header.length >= 24 &&
  header.readUInt32BE(0) === 0x89504e47 &&
  header.readUInt32BE(4) === 0x0d0a1a0a &&
  header.readUInt32BE(12) === 0x49484452
    ? { width: header.readUInt32BE(16), height: header.readUInt32BE(20) }
    : undefined;

/** A WAV's length from its fmt and data chunks; undefined when the bytes are not RIFF WAVE. */
const wavSeconds = (header: Buffer, bytes: number) => {
  if (
    header.length < 12 ||
    header.toString("ascii", 0, 4) !== "RIFF" ||
    header.toString("ascii", 8, 12) !== "WAVE"
  ) {
    return undefined;
  }
  let byteRate = 0;
  let dataBytes: number | undefined;
  for (let offset = 12; offset + 8 <= header.length;) {
    const id = header.toString("ascii", offset, offset + 4);
    const size = header.readUInt32LE(offset + 4);
    if (id === "fmt " && offset + 16 <= header.length) byteRate = header.readUInt32LE(offset + 16);
    if (id === "data") {
      dataBytes = size === 0xffffffff ? bytes - offset - 8 : size;
      break;
    }
    offset += 8 + size + (size % 2);
  }
  if (byteRate === 0) return 0;
  return Math.min(dataBytes ?? bytes - 44, bytes) / byteRate;
};

/**
 * Takes PNGs (under `dataBase64`, `pngBase64` or a key ending in `PngBase64`) and, with `audio`, WAVs (under
 * `dataBase64`) out of a command's result as media, leaving a short marker in the JSON. Media past its size cap,
 * or past the block limit, keeps a marker and is named in `omitted`.
 */
export const extractMedia = (
  value: unknown,
  options: { readonly skipDataBase64: boolean; readonly audio: boolean },
): {
  readonly value: unknown;
  readonly media: ReadonlyArray<StudioMedia>;
  readonly omitted: ReadonlyArray<string>;
} => {
  const media: Array<StudioMedia> = [];
  const omitted: Array<string> = [];
  let marked = false;
  const take = (key: string, raw: string): string | undefined => {
    const data = raw.replace(/^data:[a-z]+\/[a-z0-9.+-]+;base64,/i, "");
    const header = Buffer.from(data.slice(0, HEADER_BASE64_CHARS), "base64");
    const bytes = byteLength(data);
    const full = media.length >= MAX_TOOL_OUTPUT_IMAGES;
    const image = pngSize(header);
    if (image !== undefined) {
      const fits = data.length <= MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH && !full;
      if (fits) media.push({ type: "image", mimeType: "image/png", data, ...image });
      else omitted.push(`${key} (image, ${sizeText(bytes)})`);
      return `[image, ${image.width}x${image.height}, ${fits ? "in this result" : "too large to return"}]`;
    }
    const seconds = key === "dataBase64" ? wavSeconds(header, bytes) : undefined;
    if (seconds === undefined) return undefined;
    const length = `${seconds.toFixed(1)} s, ${sizeText(bytes)}`;
    if (!options.audio) return `[audio/wav, ${length}, not attached: pass audio true]`;
    const fits = bytes <= MAX_AUDIO_BYTES && !full;
    if (fits) media.push({ type: "audio", mimeType: "audio/wav", data, seconds, bytes });
    else omitted.push(`${key} (audio, ${sizeText(bytes)})`);
    return `[audio/wav, ${length}, ${fits ? "in this result" : "too large to return"}]`;
  };
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (!Predicate.isObject(node)) return node;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(node)) {
      const marker =
        typeof entry === "string" &&
        isMediaKey(key) &&
        !(options.skipDataBase64 && key === "dataBase64")
          ? take(key, entry)
          : undefined;
      if (marker !== undefined) marked = true;
      out[key] = marker ?? walk(entry);
    }
    return out;
  };
  const walked = walk(value);
  return { value: marked ? walked : value, media, omitted };
};

export const mediaNote = (omitted: ReadonlyArray<string>) =>
  omitted.length === 0
    ? undefined
    : `Media not attached, too large or past ${MAX_TOOL_OUTPUT_IMAGES} blocks: ${omitted.join(", ")}. Pass saveTo to keep a file instead.`;

const PNG_KEYS = ["base64", "pngBase64", "png_base64", "png", "data"] as const;

/** `ui.screenshot { data: true }` answers with base64 PNG under one of several keys. */
export const screenshotOf = (
  raw: unknown,
):
  | {
      readonly mimeType: "image/png";
      readonly data: string;
      readonly width: number;
      readonly height: number;
    }
  | undefined => {
  if (!Predicate.isObject(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const key = PNG_KEYS.find((candidate) => typeof record[candidate] === "string");
  if (key === undefined) return undefined;
  const data = (record[key] as string).replace(/^data:image\/png;base64,/, "");
  // The size is in the first 24 bytes; 32 base64 characters decode to exactly 24.
  const header = screenshotSize(Buffer.from(data.slice(0, 32), "base64"));
  const width = typeof record.width === "number" ? record.width : header.width;
  const height = typeof record.height === "number" ? record.height : header.height;
  return { mimeType: "image/png", data, width, height };
};

function screenshotSize(png: Uint8Array): { width: number; height: number } {
  if (png.length < 24) return { width: 0, height: 0 };
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return view.getUint32(0) === 0x89504e47 && view.getUint32(12) === 0x49484452
    ? { width: view.getUint32(16), height: view.getUint32(20) }
    : { width: 0, height: 0 };
}
