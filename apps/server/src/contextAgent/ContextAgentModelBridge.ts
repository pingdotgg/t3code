/**
 * Local OpenAI-compatible bridge over T3 providers/text generators, synced into `context-agent` so
 * Goals, self-improvement, memory interpretation, and reviews can run on T3-registered models.
 * @module ca-desktop/contextAgent/ContextAgentModelBridge
 */
import {
  ContextAgentAccountCommand,
  isProviderTextGenerationCapable,
  type ModelSelection,
  ProviderInstanceId,
  textGeneratorForSelection,
} from "@t3tools/contracts";
import {
  ContextAgentApp,
  ContextAgentDriver,
  readContextAgentAccounts,
  runContextAgentAccountCommand,
} from "@t3tools/provider-context-agent/server";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import {
  HttpClient,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import * as NetAddress from "effect/net/NetAddress";

import { parseBearerToken } from "../auth/EnvironmentAuth.ts";
import { CONTEXT_AGENT_BRIDGE_PATH } from "../httpCors.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import { FollowedContextAgentApp, followContextAgentApp } from "./ContextAgentAccounts.ts";

const T3_PROVIDERS_ENDPOINT_LABEL = "T3 Providers";
const BRIDGE_V1_PREFIX = `${CONTEXT_AGENT_BRIDGE_PATH}/v1`;
const BRIDGE_MODEL_CONTEXT_WINDOW = 200_000;
const BRIDGE_MODEL_OUTPUT_BUDGET = 16_384;
const TOOL_CALL_BLOCK_PATTERN = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g;
const NO_STORE_HEADERS = { "cache-control": "no-store" } as const;

interface BridgeModelEntry {
  readonly id: string;
  readonly object: "model";
  readonly context_length: number;
}

interface ParsedToolCall {
  readonly index: number;
  readonly id: string;
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly arguments: string;
  };
}

interface ParsedBridgeOutput {
  readonly content: string | null;
  readonly toolCalls: ReadonlyArray<ParsedToolCall>;
}

const ChatToolFunctionSchema = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.NullOr(Schema.String)),
  parameters: Schema.optional(Schema.Unknown),
});

const ChatToolSchema = Schema.Struct({
  type: Schema.String,
  function: ChatToolFunctionSchema,
});

const ChatMessageToolCallSchema = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.String)),
  type: Schema.optional(Schema.NullOr(Schema.String)),
  function: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        name: Schema.optional(Schema.NullOr(Schema.String)),
        arguments: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
});

const ChatContentPartSchema = Schema.Struct({
  type: Schema.String,
  text: Schema.optional(Schema.NullOr(Schema.String)),
});

const ChatMessageSchema = Schema.Struct({
  role: Schema.String,
  content: Schema.optional(
    Schema.NullOr(Schema.Union([Schema.String, Schema.Array(ChatContentPartSchema)])),
  ),
  tool_call_id: Schema.optional(Schema.NullOr(Schema.String)),
  tool_calls: Schema.optional(Schema.NullOr(Schema.Array(ChatMessageToolCallSchema))),
});

const ChatCompletionRequestSchema = Schema.Struct({
  model: Schema.String,
  messages: Schema.Array(ChatMessageSchema),
  tools: Schema.optional(Schema.NullOr(Schema.Array(ChatToolSchema))),
  stream: Schema.optional(Schema.NullOr(Schema.Boolean)),
});

type ChatCompletionRequest = typeof ChatCompletionRequestSchema.Type;
const decodeChatCompletionRequest = Schema.decodeUnknownEffect(ChatCompletionRequestSchema);

export class BridgeAuth extends Context.Service<BridgeAuth, { readonly token: string }>()(
  "ca-desktop/contextAgent/ContextAgentModelBridge/BridgeAuth",
) {
  static readonly layer = Layer.effect(
    BridgeAuth,
    Effect.gen(function* () {
      const random = yield* SecureRandom.SecureRandom;
      const bytes = yield* random.randomBytes(32);
      return { token: Buffer.from(bytes).toString("base64url") };
    }),
  );
}

function parseBridgeModelId(
  modelId: string,
): { readonly instanceId: ProviderInstanceId; readonly model: string } | null {
  const slash = modelId.indexOf("/");
  if (slash <= 0 || slash >= modelId.length - 1) return null;
  const instanceId = modelId.slice(0, slash).trim();
  const model = modelId.slice(slash + 1).trim();
  if (!instanceId || !model) return null;
  return { instanceId: ProviderInstanceId.make(instanceId), model };
}

function messageText(content: ChatCompletionRequest["messages"][number]["content"]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      part.type === "text" && typeof part.text === "string" ? part.text : "[attachment]",
    )
    .join("\n");
}

function formatBridgePrompt(request: ChatCompletionRequest): string {
  const turns = request.messages.map((message) => {
    const body = messageText(message.content);
    if (message.role === "system" || message.role === "developer") {
      return `[System]\n${body}`;
    }
    if (message.role === "assistant") {
      const calls = (message.tool_calls ?? []).flatMap((call) => {
        const name = call.function?.name;
        if (!name) return [];
        const args = call.function?.arguments ?? "{}";
        const id = call.id ?? "call";
        return [`Called tool ${name} (id=${id}): ${args}`];
      });
      const combined = [body, ...calls].filter((part) => part.trim().length > 0).join("\n");
      return `[Assistant]\n${combined}`;
    }
    if (message.role === "tool") {
      const callId = message.tool_call_id ?? "unknown";
      return `[Tool Result id=${callId}]\n${body}`;
    }
    return `[User]\n${body}`;
  });

  const tools = request.tools ?? [];
  const toolSection =
    tools.length === 0
      ? ""
      : [
          "",
          "<available_tools>",
          ...tools.map((tool) =>
            JSON.stringify({
              name: tool.function.name,
              description: tool.function.description ?? "",
              parameters: tool.function.parameters ?? {},
            }),
          ),
          "</available_tools>",
          "",
          "Tool calling protocol:",
          '- To call one or more tools above, output one <tool_call>{"name":"<tool_name>","arguments":{...}}</tool_call> block per call inside your response.',
          "- If you do not need to call a tool, write your normal assistant reply.",
        ].join("\n");

  return [
    "Act as the AI assistant continuing the conversation below.",
    ...turns,
    toolSection,
    "",
    'Put your complete assistant reply (including any <tool_call>...</tool_call> blocks verbatim, without modifying them) directly into the `"transcription"` string field of the required JSON response.',
  ]
    .filter((line) => line !== undefined)
    .join("\n\n");
}

function parseToolCallJson(
  raw: string,
): { readonly name: string; readonly arguments: string } | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    if (typeof record.name !== "string" || record.name.trim().length === 0) return null;
    const serializedArgs =
      typeof record.arguments === "string"
        ? record.arguments
        : JSON.stringify(record.arguments ?? {});
    return { name: record.name.trim(), arguments: serializedArgs };
  } catch {
    return null;
  }
}

function parseBridgeAssistantOutput(rawText: string, hasTools: boolean): ParsedBridgeOutput {
  if (!hasTools) {
    return { content: rawText, toolCalls: [] };
  }
  const toolCalls: Array<ParsedToolCall> = [];
  for (const match of rawText.matchAll(TOOL_CALL_BLOCK_PATTERN)) {
    const block = match[1];
    if (!block) continue;
    const parsed = parseToolCallJson(block);
    if (parsed === null) continue;
    toolCalls.push({
      index: toolCalls.length,
      id: `call_${toolCalls.length}`,
      type: "function",
      function: parsed,
    });
  }
  if (toolCalls.length === 0) {
    return { content: rawText, toolCalls: [] };
  }
  const stripped = rawText.replace(TOOL_CALL_BLOCK_PATTERN, "").trim();
  return {
    content: stripped.length > 0 ? stripped : null,
    toolCalls,
  };
}

const openAiError = (status: number, message: string, type: string) =>
  HttpServerResponse.jsonUnsafe(
    { error: { message, type } },
    { status, headers: NO_STORE_HEADERS },
  );

const authorizeBridgeRequest = (
  request: HttpServerRequest.HttpServerRequest,
  expectedToken: string,
) => {
  // Never serve browser Origin requests on the local bridge.
  if (request.headers.origin !== undefined) {
    return HttpServerResponse.empty({ status: 403, headers: NO_STORE_HEADERS });
  }
  const presented = parseBearerToken(request);
  if (presented === null || presented !== expectedToken) {
    return openAiError(401, "Invalid bridge bearer token.", "authentication_error");
  }
  return null;
};

const listBridgeModels = Effect.fn("ContextAgentModelBridge.listBridgeModels")(function* (deps: {
  readonly instances: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"];
  readonly serverSettings: ServerSettings.ServerSettingsService["Service"];
  readonly textGenerators: TextGenerators.TextGenerators["Service"];
}) {
  const { instances, serverSettings, textGenerators } = deps;

  const providerInstances = yield* instances.listInstances;
  const snapshots = yield* Effect.forEach(
    providerInstances.filter((instance) => instance.driverKind !== ContextAgentDriver.driverKind),
    (instance) => instance.snapshot.getSnapshot.pipe(Effect.option),
    { concurrency: "unbounded" },
  );

  const modelsById = new Map<string, BridgeModelEntry>();
  for (const maybeSnapshot of snapshots) {
    if (Option.isNone(maybeSnapshot)) continue;
    const snapshot = maybeSnapshot.value;
    if (!snapshot.enabled || !isProviderTextGenerationCapable(snapshot)) continue;
    for (const model of snapshot.models) {
      if (model.supportsTextGeneration === false) continue;
      const id = `${snapshot.instanceId}/${model.slug}`;
      if (!modelsById.has(id)) {
        modelsById.set(id, {
          id,
          object: "model",
          context_length: BRIDGE_MODEL_CONTEXT_WINDOW,
        });
      }
    }
  }

  const settings = yield* serverSettings.getSettings.pipe(Effect.option);
  if (Option.isSome(settings)) {
    const enabledGenerators = Object.entries(settings.value.textGenerators).filter(
      ([, config]) => config.enabled,
    );
    yield* Effect.forEach(
      enabledGenerators,
      ([rawId]) =>
        textGenerators.listModels({ id: ProviderInstanceId.make(rawId) }).pipe(
          Effect.option,
          Effect.timeoutOption("5 seconds"),
          Effect.map(Option.flatten),
          Effect.tap((listed) =>
            Effect.sync(() => {
              if (Option.isNone(listed)) return;
              for (const model of listed.value.models) {
                const id = `${rawId}/${model.id}`;
                if (!modelsById.has(id)) {
                  modelsById.set(id, {
                    id,
                    object: "model",
                    context_length: BRIDGE_MODEL_CONTEXT_WINDOW,
                  });
                }
              }
            }),
          ),
          Effect.ignore,
        ),
      { concurrency: "unbounded" },
    );
  }

  return [...modelsById.values()];
});

const sseChunk = (payload: object) =>
  new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`);
const SSE_DONE = new TextEncoder().encode("data: [DONE]\n\n");

export const layerRoutes = Layer.effectDiscard(
  Effect.gen(function* () {
    const router = yield* HttpRouter.HttpRouter;
    const auth = yield* BridgeAuth;
    const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const textGenerators = yield* TextGenerators.TextGenerators;
    const textGeneration = yield* TextGeneration.TextGeneration;
    const fileSystem = yield* FileSystem.FileSystem;

    yield* router.add(
      "GET",
      `${BRIDGE_V1_PREFIX}/models`,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const denied = authorizeBridgeRequest(request, auth.token);
        if (denied !== null) return denied;
        const data = yield* listBridgeModels({ instances, serverSettings, textGenerators });
        return HttpServerResponse.jsonUnsafe(
          { object: "list", data },
          { headers: NO_STORE_HEADERS },
        );
      }),
    );

    yield* router.add(
      "POST",
      `${BRIDGE_V1_PREFIX}/chat/completions`,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const denied = authorizeBridgeRequest(request, auth.token);
        if (denied !== null) return denied;

        const rawBody = yield* request.json.pipe(Effect.option);
        if (Option.isNone(rawBody)) {
          return openAiError(400, "Invalid JSON request body.", "invalid_request_error");
        }
        const decoded = yield* decodeChatCompletionRequest(rawBody.value).pipe(Effect.option);
        if (Option.isNone(decoded)) {
          return openAiError(400, "Invalid Chat Completions payload.", "invalid_request_error");
        }
        const body = decoded.value;
        const parsedModel = parseBridgeModelId(body.model);
        if (parsedModel === null) {
          return openAiError(
            400,
            `Bridge model must be '<instanceId>/<modelSlug>', got '${body.model}'.`,
            "invalid_request_error",
          );
        }

        const targetInstance = yield* instances.getInstance(parsedModel.instanceId);
        const targetSnapshot =
          targetInstance && targetInstance.driverKind !== ContextAgentDriver.driverKind
            ? yield* targetInstance.snapshot.getSnapshot.pipe(Effect.option)
            : Option.none();
        const settings = yield* serverSettings.getSettings.pipe(Effect.option);
        const targetGenerator = Option.flatMap(settings, (current) =>
          Option.fromUndefinedOr(textGeneratorForSelection(current, parsedModel.instanceId)),
        );

        const providerUsable =
          Option.isSome(targetSnapshot) &&
          targetSnapshot.value.enabled &&
          isProviderTextGenerationCapable(targetSnapshot.value);
        const generatorUsable = Option.isSome(targetGenerator) && targetGenerator.value.enabled;
        if (!providerUsable && !generatorUsable) {
          return openAiError(
            404,
            `Model '${body.model}' is not available on an enabled T3 provider or text generator.`,
            "model_not_found",
          );
        }

        const modelSelection: ModelSelection = {
          instanceId: parsedModel.instanceId,
          model: parsedModel.model,
        };
        const bridgePrompt = formatBridgePrompt(body);

        const generated = yield* Effect.scoped(
          Effect.gen(function* () {
            const cwd = yield* fileSystem.makeTempDirectoryScoped({
              prefix: "t3-context-agent-bridge-",
            });
            return yield* textGeneration.generateTranscriptionPostProcessing({
              cwd,
              prompt: bridgePrompt,
              modelSelection,
            });
          }),
        ).pipe(Effect.result);

        if (Result.isFailure(generated)) {
          yield* Effect.logWarning("Context-agent T3 bridge text generation failed", {
            model: body.model,
            cause: generated.failure.message,
          });
          return openAiError(502, generated.failure.message, "server_error");
        }

        const parsed = parseBridgeAssistantOutput(
          generated.success.transcription,
          (body.tools?.length ?? 0) > 0,
        );
        const finishReason = parsed.toolCalls.length > 0 ? "tool_calls" : "stop";
        const nowMs = yield* Clock.currentTimeMillis;
        const responseId = `chatcmpl-t3-${nowMs}`;
        const created = Math.floor(nowMs / 1000);

        if (body.stream !== true) {
          return HttpServerResponse.jsonUnsafe(
            {
              id: responseId,
              object: "chat.completion",
              created,
              model: body.model,
              choices: [
                {
                  index: 0,
                  message: {
                    role: "assistant",
                    content: parsed.content,
                    ...(parsed.toolCalls.length > 0 ? { tool_calls: parsed.toolCalls } : {}),
                  },
                  finish_reason: finishReason,
                },
              ],
              usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
            },
            { headers: NO_STORE_HEADERS },
          );
        }

        const chunks: Array<Uint8Array> = [
          sseChunk({
            id: responseId,
            object: "chat.completion.chunk",
            created,
            model: body.model,
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  ...(parsed.content !== null && parsed.content.length > 0
                    ? { content: parsed.content }
                    : {}),
                  ...(parsed.toolCalls.length > 0 ? { tool_calls: parsed.toolCalls } : {}),
                },
                finish_reason: null,
              },
            ],
          }),
          sseChunk({
            id: responseId,
            object: "chat.completion.chunk",
            created,
            model: body.model,
            choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
          }),
          sseChunk({
            id: responseId,
            object: "chat.completion.chunk",
            created,
            model: body.model,
            choices: [],
            usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
          }),
          SSE_DONE,
        ];

        return HttpServerResponse.stream(Stream.fromIterable(chunks), {
          contentType: "text/event-stream",
          headers: NO_STORE_HEADERS,
        });
      }),
    );
  }),
);

const loopbackHost = (address: NetAddress.IpAddress): string =>
  NetAddress.isUnspecified(address)
    ? "127.0.0.1"
    : NetAddress.formatUrlHostString(NetAddress.formatIp(address));

const endpointKey = (appUrl: string, endpointId: string) => `${appUrl}::${endpointId}`;

/**
 * Syncs T3's enabled models into each running `context-agent` instance as a managed
 * `T3 Providers` OpenAI-compatible endpoint so every role model picker offers them.
 */
const layerSync = Layer.effectDiscard(
  Effect.gen(function* () {
    const auth = yield* BridgeAuth;
    const httpServer = yield* HttpServer.HttpServer;
    const httpClient = yield* HttpClient.HttpClient;
    const app = yield* ContextAgentApp;
    const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const providers = yield* ProviderRegistry.ProviderRegistry;
    const textGenerators = yield* TextGenerators.TextGenerators;
    const serverSettings = yield* ServerSettings.ServerSettingsService;

    const answeringUrls = new Map<ProviderInstanceId, string>();
    // Always re-bind credentials on the first sync per server lifetime (token rotates on restart).
    const connectedInRun = new Set<string>();
    const syncQueue = yield* Queue.sliding<void>(1);
    const requestSync = Queue.offer(syncQueue, undefined).pipe(Effect.asVoid);

    const bridgeBaseUrl = () => {
      const address = httpServer.address;
      const origin = NetAddress.isInetAddress(address)
        ? `http://${loopbackHost(address.address)}:${address.port}`
        : "http://127.0.0.1";
      return `${origin}${BRIDGE_V1_PREFIX}`;
    };

    const syncApp = Effect.fn("ContextAgentModelBridge.syncApp")(function* (
      appUrl: string,
      models: ReadonlyArray<BridgeModelEntry>,
      baseUrl: string,
    ) {
      const readAccounts = () => readContextAgentAccounts(httpClient, appUrl);
      let accounts = yield* readAccounts().pipe(Effect.option);
      if (Option.isNone(accounts)) return;

      const isBridgeEndpoint = (endpoint: { readonly label: string; readonly baseUrl: string }) =>
        endpoint.label === T3_PROVIDERS_ENDPOINT_LABEL ||
        endpoint.baseUrl.endsWith(`${CONTEXT_AGENT_BRIDGE_PATH}/v1`);

      let endpoint = accounts.value.endpoints.find(isBridgeEndpoint);
      if (endpoint === undefined) {
        if (models.length === 0) return;
        const added = yield* runContextAgentAccountCommand(
          httpClient,
          appUrl,
          ContextAgentAccountCommand.cases.AddEndpoint.make({
            label: T3_PROVIDERS_ENDPOINT_LABEL,
            baseUrl,
            apiKey: auth.token,
          }),
        ).pipe(Effect.option);
        if (Option.isNone(added)) return;
        accounts = yield* readAccounts().pipe(Effect.option);
        if (Option.isNone(accounts)) return;
        endpoint = accounts.value.endpoints.find(isBridgeEndpoint);
        if (endpoint === undefined) return;
        connectedInRun.add(endpointKey(appUrl, endpoint.id));
      } else {
        const key = endpointKey(appUrl, endpoint.id);
        if (!connectedInRun.has(key) || endpoint.baseUrl !== baseUrl || !endpoint.hasApiKey) {
          const connected = yield* runContextAgentAccountCommand(
            httpClient,
            appUrl,
            ContextAgentAccountCommand.cases.ConnectEndpoint.make({
              endpointId: endpoint.id,
              baseUrl,
              apiKey: auth.token,
            }),
          ).pipe(Effect.option);
          if (Option.isNone(connected)) return;
          connectedInRun.add(key);
        }
      }

      if (models.length === 0) return;
      const desiredIds = new Set(models.map((model) => model.id));
      const existingIds = new Set(endpoint.models.map((model) => model.id));

      for (const model of models) {
        if (existingIds.has(model.id)) continue;
        yield* runContextAgentAccountCommand(
          httpClient,
          appUrl,
          ContextAgentAccountCommand.cases.SaveEndpointModel.make({
            endpointId: endpoint.id,
            model: {
              id: model.id,
              contextWindow: BRIDGE_MODEL_CONTEXT_WINDOW,
              outputBudget: BRIDGE_MODEL_OUTPUT_BUDGET,
              toolCalling: true,
            },
          }),
        ).pipe(Effect.ignore);
      }

      for (const existingModel of endpoint.models) {
        if (desiredIds.has(existingModel.id)) continue;
        yield* runContextAgentAccountCommand(
          httpClient,
          appUrl,
          ContextAgentAccountCommand.cases.RemoveEndpointModel.make({
            endpointId: endpoint.id,
            modelId: existingModel.id,
          }),
        ).pipe(Effect.ignore);
      }
    });

    const syncAll = Effect.fn("ContextAgentModelBridge.syncAll")(function* () {
      const urls = [...new Set(answeringUrls.values())];
      if (urls.length === 0) return;
      const models = yield* listBridgeModels({ instances, serverSettings, textGenerators });
      const baseUrl = bridgeBaseUrl();
      for (const url of urls) {
        yield* syncApp(url, models, baseUrl).pipe(
          Effect.catchCause((cause) =>
            Effect.logDebug("Context-agent T3 model sync skipped for app", { url, cause }),
          ),
        );
      }
    });

    yield* forkParked(
      Effect.gen(function* () {
        const watchers = yield* FiberMap.make<ProviderInstanceId>();
        const watchInstance = (instanceId: ProviderInstanceId) =>
          followContextAgentApp(app, instanceId).pipe(
            Stream.runForEach((state) =>
              Effect.gen(function* () {
                FollowedContextAgentApp.$match(state, {
                  UnknownInstance: () => {
                    answeringUrls.delete(instanceId);
                  },
                  Unreachable: () => {
                    answeringUrls.delete(instanceId);
                  },
                  Answering: ({ url }) => {
                    answeringUrls.set(instanceId, url);
                  },
                });
                yield* requestSync;
              }),
            ),
          );

        const reconcileInstances = Effect.gen(function* () {
          const all = yield* instances.listInstances;
          const activeIds = new Set(
            all
              .filter((instance) => instance.driverKind === ContextAgentDriver.driverKind)
              .map((instance) => instance.instanceId),
          );
          for (const existing of answeringUrls.keys()) {
            if (!activeIds.has(existing)) {
              answeringUrls.delete(existing);
              yield* FiberMap.remove(watchers, existing);
            }
          }
          for (const id of activeIds) {
            if (!(yield* FiberMap.has(watchers, id))) {
              yield* FiberMap.run(watchers, id, watchInstance(id));
            }
          }
          yield* requestSync;
        });

        yield* reconcileInstances;
        yield* instances.streamChanges.pipe(
          Stream.runForEach(() => reconcileInstances),
          Effect.forkScoped,
        );
        yield* providers.streamChanges.pipe(
          Stream.runForEach(() => requestSync),
          Effect.forkScoped,
        );
        yield* serverSettings.streamChanges.pipe(
          Stream.map((settings) => settings.textGenerators),
          Stream.changesWith(Equal.equals),
          Stream.runForEach(() => requestSync),
          Effect.forkScoped,
        );
        yield* Stream.fromQueue(syncQueue).pipe(
          Stream.debounce("250 millis"),
          Stream.runForEach(() => syncAll()),
        );
      }).pipe(
        Effect.scoped,
        Effect.catchCause((cause) =>
          Effect.logWarning("Context-agent T3 model bridge sync stopped", { cause }),
        ),
      ),
    );
  }),
);

export const layer = Layer.mergeAll(layerRoutes, layerSync).pipe(Layer.provide(BridgeAuth.layer));
