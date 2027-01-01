import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import { none, type Many } from "stream-chain/defs.js";
import { Assembler } from "stream-json/core/assembler.js";
import * as StreamJson from "stream-json/core/parser.js";
import type { ParserOptions, Token } from "stream-json/core/parser.js";

type JsonPath = ReadonlyArray<string | number | null>;

export function createTranscriptJsonSelector(schema: { readonly ast: SchemaAST.AST }) {
  const ast = SchemaAST.toEncoded(schema.ast);
  const includes = (node: SchemaAST.AST, path: JsonPath, index: number): boolean => {
    if (index === path.length) return true;
    switch (node._tag) {
      case "Objects":
        if (node.indexSignatures.length > 0) return true;
        return node.propertySignatures.some(
          (property) =>
            String(property.name) === path[index] && includes(property.type, path, index + 1),
        );
      case "Arrays": {
        const key = path[index];
        if (typeof key !== "number") return true;
        const element = node.elements[key];
        if (element) return includes(element, path, index + 1);
        return node.rest.length === 0 || node.rest.some((item) => includes(item, path, index + 1));
      }
      case "Union":
        return node.types.some((type) => includes(type, path, index));
      case "Suspend":
        return includes(node.thunk(), path, index);
      case "Unknown":
      case "Any":
      case "ObjectKeyword":
      case "Declaration":
        return true;
      default:
        return false;
    }
  };
  return (path: JsonPath) => includes(ast, path, 0);
}

export class TranscriptJsonLimitError extends Schema.TaggedError<TranscriptJsonLimitError>()(
  "TranscriptJsonLimitError",
  { message: Schema.String },
) {}

const STRING_SPECIAL = /["\\\x00-\x1f]/g;
const UNICODE_ESCAPE = /\\u[\da-fA-F]{4}/y;

// Stops at the closing quote or anything the tokenizer must judge: a raw control character,
// or an escape that is invalid or split across writes.
function skipStringContent(chunk: string, start: number) {
  let i = start;
  let plainRun = 0;
  while (i < chunk.length) {
    const code = chunk.charCodeAt(i);
    if (code < 32 || code === 34) break;
    if (code !== 92) {
      i++;
      // Regex search is faster on long plain runs such as base64, slower between dense escapes.
      if (++plainRun === 32) {
        STRING_SPECIAL.lastIndex = i;
        if (!STRING_SPECIAL.test(chunk)) return chunk.length;
        i = STRING_SPECIAL.lastIndex - 1;
        plainRun = 0;
      }
      continue;
    }
    plainRun = 0;
    const escape = chunk[i + 1];
    if (escape !== undefined && '"\\/bfnrt'.includes(escape)) {
      i += 2;
      continue;
    }
    UNICODE_ESCAPE.lastIndex = i;
    if (!UNICODE_ESCAPE.test(chunk)) break;
    i += 6;
  }
  return i;
}

export function createTranscriptJsonReader(
  reserve: (bytes: number) => void,
  selectPath: (path: JsonPath) => boolean,
  options?: {
    readonly maxDepth?: number;
    // Reports each selected top-level string field as soon as it ends, before the record does.
    readonly onTopLevelString?: (key: string, value: string) => void;
  },
) {
  // 3.6.0 omits the synchronous tokenizer from types; parser() adds an unnecessary async generator.
  const { jsonParser } = StreamJson as typeof StreamJson & {
    jsonParser: (
      options: ParserOptions,
    ) => (input: string | typeof none) => Many<Token> | typeof none;
  };
  const tokenize = jsonParser({ packValues: false });
  const assembler = new Assembler();
  let key: string | null = null;
  let keySelected = false;
  let value = "";
  let depth = 0;
  let complete = false;
  let malformed = false;

  const assemble = (token: Token) => {
    reserve(
      64 + ("value" in token && typeof token.value === "string" ? token.value.length * 2 : 0),
    );
    switch (token.name) {
      case "startString":
      case "startNumber":
        value = "";
        break;
      case "stringChunk":
      case "numberChunk":
        value += token.value;
        break;
      case "endString":
        assembler.consume({ name: "stringValue", value });
        value = "";
        break;
      case "endNumber":
        assembler.consume({ name: "numberValue", value });
        value = "";
        break;
      default:
        assembler.consume(token);
    }
  };
  // Preserve actual keys; adjacent duplicates share a path, but JSON.parse keeps the last value.
  const stack: Array<{ path: JsonPath; key: string | number | null; selected: boolean }> = [];
  let selectedValue = false;
  let discardingString = false;
  let tokenizerMayBuffer = false;
  const startValue = () => {
    const parent = stack.at(-1);
    const path = parent?.selected ? [...parent.path, parent.key] : [];
    const selected = (parent?.selected ?? true) && selectPath(path);
    if (selected && typeof parent?.key === "string") {
      assemble({ name: "keyValue", value: parent.key });
    }
    return { path, selected };
  };
  const endValue = () => {
    const parent = stack.at(-1);
    if (parent && typeof parent.key === "number") parent.key++;
  };
  const selectToken = (token: Token | typeof none) => {
    if (token === none) return;
    switch (token.name) {
      case "keyValue": {
        const parent = stack.at(-1);
        if (parent) parent.key = token.value;
        return;
      }
      case "startObject":
      case "startArray": {
        const frame = startValue();
        stack.push({ ...frame, key: token.name === "startArray" ? 0 : null });
        if (frame.selected) assemble(token);
        return;
      }
      case "endObject":
      case "endArray":
        if (stack.pop()?.selected) assemble(token);
        endValue();
        return;
      case "startString":
      case "startNumber":
        selectedValue = startValue().selected;
        discardingString = token.name === "startString" && !selectedValue;
        if (selectedValue) assemble(token);
        return;
      case "endString":
      case "endNumber":
        discardingString = false;
        if (selectedValue) {
          const parent = stack[0];
          if (token.name === "endString" && stack.length === 1 && typeof parent?.key === "string") {
            options?.onTopLevelString?.(parent.key, value);
          }
          assemble(token);
        }
        endValue();
        return;
      case "nullValue":
      case "trueValue":
      case "falseValue":
        if (startValue().selected) assemble(token);
        endValue();
        return;
      default:
        if (selectedValue) assemble(token);
    }
  };
  const consume = (input: string | typeof none) => {
    if (malformed) return;
    try {
      const tokens = tokenize(input);
      tokenizerMayBuffer = tokens === none;
      if (tokens === none) return;
      for (const token of tokens.values) {
        if (token.name === "startObject" || token.name === "startArray") {
          if (++depth > (options?.maxDepth ?? 128))
            throw new TranscriptJsonLimitError({
              message: "Transcript JSON nesting exceeds the depth limit",
            });
        } else if (token.name === "endObject" || token.name === "endArray") {
          if (--depth === 0) complete = true;
        }
        if (token.name === "startKey") {
          key = "";
          keySelected = stack.at(-1)?.selected !== false;
        } else if (token.name === "stringChunk" && key !== null) {
          if (keySelected) {
            reserve(token.value.length * 2);
            key += token.value;
          }
        } else if (token.name === "endKey") {
          selectToken({ name: "keyValue", value: key ?? "" });
          key = null;
          keySelected = false;
        } else {
          selectToken(token);
        }
      }
    } catch (cause) {
      if (cause instanceof Error && cause.message.startsWith("Parser ")) {
        malformed = true;
      } else {
        throw cause;
      }
    }
  };
  const write = (chunk: string) => {
    let start = 0;
    // The tokenizer may hold a split escape. Fed single characters, it emits a token exactly when
    // that buffer empties, and rejects an invalid escape within six.
    while (discardingString && tokenizerMayBuffer && !malformed && start < chunk.length) {
      consume(chunk.charAt(start++));
    }
    if (discardingString && !tokenizerMayBuffer) start = skipStringContent(chunk, start);
    if (start === chunk.length) return;
    consume(chunk.slice(start));
    tokenizerMayBuffer = true;
  };
  return {
    write,
    finish: (): unknown => {
      consume(none);
      if (malformed || !complete) return undefined;
      selectToken(none);
      return assembler.done ? assembler.current : undefined;
    },
  };
}
