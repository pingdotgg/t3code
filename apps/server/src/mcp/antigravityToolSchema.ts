import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Pull from "effect/Pull";
import * as Stream from "effect/Stream";

const RawJson = JSON as unknown as {
  rawJSON(text: string): object;
  isRawJSON(value: unknown): boolean;
};

const keepNumberText = (_key: string, value: unknown, context?: { source?: string }) =>
  typeof value === "number" && context?.source !== undefined
    ? RawJson.rawJSON(context.source)
    : value;

const SCHEMA_MAP_KEYS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
]);

const SINGLE_SCHEMA_KEYS = new Set([
  "additionalProperties",
  "additionalItems",
  "unevaluatedProperties",
  "unevaluatedItems",
  "contains",
  "not",
  "if",
  "then",
  "else",
  "propertyNames",
  "contentSchema",
]);

const SCHEMA_ARRAY_KEYS = new Set(["anyOf", "oneOf", "allOf", "prefixItems"]);

const SSE_BLOCK_DELIMITER = /\r\n\r\n|\r\r\n|\n\r\n|\r\n\n|\n\n|\r\r/;
const SSE_BLOCK_SPLIT = /(\r\n\r\n|\r\r\n|\n\r\n|\r\n\n|\n\n|\r\r)/;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Predicate.isReadonlyObject(value) && !Array.isArray(value) && !RawJson.isRawJSON(value);

const setOwn = (target: Record<string, unknown>, key: string, value: unknown) => {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
};

const sanitizeSchemaArray = (items: ReadonlyArray<unknown>): ReadonlyArray<unknown> => {
  let changed = false;
  const next = items.map((item) => {
    const cleaned = sanitizeSchema(item);
    if (cleaned !== item) changed = true;
    return cleaned;
  });
  return changed ? next : items;
};

const sanitizeSchemaMap = (
  record: Record<string, unknown>,
  allowArrayEntries = false,
): Record<string, unknown> => {
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    const cleaned = allowArrayEntries && Array.isArray(value) ? value : sanitizeSchema(value);
    if (cleaned !== value) changed = true;
    setOwn(next, key, cleaned);
  }
  return changed ? next : record;
};

const sanitizeSchema = (value: unknown): unknown => {
  if (!isPlainObject(value)) return value;
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === "enum" && Array.isArray(entry)) {
      const filtered = entry.filter((item) => item !== "");
      if (filtered.length !== entry.length) {
        changed = true;
        if (filtered.length > 0) setOwn(next, key, filtered);
        continue;
      }
      setOwn(next, key, entry);
      continue;
    }
    let cleaned = entry;
    if (SCHEMA_MAP_KEYS.has(key) && isPlainObject(entry)) {
      cleaned = sanitizeSchemaMap(entry);
    } else if (key === "dependencies" && isPlainObject(entry)) {
      cleaned = sanitizeSchemaMap(entry, true);
    } else if (SINGLE_SCHEMA_KEYS.has(key)) {
      cleaned = sanitizeSchema(entry);
    } else if (key === "items") {
      cleaned = Array.isArray(entry) ? sanitizeSchemaArray(entry) : sanitizeSchema(entry);
    } else if (SCHEMA_ARRAY_KEYS.has(key) && Array.isArray(entry)) {
      cleaned = sanitizeSchemaArray(entry);
    }
    if (cleaned !== entry) changed = true;
    setOwn(next, key, cleaned);
  }
  return changed ? next : value;
};

const parseJson = Option.liftThrowable((text: string): unknown => JSON.parse(text, keepNumberText));

const rewriteMessage = (message: unknown, requestIds: ReadonlySet<string>): unknown => {
  if (!isPlainObject(message)) return message;
  if (!("id" in message) || !requestIds.has(JSON.stringify(message.id))) return message;
  if (!isPlainObject(message.result) || !Array.isArray(message.result.tools)) return message;
  let changed = false;
  const tools = message.result.tools.map((tool: unknown) => {
    if (!isPlainObject(tool) || !("inputSchema" in tool)) return tool;
    const cleaned = sanitizeSchema(tool.inputSchema);
    if (cleaned === tool.inputSchema) return tool;
    changed = true;
    return { ...tool, inputSchema: cleaned };
  });
  return changed ? { ...message, result: { ...message.result, tools } } : message;
};

const rewriteToolsListJson = (
  text: string,
  requestIds: ReadonlySet<string>,
): string | undefined => {
  const parsed = Option.getOrUndefined(parseJson(text));
  if (parsed === undefined) return undefined;
  if (Array.isArray(parsed)) {
    let changed = false;
    const next = parsed.map((entry: unknown) => {
      const rewritten = rewriteMessage(entry, requestIds);
      if (rewritten !== entry) changed = true;
      return rewritten;
    });
    return changed ? JSON.stringify(next) : undefined;
  }
  const rewritten = rewriteMessage(parsed, requestIds);
  return rewritten !== parsed ? JSON.stringify(rewritten) : undefined;
};

const rewriteSseBlock = (block: string, requestIds: ReadonlySet<string>): string | undefined => {
  const eol = block.includes("\r\n") ? "\r\n" : block.includes("\n") ? "\n" : "\r";
  const lines = block.split(/\r\n|\n|\r/);
  const dataValues: Array<string> = [];
  let firstDataLine = -1;
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex]!;
    if (line === "data" || line.startsWith("data:")) {
      if (firstDataLine === -1) firstDataLine = lineIndex;
      const after = line.slice(5);
      dataValues.push(after.startsWith(" ") ? after.slice(1) : after);
    }
  }
  if (firstDataLine === -1) return undefined;
  const rewritten = rewriteToolsListJson(dataValues.join("\n"), requestIds);
  if (rewritten === undefined) return undefined;
  const nextLines: Array<string> = [];
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex]!;
    if (lineIndex === firstDataLine) {
      nextLines.push(`data: ${rewritten}`);
    } else if (line !== "data" && !line.startsWith("data:")) {
      nextLines.push(line);
    }
  }
  return nextLines.join(eol);
};

const rewriteToolsListSse = (text: string, requestIds: ReadonlySet<string>): string | undefined => {
  const parts = text.split(SSE_BLOCK_SPLIT);
  let changed = false;
  for (let index = 0; index < parts.length; index += 2) {
    const block = parts[index]!;
    if (block.length === 0) continue;
    const rewritten = rewriteSseBlock(block, requestIds);
    if (rewritten === undefined) continue;
    changed = true;
    parts[index] = rewritten;
  }
  return changed ? parts.join("") : undefined;
};

const exceedsBytes = (text: string, maxBytes: number) =>
  text.length > maxBytes || (text.length * 3 > maxBytes && Buffer.byteLength(text) > maxBytes);

const mediaType = (contentType: string | undefined) =>
  contentType?.split(";", 1)[0]?.trim().toLowerCase();

export const isJsonContentType = (contentType: string | undefined) =>
  mediaType(contentType) === "application/json";

export const isSseContentType = (contentType: string | undefined) =>
  mediaType(contentType) === "text/event-stream";

export const isToolsListContentType = (contentType: string | undefined) =>
  isJsonContentType(contentType) || isSseContentType(contentType);

/** Extracts serialized JSON-RPC IDs for any `tools/list` call in a single or batch request body. */
export const toolsListRequestIds = (body: Uint8Array): ReadonlySet<string> | undefined => {
  const buf = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (!buf.includes("tools") || !buf.includes("list")) return undefined;
  const parsed = Option.getOrUndefined(parseJson(new TextDecoder().decode(body)));
  if (parsed === undefined) return undefined;
  const ids = new Set<string>();
  const collect = (entry: unknown) => {
    if (
      isPlainObject(entry) &&
      entry.method === "tools/list" &&
      "id" in entry &&
      entry.id !== undefined
    ) {
      ids.add(JSON.stringify(entry.id));
    }
  };
  if (Array.isArray(parsed)) {
    for (const entry of parsed) collect(entry);
  } else {
    collect(parsed);
  }
  return ids.size > 0 ? ids : undefined;
};

/**
 * Gemini rejects MCP function declarations whose JSON Schema `enum` contains an empty string `""`.
 * Strips `""` from `tools/list` input schemas (deleting `enum` if it would become empty), returning
 * `undefined` when nothing changed or the payload cannot be parsed.
 */
export const stripEmptyEnumsFromToolsListResponse = (
  body: Uint8Array,
  contentType: string | undefined,
  requestIds: ReadonlySet<string>,
): Uint8Array | undefined => {
  const type = mediaType(contentType);
  const text = new TextDecoder().decode(body);
  const rewritten =
    type === "application/json"
      ? rewriteToolsListJson(text, requestIds)
      : type === "text/event-stream"
        ? rewriteToolsListSse(text, requestIds)
        : undefined;
  return rewritten === undefined ? undefined : new TextEncoder().encode(rewritten);
};

/**
 * Streams an SSE response event-by-event so server-to-client requests and progress notifications
 * flush immediately, while sanitizing matching `tools/list` frames up to `maxBlockBytes` per block.
 */
export const sanitizeSseToolsListStream = <E, R>(
  stream: Stream.Stream<Uint8Array, E, R>,
  requestIds: ReadonlySet<string>,
  maxBlockBytes: number,
): Stream.Stream<Uint8Array, E, R> =>
  Stream.transformPull(stream, (pull) =>
    Effect.sync(() => {
      const decoder = new TextDecoder();
      const encoder = new TextEncoder();
      let buffered = "";
      let passthroughBlock = false;
      let passthroughTail = "";
      let finished = false;

      const drainCompleteBlocks = (out: Array<Uint8Array>) => {
        while (true) {
          const match = SSE_BLOCK_DELIMITER.exec(buffered);
          if (match === null) break;
          const block = buffered.slice(0, match.index);
          const delimiter = match[0];
          buffered = buffered.slice(match.index + delimiter.length);
          const rewritten =
            block.length > 0 && !exceedsBytes(block, maxBlockBytes)
              ? rewriteSseBlock(block, requestIds)
              : undefined;
          out.push(encoder.encode((rewritten ?? block) + delimiter));
        }
        if (buffered.length > 0 && exceedsBytes(buffered, maxBlockBytes)) {
          out.push(encoder.encode(buffered));
          passthroughTail = buffered.slice(-3);
          buffered = "";
          passthroughBlock = true;
        }
      };

      const feedText = (text: string, out: Array<Uint8Array>) => {
        if (text.length === 0) return;
        let remaining = text;
        if (passthroughBlock) {
          const probe = passthroughTail + remaining;
          const match = SSE_BLOCK_DELIMITER.exec(probe);
          if (match === null) {
            out.push(encoder.encode(remaining));
            passthroughTail = probe.slice(-3);
            return;
          }
          const cut = match.index + match[0].length - passthroughTail.length;
          out.push(encoder.encode(remaining.slice(0, cut)));
          passthroughBlock = false;
          passthroughTail = "";
          remaining = remaining.slice(cut);
          if (remaining.length === 0) return;
        }
        buffered += remaining;
        drainCompleteBlocks(out);
      };

      const next: Pull.Pull<Arr.NonEmptyReadonlyArray<Uint8Array>, E> = Effect.gen(function* () {
        if (finished) return yield* Cause.done();
        while (true) {
          const chunks = yield* Pull.catchDone(pull, () => Effect.undefined);
          const out: Array<Uint8Array> = [];
          if (chunks === undefined) {
            finished = true;
            const trailing = decoder.decode();
            if (trailing.length > 0) feedText(trailing, out);
            if (buffered.length > 0) {
              const rewritten = !exceedsBytes(buffered, maxBlockBytes)
                ? rewriteSseBlock(buffered, requestIds)
                : undefined;
              out.push(encoder.encode(rewritten ?? buffered));
              buffered = "";
            }
            if (Arr.isArrayNonEmpty(out)) return out;
            return yield* Cause.done();
          }
          for (const chunk of chunks) {
            feedText(decoder.decode(chunk, { stream: true }), out);
          }
          if (Arr.isArrayNonEmpty(out)) return out;
        }
      });

      return next;
    }),
  );
