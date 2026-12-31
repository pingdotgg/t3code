import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Stream from "effect/Stream";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { isJsonObject, parseKeepingNumbers } from "./antigravityToolCall.ts";

/** Only a schema's own `enum` is an array; a property that is named `enum` holds a schema. */
const dropEmptyEnumValues = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(dropEmptyEnumValues);
  if (!isJsonObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, entry]) => {
      if (key !== "enum" || !Array.isArray(entry)) return [[key, dropEmptyEnumValues(entry)]];
      const kept = entry.filter((item) => item !== "");
      return kept.length === 0 ? [] : [[key, kept]];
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
const rewriteMessage = (text: string) => Option.getOrElse(rewrite(text), () => text);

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

/** Whether a body may ask for a server's tools. */
export const mayListTools = (body: Uint8Array) =>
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
