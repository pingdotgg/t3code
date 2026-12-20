import type { TextGeneratorKind, TextGeneratorModel } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { type HttpClient, HttpClientRequest } from "effect/http";

import {
  GENERATE_TIMEOUT,
  LIST_MODELS_TIMEOUT,
  type SseStreamReader,
  type TextGeneratorConnection,
  TextGeneratorRequestError,
  completedText,
  decodeReply,
  endpoint,
  parseEventJson,
  readInlineSseError,
  sendJson,
  streamCompletion,
  withTimeout,
} from "./textGeneratorHttp.ts";

export { type TextGeneratorConnection, TextGeneratorRequestError };

export interface TextGeneratorDriver {
  readonly kind: TextGeneratorKind;
  readonly generate: (
    connection: TextGeneratorConnection,
    model: string,
    prompt: string,
    system?: string,
  ) => Effect.Effect<string, TextGeneratorRequestError, HttpClient.HttpClient>;
  readonly generateStream: (
    connection: TextGeneratorConnection,
    model: string,
    prompt: string,
    system?: string,
  ) => Stream.Stream<string, TextGeneratorRequestError, HttpClient.HttpClient>;
  readonly listModels: (
    connection: TextGeneratorConnection,
  ) => Effect.Effect<
    ReadonlyArray<TextGeneratorModel>,
    TextGeneratorRequestError,
    HttpClient.HttpClient
  >;
}

const MAX_MODEL_PAGES = 10;

const sortModels = (models: Iterable<TextGeneratorModel>) =>
  [...models].sort((left, right) => left.id.localeCompare(right.id));

const readModel = (entry: { readonly id: string; readonly name?: string | null | undefined }) => {
  const id = entry.id.trim();
  return id ? { id, name: entry.name?.trim() || id } : undefined;
};

const ChatCompletion = Schema.Struct({
  choices: Schema.Array(
    Schema.Struct({
      finish_reason: Schema.optional(Schema.NullOr(Schema.String)),
      message: Schema.Struct({ content: Schema.optional(Schema.NullOr(Schema.String)) }),
    }),
  ),
});
const ChatCompletionChunk = Schema.Struct({
  choices: Schema.Array(
    Schema.Struct({
      finish_reason: Schema.optional(Schema.NullOr(Schema.String)),
      delta: Schema.optional(
        Schema.NullOr(Schema.Struct({ content: Schema.optional(Schema.NullOr(Schema.String)) })),
      ),
    }),
  ),
});
const OpenAIModelList = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({ id: Schema.String, name: Schema.optional(Schema.NullOr(Schema.String)) }),
  ),
});

const openAIChatRequest = (
  connection: TextGeneratorConnection,
  model: string,
  prompt: string,
  system: string | undefined,
  stream: boolean,
) => {
  let request = HttpClientRequest.post(endpoint(connection, "/chat/completions")).pipe(
    HttpClientRequest.bodyJsonUnsafe({
      model,
      ...(stream ? { stream: true } : {}),
      messages: [
        ...(system ? [{ role: "system", content: system }] : []),
        { role: "user", content: prompt },
      ],
    }),
  );
  if (stream) {
    request = HttpClientRequest.setHeader(request, "accept", "text/event-stream, application/json");
  }
  return connection.apiKey ? HttpClientRequest.bearerToken(request, connection.apiKey) : request;
};

const readOpenAICompletion = (label: string, completion: typeof ChatCompletion.Type) => {
  const choice = completion.choices[0];
  return completedText(label, choice?.message.content, choice?.finish_reason);
};

const openAICompatibleReader = (label: string): SseStreamReader => {
  let finishReason: string | null | undefined;
  return {
    finishReason: () => finishReason,
    readEvent: Effect.fnUntraced(function* (event) {
      const data = event.data.trim();
      if (!data) return {};
      if (data === "[DONE]") return { done: true };
      const parsed = yield* parseEventJson(label, data);
      const inlineError = readInlineSseError(label, event, parsed);
      if (inlineError) return yield* inlineError;
      const chunk = yield* decodeReply(label, ChatCompletionChunk, parsed);
      const choice = chunk.choices[0];
      if (choice?.finish_reason) finishReason = choice.finish_reason;
      const text = choice?.delta?.content;
      return text ? { text } : {};
    }),
  };
};

const openAICompatible: TextGeneratorDriver = {
  kind: "openaiCompatible",
  generate: (connection, model, prompt, system) =>
    sendJson(
      connection.label,
      openAIChatRequest(connection, model, prompt, system, false),
      ChatCompletion,
    ).pipe(
      Effect.flatMap((completion) => readOpenAICompletion(connection.label, completion)),
      withTimeout(connection.label, GENERATE_TIMEOUT),
    ),
  generateStream: (connection, model, prompt, system) =>
    streamCompletion({
      label: connection.label,
      request: openAIChatRequest(connection, model, prompt, system, true),
      fallbackSchema: ChatCompletion,
      readFallback: (completion) => readOpenAICompletion(connection.label, completion),
      createReader: () => openAICompatibleReader(connection.label),
    }),
  listModels: (connection) => {
    const { label } = connection;
    let request = HttpClientRequest.get(endpoint(connection, "/models"));
    if (connection.apiKey) request = HttpClientRequest.bearerToken(request, connection.apiKey);
    return sendJson(label, request, OpenAIModelList).pipe(
      Effect.map((list) => sortModels(list.data.flatMap((entry) => readModel(entry) ?? []))),
      withTimeout(label, LIST_MODELS_TIMEOUT),
    );
  },
};

const ANTHROPIC_VERSION = "2023-06-01";
const AnthropicMessage = Schema.Struct({
  stop_reason: Schema.optional(Schema.NullOr(Schema.String)),
  content: Schema.Array(
    Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.NullOr(Schema.String)) }),
  ),
});
const AnthropicStreamEvent = Schema.Struct({
  type: Schema.String,
  message: Schema.optional(
    Schema.Struct({ stop_reason: Schema.optional(Schema.NullOr(Schema.String)) }),
  ),
  content_block: Schema.optional(
    Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) }),
  ),
  delta: Schema.optional(
    Schema.Struct({
      type: Schema.optional(Schema.String),
      text: Schema.optional(Schema.String),
      stop_reason: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
});
const AnthropicModelPage = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      display_name: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
  has_more: Schema.optional(Schema.Boolean),
  last_id: Schema.optional(Schema.NullOr(Schema.String)),
});

const anthropicRequest = (request: HttpClientRequest.HttpClientRequest, apiKey: string) =>
  request.pipe(
    HttpClientRequest.setHeader("x-api-key", apiKey),
    HttpClientRequest.setHeader("anthropic-version", ANTHROPIC_VERSION),
  );

const anthropicMessageRequest = (
  connection: TextGeneratorConnection,
  model: string,
  prompt: string,
  system: string | undefined,
  stream: boolean,
) => {
  let request = anthropicRequest(
    HttpClientRequest.post(endpoint(connection, "/messages")).pipe(
      HttpClientRequest.bodyJsonUnsafe({
        model,
        max_tokens: 8192,
        ...(stream ? { stream: true } : {}),
        ...(system ? { system } : {}),
        messages: [{ role: "user", content: prompt }],
      }),
    ),
    connection.apiKey,
  );
  if (stream) {
    request = HttpClientRequest.setHeader(request, "accept", "text/event-stream, application/json");
  }
  return request;
};

const readAnthropicMessage = (label: string, message: typeof AnthropicMessage.Type) => {
  const text = message.content
    .flatMap((block) => (block.type === "text" && block.text ? [block.text] : []))
    .join("");
  return completedText(label, text, message.stop_reason);
};

const anthropicReader = (label: string): SseStreamReader => {
  let finishReason: string | null | undefined;
  return {
    finishReason: () => finishReason,
    readEvent: Effect.fnUntraced(function* (event) {
      const data = event.data.trim();
      if (!data) return {};
      const parsed = yield* parseEventJson(label, data);
      const inlineError = readInlineSseError(label, event, parsed);
      if (inlineError) return yield* inlineError;
      const frame = yield* decodeReply(label, AnthropicStreamEvent, parsed);
      if (frame.type === "message_stop") return { done: true };
      if (frame.type === "message_start" && frame.message?.stop_reason) {
        finishReason = frame.message.stop_reason;
      } else if (frame.type === "message_delta" && frame.delta?.stop_reason) {
        finishReason = frame.delta.stop_reason;
      } else if (frame.type === "content_block_start" && frame.content_block?.type === "text") {
        if (frame.content_block.text) return { text: frame.content_block.text };
      } else if (frame.type === "content_block_delta" && frame.delta?.type === "text_delta") {
        if (frame.delta.text) return { text: frame.delta.text };
      }
      return {};
    }),
  };
};

const anthropic: TextGeneratorDriver = {
  kind: "anthropic",
  generate: (connection, model, prompt, system) =>
    sendJson(
      connection.label,
      anthropicMessageRequest(connection, model, prompt, system, false),
      AnthropicMessage,
    ).pipe(
      Effect.flatMap((message) => readAnthropicMessage(connection.label, message)),
      withTimeout(connection.label, GENERATE_TIMEOUT),
    ),
  generateStream: (connection, model, prompt, system) =>
    streamCompletion({
      label: connection.label,
      request: anthropicMessageRequest(connection, model, prompt, system, true),
      fallbackSchema: AnthropicMessage,
      readFallback: (message) => readAnthropicMessage(connection.label, message),
      createReader: () => anthropicReader(connection.label),
    }),
  listModels: Effect.fn("TextGenerator.anthropic.listModels")(
    function* (connection) {
      const { label } = connection;
      const models = new Map<string, TextGeneratorModel>();
      let after: string | undefined;
      for (let page = 0; page < MAX_MODEL_PAGES; page++) {
        let request = HttpClientRequest.get(endpoint(connection, "/models")).pipe(
          HttpClientRequest.setUrlParam("limit", "1000"),
        );
        if (after) request = HttpClientRequest.setUrlParam(request, "after_id", after);
        const result = yield* sendJson(
          label,
          anthropicRequest(request, connection.apiKey),
          AnthropicModelPage,
        );
        for (const entry of result.data) {
          const model = readModel({ id: entry.id, name: entry.display_name });
          if (model) models.set(model.id, model);
        }
        if (!result.has_more || !result.last_id || result.last_id === after) break;
        after = result.last_id;
      }
      return sortModels(models.values());
    },
    (effect, connection) => effect.pipe(withTimeout(connection.label, LIST_MODELS_TIMEOUT)),
  ),
};

export const TEXT_GENERATOR_DRIVERS: Readonly<Record<TextGeneratorKind, TextGeneratorDriver>> = {
  openaiCompatible: openAICompatible,
  anthropic,
};
