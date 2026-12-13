import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import { readImageDimensions } from "@t3tools/shared/imageDimensions";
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

const MAX_COMMAND_IMAGE_CHARS = 256 * 1024;
const COMMAND_WEBP = /(?<![A-Za-z0-9+/])UklGR[A-Za-z0-9+/]*={0,2}/g;

function boundCommandWebp(encoded: string): string {
  let offset = 0;
  let output = "";
  while (encoded.length - offset > MAX_COMMAND_IMAGE_CHARS && encoded.startsWith("UklGR", offset)) {
    const header = Buffer.from(encoded.slice(offset, offset + 40), "base64");
    const dimensions = readImageDimensions(header);
    if (!dimensions) break;

    // A provider can truncate stdout, or another image or diagnostic can follow without a newline.
    const fileBytes = header.readUInt32LE(4) + 8;
    let length = Math.min(encoded.length - offset, Math.ceil((fileBytes * 4) / 3));
    while (length % 4 !== 0 && encoded[offset + length] === "=") length++;
    output +=
      length <= MAX_COMMAND_IMAGE_CHARS
        ? encoded.slice(offset, offset + length)
        : `[WebP ${dimensions.width}x${dimensions.height}, ${length} base64 characters omitted]`;
    offset += length;
  }
  return output + encoded.slice(offset);
}

/** Image bytes are stored twice; retain only size-limited toolOutputImageBlocks that are served.
 * A viewedImagePath previews the file itself, so its item serves none; context handoffs skip tools.
 * Command output serves no previews, so large raw WebP base64 in it becomes a size marker. */
export function stripUnservedToolOutputImageBytes(
  item: OrchestrationV2TurnItem,
): OrchestrationV2TurnItem {
  if (item.type === "command_execution") {
    if (!item.output || item.output.length <= MAX_COMMAND_IMAGE_CHARS) return item;
    const output = item.output.replace(COMMAND_WEBP, boundCommandWebp);
    return output === item.output ? item : { ...item, output };
  }
  if (item.type !== "dynamic_tool" || typeof item.output !== "object" || item.output === null) {
    return item;
  }
  const served = viewedImagePreviewPath(item.viewedImagePath) === undefined ? undefined : [];
  const output = strip(item.output, undefined, { output: item.output, served }, 0);
  return output === item.output ? item : { ...item, output };
}
