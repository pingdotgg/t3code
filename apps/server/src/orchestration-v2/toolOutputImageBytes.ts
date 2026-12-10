import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import {
  MCP_APP_OUTPUT_KEY,
  readMcpAppReference,
  type McpAppReference,
} from "@t3tools/shared/mcpApp";
import { viewedImagePreviewPath } from "@t3tools/shared/mediaPreview";
import {
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
  readToolOutputImage,
  toolOutputImageBlocks,
} from "@t3tools/shared/toolOutput";

const IMAGE_MIME_KEYS = ["mimeType", "mime_type", "media_type", "type"] as const;
const UNAMBIGUOUS_IMAGE_BODY_KEYS = new Set([
  "b64_json",
  "image_base64",
  "imageBase64",
  "imageData",
]);
const IMAGE_BODY_KEYS = new Set(["data", "blob", "base64", ...UNAMBIGUOUS_IMAGE_BODY_KEYS]);
const MAX_DEPTH = 32;
const MIN_BODY_LENGTH = 64;
const MAX_INLINE_IMAGE_DATA_URI_BYTES = 16_384;
const MAX_MCP_APP_PAYLOAD_BYTES = 256 * 1024;
const BASE64_BODY = /^[A-Za-z0-9+/_-]+={0,2}$/;
const INLINE_IMAGE_DATA_URI_PREFIX = /data:image\//i;
const INLINE_IMAGE_DATA_URI =
  /data:(image\/[a-z0-9.+-]+)(?:;[a-z0-9.=+-]+)*;base64,([A-Za-z0-9+/_=-]+)/gi;

type UnknownRecord = Record<string, unknown>;

function stripLargeInlineImageDataUris(value: string): string {
  if (
    value.length <= MAX_INLINE_IMAGE_DATA_URI_BYTES ||
    !INLINE_IMAGE_DATA_URI_PREFIX.test(value)
  ) {
    return value;
  }
  let changed = false;
  const replaced = value.replace(
    INLINE_IMAGE_DATA_URI,
    (match, mimeType: string, encoded: string) => {
      if (match.length <= MAX_INLINE_IMAGE_DATA_URI_BYTES) return match;
      changed = true;
      const kb = Math.max(1, Math.round(base64DecodedLength(encoded) / 1024));
      return `[omitted inline ${mimeType.toLowerCase()} image (${kb} KB)]`;
    },
  );
  return changed ? replaced : value;
}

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
  if (typeof value === "string") {
    return stripLargeInlineImageDataUris(value);
  }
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
    if (
      (imageBody ? IMAGE_BODY_KEYS.has(entryKey) : UNAMBIGUOUS_IMAGE_BODY_KEYS.has(entryKey)) &&
      isBase64Body(entry)
    ) {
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

function fitsWithinJsonBudget(value: unknown, maxBytes: number): boolean {
  try {
    const json = JSON.stringify(value);
    return json !== undefined && Buffer.byteLength(json, "utf8") <= maxBytes;
  } catch {
    return false;
  }
}

function readValidMcpAppEnvelope(
  output: unknown,
): { readonly app: McpAppReference; readonly record: UnknownRecord } | undefined {
  if (typeof output !== "object" || output === null || Array.isArray(output)) return undefined;
  const record = output as UnknownRecord;
  if (!(MCP_APP_OUTPUT_KEY in record) || !("result" in record)) return undefined;
  const app = readMcpAppReference(record[MCP_APP_OUTPUT_KEY]);
  return app === undefined ? undefined : { app, record };
}

/** Image bytes are stored twice; retain only size-limited toolOutputImageBlocks that are served,
 * MCP app payloads within the 256 KiB detail budget, and replace oversized inline base64 image
 * data URIs with bounded placeholders. A viewedImagePath previews the file itself, so its item
 * serves none; context handoffs skip tools. */
export function stripUnservedToolOutputImageBytes(
  item: OrchestrationV2TurnItem,
): OrchestrationV2TurnItem {
  if (item.type === "command_execution") {
    if (item.output === undefined) return item;
    const output = stripLargeInlineImageDataUris(item.output);
    return output === item.output ? item : { ...item, output };
  }
  if (item.type !== "dynamic_tool") {
    return item;
  }
  const served = viewedImagePreviewPath(item.viewedImagePath) === undefined ? undefined : [];
  const mcpAppEnvelope = readValidMcpAppEnvelope(item.output);
  if (mcpAppEnvelope !== undefined) {
    const { app, record } = mcpAppEnvelope;
    const keepResult = fitsWithinJsonBudget(
      { [MCP_APP_OUTPUT_KEY]: app, result: record.result },
      MAX_MCP_APP_PAYLOAD_BYTES,
    );
    let output: unknown = item.output;
    if (!keepResult) {
      output = strip(item.output, undefined, { output: item.output, served }, 0);
    } else if (!fitsWithinJsonBudget(record, MAX_MCP_APP_PAYLOAD_BYTES)) {
      let next: UnknownRecord | undefined;
      for (const entryKey in record) {
        if (!Object.hasOwn(record, entryKey) || entryKey === "result") continue;
        const entry = record[entryKey];
        const stripped = strip(entry, entryKey, { output: item.output, served }, 1);
        if (stripped !== entry) {
          next ??= { ...record };
          next[entryKey] = stripped;
        }
      }
      output = next ?? record;
    }
    const input =
      item.input === undefined ||
      item.input === null ||
      fitsWithinJsonBudget(item.input, MAX_MCP_APP_PAYLOAD_BYTES)
        ? item.input
        : strip(item.input, undefined, { output: undefined, served: [] }, 0);
    return output === item.output && input === item.input ? item : { ...item, input, output };
  }
  const output =
    item.output === undefined || item.output === null
      ? item.output
      : strip(item.output, undefined, { output: item.output, served }, 0);
  const input =
    item.input === undefined || item.input === null
      ? item.input
      : strip(item.input, undefined, { output: undefined, served: [] }, 0);
  return output === item.output && input === item.input ? item : { ...item, input, output };
}
