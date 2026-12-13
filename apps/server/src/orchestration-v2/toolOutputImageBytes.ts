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
/** Shorter base64 in command output is left alone; it costs little to store. */
const MIN_COMMAND_IMAGE_BASE64_LENGTH = 1024;
/** 16 base64 characters decode to the 12 bytes the WebP signature needs. */
const IMAGE_SIGNATURE_BASE64_LENGTH = 16;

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

function isBase64Character(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0x2b ||
    code === 0x2f ||
    code === 0x2d ||
    code === 0x5f ||
    code === 0x3d
  );
}

function base64SegmentEnd(text: string, start: number): number {
  let end = start;
  while (end < text.length && isBase64Character(text.charCodeAt(end))) end += 1;
  return end;
}

function lineBreakEnd(text: string, index: number): number {
  if (text.charCodeAt(index) === 0x0a) return index + 1;
  if (text.charCodeAt(index) === 0x0d && text.charCodeAt(index + 1) === 0x0a) return index + 2;
  return -1;
}

/** Replaces image base64 a command printed (`base64 -w0`, or wrapped `base64`) with its size.
 * Clients only ever see the output's tail as text, so the bytes are never served. One linear pass. */
function stripCommandOutputImageBase64(output: string): string {
  if (output.length < MIN_COMMAND_IMAGE_BASE64_LENGTH) return output;
  let stripped = "";
  let copied = 0;
  let index = 0;
  while (index < output.length) {
    if (!isBase64Character(output.charCodeAt(index))) {
      index += 1;
      continue;
    }
    const start = index;
    let end = base64SegmentEnd(output, start);
    const width = end - start;
    let bodyLength = width;
    let lastLineStart = start;
    // Wrapped base64 repeats one line width; a shorter line is the last one.
    while (end - lastLineStart === width) {
      const next = lineBreakEnd(output, end);
      if (next === -1) break;
      const nextEnd = base64SegmentEnd(output, next);
      if (nextEnd === next || nextEnd - next > width) break;
      bodyLength += nextEnd - next;
      lastLineStart = next;
      end = nextEnd;
    }
    index = end;
    if (bodyLength < MIN_COMMAND_IMAGE_BASE64_LENGTH || width < IMAGE_SIGNATURE_BASE64_LENGTH) {
      continue;
    }
    const mimeType = imageMimeTypeFromBytes(
      Buffer.from(output.slice(start, start + IMAGE_SIGNATURE_BASE64_LENGTH), "base64"),
    );
    if (mimeType === null) continue;
    let padding = 0;
    while (padding < 2 && output.charCodeAt(end - 1 - padding) === 0x3d) padding += 1;
    const sizeBytes = Math.floor(((bodyLength - padding) * 3) / 4);
    stripped += `${output.slice(copied, start)}[${mimeType} base64 omitted: ${sizeBytes} bytes]`;
    copied = end;
  }
  return copied === 0 ? output : stripped + output.slice(copied);
}

/** Image bytes are stored twice; retain only size-limited toolOutputImageBlocks that are served.
 * A viewedImagePath previews the file itself, so its item serves none; context handoffs skip tools. */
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
