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

function base64RunEnd(text: string, start: number): number {
  let end = start;
  while (end < text.length) {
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

function lineBreakEnd(text: string, index: number): number {
  if (text.charCodeAt(index) === 0x0a) return index + 1;
  return text.charCodeAt(index) === 0x0d && text.charCodeAt(index + 1) === 0x0a ? index + 2 : index;
}

function paddingEnd(text: string, index: number): number {
  let end = index;
  while (end < index + 2 && text.charCodeAt(end) === 0x3d) end += 1;
  return end;
}

function imageSignatureMimeType(text: string, start: number): string | null {
  // PNG, JPEG, GIF and WebP encodings start with i, /, R and U.
  const first = text.charCodeAt(start);
  if (first !== 0x69 && first !== 0x2f && first !== 0x52 && first !== 0x55) return null;
  return imageMimeTypeFromBytes(
    Buffer.from(text.slice(start, start + IMAGE_SIGNATURE_BASE64_LENGTH), "base64"),
  );
}

/** Replaces each base64 image a command printed (`base64 image.webp`), wrapped or not, with a
 * one-line note. Every other character of the output is kept, in order. One pass over the text. */
function stripCommandOutputImageBase64(output: string): string {
  if (output.length < MIN_COMMAND_IMAGE_BASE64_LENGTH) return output;
  let stripped = "";
  let copiedTo = 0;
  let index = 0;
  while (index < output.length) {
    let lineEnd = base64RunEnd(output, index);
    if (lineEnd === index) {
      index += 1;
      continue;
    }
    const lineLength = lineEnd - index;
    const mimeType =
      lineLength < IMAGE_SIGNATURE_BASE64_LENGTH ? null : imageSignatureMimeType(output, index);
    if (mimeType === null) {
      index = lineEnd;
      continue;
    }
    let end = paddingEnd(output, lineEnd);
    let encodedLength = lineLength;
    // A line this long is a whole unwrapped encoding; the next line is other output.
    while (lineLength < MIN_COMMAND_IMAGE_BASE64_LENGTH && end === lineEnd) {
      const next = lineBreakEnd(output, end);
      const nextEnd = base64RunEnd(output, next);
      const nextPaddedEnd = paddingEnd(output, nextEnd);
      // A continuation is a whole line: text such as `FAIL: ...` after the image is not one.
      const isWholeLine =
        nextPaddedEnd === output.length || lineBreakEnd(output, nextPaddedEnd) !== nextPaddedEnd;
      if (next === end || nextEnd === next || !isWholeLine) break;
      // base64 wraps to equal lines. A shorter last line is told from a word such as `done`
      // only by its padding, so an unpadded one stays in the output.
      const isLastLine = nextPaddedEnd !== nextEnd;
      const fits = isLastLine
        ? nextPaddedEnd - next <= lineLength && (encodedLength + nextPaddedEnd - next) % 4 === 0
        : nextEnd - next === lineLength;
      if (!fits) break;
      end = nextPaddedEnd;
      encodedLength += nextEnd - next;
      lineEnd = nextEnd;
    }
    if (encodedLength >= MIN_COMMAND_IMAGE_BASE64_LENGTH) {
      const sizeBytes = Math.floor((encodedLength * 3) / 4);
      stripped += `${output.slice(copiedTo, index)}[${mimeType} base64 omitted, ${sizeBytes} bytes]`;
      copiedTo = end;
    }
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
