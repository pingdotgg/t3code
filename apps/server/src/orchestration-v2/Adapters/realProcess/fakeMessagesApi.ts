// @effect-diagnostics nodeBuiltinImport:off -- the fake API is a plain loopback HTTP server the real CLI calls.
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as NodeHttp from "node:http";

export interface FakeMessagesRequest {
  readonly seq: number;
  readonly method: string;
  readonly path: string;
  readonly body: string;
  readonly apiKey: string | undefined;
  readonly authorization: string | undefined;
  readonly status: number;
}

export interface FakeMessagesApi {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly requests: Effect.Effect<ReadonlyArray<FakeMessagesRequest>>;
  /** Messages requests (POST /v1/messages, not count_tokens) with `seq` above `afterSeq`. */
  readonly modelRequestsAfter: (
    afterSeq: number,
  ) => Effect.Effect<ReadonlyArray<FakeMessagesRequest>>;
  readonly lastSeq: Effect.Effect<number>;
  readonly setReplyText: (text: string) => Effect.Effect<void>;
}

const MESSAGES_PATH = "/v1/messages";
const COUNT_TOKENS_PATH = "/v1/messages/count_tokens";

const headerValue = (value: string | ReadonlyArray<string> | undefined) =>
  typeof value === "string" ? value : value?.[0];

const decodeMessagesBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      model: Schema.optional(Schema.Unknown),
      stream: Schema.optional(Schema.Unknown),
    }),
  ),
);

const requestShape = (body: string) => {
  const decoded = Option.getOrUndefined(decodeMessagesBody(body));
  return {
    model: typeof decoded?.model === "string" ? decoded.model : "claude-sonnet-4-6",
    stream: decoded?.stream === true,
  };
};

const usage = { input_tokens: 100, output_tokens: 4 } as const;
const cacheUsage = { cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } as const;

const sseEvent = (name: string, data: object) =>
  `event: ${name}\ndata: ${JSON.stringify({ type: name, ...data })}\n\n`;

const streamedReply = (id: string, model: string, text: string) =>
  HttpServerResponse.stream(
    Stream.make(
      sseEvent("message_start", {
        message: {
          id,
          type: "message",
          role: "assistant",
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { ...usage, ...cacheUsage, output_tokens: 1 },
        },
      }),
      sseEvent("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
      sseEvent("content_block_delta", { index: 0, delta: { type: "text_delta", text } }),
      sseEvent("content_block_stop", { index: 0 }),
      sseEvent("message_delta", {
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: usage.output_tokens },
      }),
      sseEvent("message_stop", {}),
    ).pipe(Stream.encodeText),
    { contentType: "text/event-stream", headers: { "cache-control": "no-cache" } },
  );

const jsonReply = (id: string, model: string, text: string) =>
  HttpServerResponse.jsonUnsafe({
    id,
    type: "message",
    role: "assistant",
    model,
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { ...usage, ...cacheUsage },
  });

/** A loopback Anthropic Messages API that answers every model request with the current reply text. */
export const serveFakeMessagesApi = Effect.fn("FakeMessagesApi.serve")(function* (options?: {
  readonly replyText?: string;
}) {
  const random = yield* SecureRandom.SecureRandom;
  const apiKey = `sk-ant-fake-${yield* random.uuidV4()}`;
  const requests = yield* Ref.make<ReadonlyArray<FakeMessagesRequest>>([]);
  const replyText = yield* Ref.make(options?.replyText ?? "Probe reply.");

  const app = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const path = new URL(request.url, "http://127.0.0.1").pathname;
    const body = yield* request.text.pipe(Effect.orElseSucceed(() => ""));
    const requestApiKey = headerValue(request.headers["x-api-key"]);
    const authorization = headerValue(request.headers["authorization"]);
    // A key other than the fake's own, or any bearer token, means a real login reached the CLI.
    const authorized = requestApiKey === apiKey && authorization === undefined;
    const known =
      request.method === "POST" && (path === MESSAGES_PATH || path === COUNT_TOKENS_PATH);
    const status = !authorized ? 401 : known ? 200 : 404;
    const seq = yield* Ref.modify(requests, (recorded) => {
      const next = recorded.length + 1;
      return [
        next,
        [
          ...recorded,
          {
            seq: next,
            method: request.method,
            path,
            body,
            apiKey: requestApiKey,
            authorization,
            status,
          },
        ],
      ] as const;
    });
    if (status === 401) {
      return HttpServerResponse.jsonUnsafe(
        {
          type: "error",
          error: { type: "authentication_error", message: "invalid x-api-key" },
        },
        { status },
      );
    }
    if (status === 404) {
      return HttpServerResponse.jsonUnsafe(
        { type: "error", error: { type: "not_found_error", message: path } },
        { status },
      );
    }
    if (path === COUNT_TOKENS_PATH) return HttpServerResponse.jsonUnsafe({ input_tokens: 100 });
    const text = yield* Ref.get(replyText);
    const id = `msg_probe_${seq}`;
    const { model, stream } = requestShape(body);
    return stream ? streamedReply(id, model, text) : jsonReply(id, model, text);
  });

  const server = yield* Layer.build(
    NodeHttpServer.layer(() => NodeHttp.createServer(), { port: 0, host: "127.0.0.1" }),
  );
  const port = yield* Effect.gen(function* () {
    yield* HttpServer.serveEffect(Effect.interruptible(app));
    const { address } = yield* HttpServer.HttpServer;
    return address._tag === "UnixPathAddress"
      ? yield* Effect.die("the fake Messages API has no TCP address")
      : address.port;
  }).pipe(Effect.provide(server));

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    apiKey,
    requests: Ref.get(requests),
    modelRequestsAfter: (afterSeq) =>
      Ref.get(requests).pipe(
        Effect.map((recorded) =>
          recorded.filter(
            (entry) =>
              entry.seq > afterSeq && entry.method === "POST" && entry.path === MESSAGES_PATH,
          ),
        ),
      ),
    lastSeq: Ref.get(requests).pipe(Effect.map((recorded) => recorded.length)),
    setReplyText: (text) => Ref.set(replyText, text),
  } satisfies FakeMessagesApi;
});
