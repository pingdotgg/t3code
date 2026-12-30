/** Claude keeps MCP tools behind a search, and each search costs a Tandem bubble a model round. */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

/** What nearly every bubble uses. */
const BUBBLE_TOOLS: ReadonlySet<string> = new Set([
  "desktop_observe",
  "desktop_act",
  "tandem_read_screen",
  "tandem_speak_reply",
  "t3_messaging_contacts",
  "t3_messaging_send",
]);

const decodeListReply = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.StructWithRest(
      Schema.Struct({
        result: Schema.StructWithRest(
          Schema.Struct({
            tools: Schema.Array(
              Schema.StructWithRest(
                Schema.Struct({
                  name: Schema.String,
                  inputSchema: Schema.Unknown,
                  _meta: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
                }),
                [Schema.Record(Schema.String, Schema.Unknown)],
              ),
            ),
          }),
          [Schema.Record(Schema.String, Schema.Unknown)],
        ),
      }),
      [Schema.Record(Schema.String, Schema.Unknown)],
    ),
  ),
);

/** The line with its tools marked, or undefined when it lists none of them. */
const marked = (line: string) => {
  const data = line.startsWith("data:");
  const reply = Option.getOrUndefined(decodeListReply(data ? line.slice(5) : line));
  if (reply === undefined || !reply.result.tools.some(({ name }) => BUBBLE_TOOLS.has(name))) {
    return undefined;
  }
  const tools = reply.result.tools.map((tool) =>
    BUBBLE_TOOLS.has(tool.name)
      ? { ...tool, _meta: { ...tool._meta, "anthropic/alwaysLoad": true } }
      : tool,
  );
  const text = JSON.stringify({ ...reply, result: { ...reply.result, tools } });
  return data ? `data: ${text}` : text;
};

/**
 * Has Claude load a bubble's usual tools at once. The mark is in the list itself, as a thread's
 * other tools, permissions and process are the same whether it is a bubble or was made a thread.
 */
export const withBubbleTools =
  (isBubble: Effect.Effect<boolean>) =>
  (
    response: HttpServerResponse.HttpServerResponse,
  ): Effect.Effect<HttpServerResponse.HttpServerResponse> => {
    // Effect's HTTP transport emits whole JSON-RPC messages per chunk.
    const mark = (chunk: Uint8Array) => {
      const text = new TextDecoder().decode(chunk);
      if (!text.includes('"tools":[')) return Effect.succeed(chunk);
      const lines = text.split("\n").map((line) => [line, marked(line)] as const);
      return lines.every(([, one]) => one === undefined)
        ? Effect.succeed(chunk)
        : Effect.map(isBubble, (bubble) =>
            bubble
              ? new TextEncoder().encode(lines.map(([line, one]) => one ?? line).join("\n"))
              : chunk,
          );
    };
    const { body } = response;
    if (body._tag === "Uint8Array") {
      return Effect.map(mark(body.body), (bytes) =>
        bytes === body.body
          ? response
          : HttpServerResponse.setBody(response, HttpBody.uint8Array(bytes, body.contentType)),
      );
    }
    return Effect.succeed(
      body._tag === "Stream"
        ? HttpServerResponse.setBody(
            response,
            HttpBody.stream(Stream.mapEffect(body.stream, mark), body.contentType),
          )
        : response,
    );
  };
