import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { viewedImagePreviewPath } from "@t3tools/shared/mediaPreview";
import {
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
  readToolOutputImage,
  toolOutputImageBlocks,
} from "@t3tools/shared/toolOutput";

const IMAGE_MIME_KEYS = ["mimeType", "mime_type", "media_type", "type"] as const;
const IMAGE_BODY_KEYS = new Set(["data", "blob", "base64"]);
const MAX_DEPTH = 32;
const MIN_BODY_LENGTH = 64;
const BASE64_BODY = /^[A-Za-z0-9+/_-]+={0,2}$/;

type UnknownRecord = Record<string, unknown>;

function hasImageMime(record: UnknownRecord): boolean {
  return IMAGE_MIME_KEYS.some((key) => {
    const mime = record[key];
    return typeof mime === "string" && mime.toLowerCase().startsWith("image/");
  });
}

function isImageBody(record: UnknownRecord, key: string | undefined): boolean {
  if (record.type === "image" || key === "image") return true;
  if (!hasImageMime(record)) return false;
  return (
    record.type === undefined ||
    record.type === "base64" ||
    (typeof record.type === "string" && record.type.toLowerCase().startsWith("image/"))
  );
}

function isBase64Body(value: unknown): value is string {
  return typeof value === "string" && value.length >= MIN_BODY_LENGTH && BASE64_BODY.test(value);
}

function base64DecodedLength(encoded: string): number {
  let length = encoded.length;
  while (length > 0 && encoded.charCodeAt(length - 1) === 0x3d) {
    length -= 1;
  }
  return Math.floor((length * 3) / 4);
}

interface StripContext {
  readonly output: unknown;
  served: ReadonlyArray<unknown> | undefined;
}

function isServed(context: StripContext, record: UnknownRecord): boolean {
  context.served ??= toolOutputImageBlocks(context.output);
  if (!context.served.includes(record)) return false;
  const data = readToolOutputImage(record)?.data;
  return data === undefined || data.length <= MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH;
}

function strip(
  value: unknown,
  key: string | undefined,
  context: StripContext,
  depth: number,
): unknown {
  if (depth > MAX_DEPTH || typeof value !== "object" || value === null) {
    return value;
  }
  if (Array.isArray(value)) {
    let next: Array<unknown> | undefined;
    for (let index = 0; index < value.length; index += 1) {
      const entry = value[index];
      const stripped = strip(entry, undefined, context, depth + 1);
      if (stripped !== entry) {
        next ??= value.slice();
        next[index] = stripped;
      }
    }
    return next ?? value;
  }
  const record = value as UnknownRecord;
  if (record.type === "image" && isServed(context, record)) return record;
  const imageBody = isImageBody(record, key);
  let next: UnknownRecord | undefined;
  let removedBody: string | undefined;
  for (const entryKey in record) {
    if (!Object.hasOwn(record, entryKey)) continue;
    const entry = record[entryKey];
    if (imageBody && IMAGE_BODY_KEYS.has(entryKey) && isBase64Body(entry)) {
      next ??= { ...record };
      delete next[entryKey];
      removedBody = entry;
      continue;
    }
    const stripped = strip(entry, entryKey, context, depth + 1);
    if (stripped !== entry) {
      next ??= { ...record };
      next[entryKey] = stripped;
    }
  }
  if (next !== undefined && removedBody !== undefined) {
    next.sizeBytes = base64DecodedLength(removedBody);
  }
  return next ?? record;
}

// Shorter encodings stay: the terminal shows them whole and they cost little.
const MIN_COMMAND_IMAGE_BASE64_LENGTH = 4096;
// Twelve bytes, the longest signature imageMimeTypeFromBytes reads.
const IMAGE_SIGNATURE_BASE64_LENGTH = 16;
const PNG_IEND = 0x49454e44;

function base64RunEnd(text: string, start: number, limit = text.length): number {
  let end = start;
  while (end < limit) {
    const code = text.charCodeAt(end);
    const isBase64 =
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a) ||
      (code >= 0x2f && code <= 0x39) ||
      code === 0x2b;
    if (!isBase64) break;
    end += 1;
  }
  return end;
}

function lineBreakLength(text: string, index: number): number {
  if (text.charCodeAt(index) === 0x0a) return 1;
  return text.charCodeAt(index) === 0x0d && text.charCodeAt(index + 1) === 0x0a ? 2 : 0;
}

/** A base64 encoding at `start`: one line, or lines of `width` characters as `base64` wraps them. */
interface EncodedImage {
  readonly text: string;
  readonly start: number;
  readonly width: number;
  readonly breakLength: number;
  /** Characters this scan may still read; failed attempts spend it, so the scan stays linear. */
  budget: number;
}

/** Eight bytes at a byte offset; a wrong guess about the wrapping fails here or at `encodedEnd`. */
function readBytes(image: EncodedImage, offset: number): Buffer | undefined {
  const first = Math.floor(offset / 3) * 4;
  let encoded = "";
  for (let char = first; char < first + IMAGE_SIGNATURE_BASE64_LENGTH; char += 1) {
    const position = image.start + char + Math.floor(char / image.width) * image.breakLength;
    if (position >= image.text.length) break;
    encoded += image.text[position];
  }
  image.budget -= IMAGE_SIGNATURE_BASE64_LENGTH;
  const bytes = Buffer.from(encoded, "base64");
  const at = offset % 3;
  return bytes.length < at + 8 ? undefined : bytes.subarray(at, at + 8);
}

/** The file size an image states about itself: text printed after the image is not part of it. */
function imageByteLength(image: EncodedImage, mimeType: string): number | undefined {
  if (mimeType === "image/webp") {
    const riff = readBytes(image, 0);
    return riff === undefined ? undefined : riff.readUInt32LE(4) + 8;
  }
  if (mimeType !== "image/png") return undefined;
  let offset = 8;
  while (image.budget > 0) {
    const chunk = readBytes(image, offset);
    if (chunk === undefined) return undefined;
    offset += 12 + chunk.readUInt32BE(0);
    if (chunk.readUInt32BE(4) === PNG_IEND) return offset;
  }
  return undefined;
}

/** Where an image of `byteLength` bytes ends, padding included, if all of it is in the output. */
function encodedEnd(image: EncodedImage, byteLength: number): number | undefined {
  const { text } = image;
  let remaining = Math.ceil((byteLength * 4) / 3);
  if (remaining < MIN_COMMAND_IMAGE_BASE64_LENGTH || remaining > text.length - image.start) {
    return undefined;
  }
  image.budget -= remaining;
  let position = image.start;
  while (true) {
    const lineLength = Math.min(remaining, image.width);
    if (base64RunEnd(text, position, position + lineLength) !== position + lineLength) {
      return undefined;
    }
    position += lineLength;
    remaining -= lineLength;
    if (remaining === 0) break;
    const breakLength = lineBreakLength(text, position);
    if (breakLength === 0) return undefined;
    position += breakLength;
  }
  const paddingEnd = position + ((3 - (byteLength % 3)) % 3);
  while (position < paddingEnd && text.charCodeAt(position) === 0x3d) position += 1;
  return position;
}

/** Replaces each base64 WebP or PNG a command printed (`base64 image.webp`), wrapped or not, with
 * a one-line note. Every other character of the output is kept, in order. */
function stripCommandOutputImageBase64(output: string): string {
  if (output.length < MIN_COMMAND_IMAGE_BASE64_LENGTH) return output;
  let stripped = "";
  let copiedTo = 0;
  let index = 0;
  let budget = output.length * 2;
  while (index < output.length && budget > 0) {
    const first = output.charCodeAt(index);
    const lineEnd = base64RunEnd(output, index);
    if (lineEnd === index) {
      index += 1;
      continue;
    }
    // WebP and PNG encodings start with U and i.
    const mimeType =
      lineEnd - index < IMAGE_SIGNATURE_BASE64_LENGTH || (first !== 0x55 && first !== 0x69)
        ? null
        : imageMimeTypeFromBytes(
            Buffer.from(output.slice(index, index + IMAGE_SIGNATURE_BASE64_LENGTH), "base64"),
          );
    if (mimeType === null) {
      index = lineEnd;
      continue;
    }
    const image: EncodedImage = {
      text: output,
      start: index,
      width: lineEnd - index,
      breakLength: lineBreakLength(output, lineEnd),
      budget,
    };
    const byteLength = imageByteLength(image, mimeType);
    const end = byteLength === undefined ? undefined : encodedEnd(image, byteLength);
    budget = image.budget;
    if (end === undefined) {
      index = lineEnd;
      continue;
    }
    stripped += `${output.slice(copiedTo, index)}[${mimeType} base64 omitted, ${byteLength} bytes]`;
    copiedTo = end;
    index = end;
  }
  return copiedTo === 0 ? output : stripped + output.slice(copiedTo);
}

/** Image bytes are stored twice; retain only size-limited toolOutputImageBlocks that are served.
 * A viewedImagePath previews the file itself, so its item serves none; context handoffs skip tools.
 * No client renders an image a command printed as base64, so command output keeps none. */
export function stripUnservedToolOutputImageBytes(
  item: OrchestrationV2TurnItem,
): OrchestrationV2TurnItem {
  if (item.type === "command_execution") {
    if (item.output === undefined) return item;
    const output = stripCommandOutputImageBase64(item.output);
    return output === item.output ? item : { ...item, output };
  }
  if (item.type !== "dynamic_tool" || typeof item.output !== "object" || item.output === null) {
    return item;
  }
  const served = viewedImagePreviewPath(item.viewedImagePath) === undefined ? undefined : [];
  const output = strip(item.output, undefined, { output: item.output, served }, 0);
  return output === item.output ? item : { ...item, output };
}
