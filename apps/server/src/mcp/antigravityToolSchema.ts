import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Stream from "effect/Stream";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { isJsonObject, parseKeepingNumbers } from "./antigravityToolCall.ts";

/** Keywords that hold values an argument is compared with or filled from, not schemas. */
const LITERAL_KEYWORDS = new Set(["const", "default", "examples"]);
/** Keywords that hold schemas under names the server chose, which may match a keyword. */
const NAMED_SCHEMA_KEYWORDS = new Set([
  "properties",
  "patternProperties",
  "dependentSchemas",
  "dependencies",
  "$defs",
  "definitions",
]);

const dropEmptyEnumValues = (schema: unknown): unknown => {
  if (Array.isArray(schema)) return schema.map(dropEmptyEnumValues);
  if (!isJsonObject(schema)) return schema;
  return Object.fromEntries(
    Object.entries(schema).flatMap(([key, entry]) => {
      if (LITERAL_KEYWORDS.has(key)) return [[key, entry]];
      if (key === "enum" && Array.isArray(entry)) {
        const kept = entry.filter((item) => item !== "");
        return kept.length === 0 && entry.length > 0 ? [] : [[key, kept]];
      }
      if (NAMED_SCHEMA_KEYWORDS.has(key) && isJsonObject(entry)) {
        const named = Object.entries(entry).map(([name, value]) => [
          name,
          dropEmptyEnumValues(value),
        ]);
        return [[key, Object.fromEntries(named)]];
      }
      return [[key, dropEmptyEnumValues(entry)]];
    }),
  );
};

const rewrite = Option.liftThrowable((text: string) => {
  const message = parseKeepingNumbers(text);
  if (!isJsonObject(message) || !isJsonObject(message.result)) return text;
  const { tools } = message.result;
  if (!Array.isArray(tools)) return text;
  return JSON.stringify({
    ...message,
    result: {
      ...message.result,
      tools: tools.map((tool: unknown) =>
        isJsonObject(tool) && Predicate.hasProperty(tool, "inputSchema")
          ? { ...tool, inputSchema: dropEmptyEnumValues(tool.inputSchema) }
          : tool,
      ),
    },
  });
});
// Most lists hold no empty string at all and pass through unparsed.
const rewriteMessage = (text: string) =>
  text.includes('""') ? Option.getOrElse(rewrite(text), () => text) : text;

const rewriteJson = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(Stream.decodeText, Stream.mkString, Effect.map(rewriteMessage), Stream.fromEffect);

// By line, so an event the server sends before the list still arrives at once.
const rewriteEvents = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.map((line) =>
      line.startsWith("data:")
        ? `data: ${rewriteMessage(line.slice(5).replace(/^ /, ""))}\n`
        : `${line}\n`,
    ),
  );

/** A request for a list carries a cursor at most; larger bodies are calls and are not searched. */
const MAX_LIST_REQUEST_BYTES = 64 * 1024;

/** Whether a body may ask for a server's tools. */
export const mayListTools = (body: Uint8Array) =>
  body.byteLength <= MAX_LIST_REQUEST_BYTES &&
  Buffer.from(body.buffer, body.byteOffset, body.byteLength).includes('"tools/list"');

/**
 * Gemini refuses every request of a session in which one tool's schema has an empty string in an
 * `enum`. Without the value the agent can still leave the argument out.
 */
export const withoutEmptyEnumValues = (
  response: HttpServerResponse.HttpServerResponse,
): HttpServerResponse.HttpServerResponse => {
  const { body } = response;
  const contentType = response.headers["content-type"];
  const mediaType = contentType?.split(";", 1)[0]?.trim().toLowerCase();
  const rewriteBody =
    mediaType === "application/json"
      ? rewriteJson
      : mediaType === "text/event-stream"
        ? rewriteEvents
        : undefined;
  if (rewriteBody === undefined || (body._tag !== "Stream" && body._tag !== "Uint8Array")) {
    return response;
  }
  const source = body._tag === "Stream" ? body.stream : Stream.succeed(body.body);
  return HttpServerResponse.setBody(
    response,
    HttpBody.stream(rewriteBody(source).pipe(Stream.encodeText), contentType),
  );
};
