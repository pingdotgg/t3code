import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { MCP_APP_OUTPUT_KEY, readMcpAppReference } from "@t3tools/shared/mcpApp";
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
const IMAGE_DATA_URL_PREFIX = /^data:image\/[\w.+-]{1,64};base64,/i;
const BASE64_CHARS = new Uint8Array(128);
for (const char of "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/_-") {
  BASE64_CHARS[char.charCodeAt(0)] = 1;
}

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

function unpaddedLength(value: string): number {
  return value.length - (value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0);
}

// A whole-body regexp can overflow the stack during provider event ingestion.
function isBase64Body(value: unknown): value is string {
  if (typeof value !== "string" || value.length < MIN_BODY_LENGTH) return false;
  const length = unpaddedLength(value);
  for (let index = 0; index < length; index++) {
    if (!BASE64_CHARS[value.charCodeAt(index)]) return false;
  }
  return true;
}

// With viewedImagePath previewing the file, a data:image URL anywhere repeats its bytes.
function imageDataUrlBody(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const prefix = IMAGE_DATA_URL_PREFIX.exec(value);
  if (prefix === null) return undefined;
  const body = value.slice(prefix[0].length);
  return isBase64Body(body) ? body : undefined;
}

// An MCP app receives `result` as its tool result, so those images are served too.
function servedImageSource(output: object): unknown {
  return "result" in output &&
    MCP_APP_OUTPUT_KEY in output &&
    readMcpAppReference(output[MCP_APP_OUTPUT_KEY]) !== undefined
    ? output.result
    : output;
}

interface StripContext {
  readonly output: unknown;
  readonly stripDataUrls: boolean;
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
    const dataUrlBody = context.stripDataUrls ? imageDataUrlBody(entry) : undefined;
    if (dataUrlBody !== undefined) {
      next ??= { ...record };
      delete next[entryKey];
      removedBody = dataUrlBody;
      continue;
    }
    const stripped = strip(entry, entryKey, context, depth + 1);
    if (stripped !== entry) {
      next ??= { ...record };
      next[entryKey] = stripped;
    }
  }
  if (next !== undefined && removedBody !== undefined) {
    next.sizeBytes = Math.floor((unpaddedLength(removedBody) * 3) / 4);
  }
  return next ?? record;
}

/** Image bytes are stored twice; retain only size-limited toolOutputImageBlocks that are served.
 * A viewedImagePath previews the file itself, so its item serves none; context handoffs skip tools. */
export function stripUnservedToolOutputImageBytes(
  item: OrchestrationV2TurnItem,
): OrchestrationV2TurnItem {
  if (item.type !== "dynamic_tool" || typeof item.output !== "object" || item.output === null) {
    return item;
  }
  const served = viewedImagePreviewPath(item.viewedImagePath) === undefined ? undefined : [];
  const output = strip(
    item.output,
    undefined,
    { output: servedImageSource(item.output), stripDataUrls: served !== undefined, served },
    0,
  );
  return output === item.output ? item : { ...item, output };
}
