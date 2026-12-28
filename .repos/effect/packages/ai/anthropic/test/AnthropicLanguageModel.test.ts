import { AnthropicClient, AnthropicLanguageModel, AnthropicTool } from "@effect/ai-anthropic"
import { assert, describe, it } from "@effect/vitest"
import { assertDefined } from "@effect/vitest/utils"
import { Cause, Effect, Exit, Layer, Option, Redacted, Schema, Stream, Tracer } from "effect"
import {
  type AiError,
  AnthropicStructuredOutput,
  LanguageModel,
  Prompt,
  Response as AiResponse,
  Tool,
  Toolkit
} from "effect/ai"
import { HttpClient, type HttpClientError, type HttpClientRequest, HttpClientResponse } from "effect/http"

describe("AnthropicLanguageModel", () => {
  describe("tool schema strictness", () => {
    const Contact = Tool.make("UpdateContact", {
      parameters: Schema.Struct({
        id: Schema.String,
        name: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255))),
        nickname: Schema.optionalKey(Schema.NullOr(Schema.String)),
        fields: Schema.optionalKey(Schema.Record(Schema.String, Schema.String))
      })
    })
    const cases = [
      { name: "global non-strict", config: { strictJsonSchema: false }, strict: false },
      { name: "tool opt-out", config: { strictJsonSchema: true }, toolStrict: false, strict: false },
      { name: "tool opt-in", config: { strictJsonSchema: false }, toolStrict: true, strict: true },
      { name: "default strict", config: {}, strict: true },
      {
        name: "unsupported model",
        model: "claude-sonnet-4-20250514",
        config: {},
        toolStrict: true,
        strict: undefined
      },
      { name: "disabled capability", config: { structuredOutputs: false }, toolStrict: true, strict: undefined }
    ]

    for (const testCase of cases) {
      it.effect(testCase.name, () =>
        Effect.gen(function*() {
          const model = testCase.model ?? "claude-sonnet-4-5"
          const tool = Contact.annotate(Tool.Strict, testCase.toolStrict)
          let capturedRequest: HttpClientRequest.HttpClientRequest | undefined
          const response = yield* LanguageModel.generateText({
            prompt: "Update the contact",
            toolkit: Toolkit.make(tool),
            disableToolCallResolution: true
          }).pipe(
            Effect.provide(AnthropicLanguageModel.model(model, testCase.config)),
            Effect.provide(AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") })),
            Effect.provideService(
              HttpClient.HttpClient,
              makeHttpClient((request) => {
                capturedRequest = request
                return Effect.succeed(jsonResponse(request, {
                  id: "msg_contact",
                  type: "message",
                  role: "assistant",
                  model,
                  content: [
                    { type: "tool_use", id: "call_null", name: "UpdateContact", input: { id: "c1", nickname: null } },
                    {
                      type: "tool_use",
                      id: "call_record",
                      name: "UpdateContact",
                      input: { id: "c1", fields: { a: "x" } }
                    }
                  ],
                  stop_reason: "tool_use",
                  stop_sequence: null,
                  usage: { input_tokens: 1, output_tokens: 1 }
                }))
              })
            )
          )

          assertDefined(capturedRequest)
          const body = yield* getRequestBody(capturedRequest)
          assert.strictEqual(body.tools[0].strict, testCase.strict)
          const schema = body.tools[0].input_schema
          if (testCase.strict === true) {
            assert.deepStrictEqual(schema.required, ["id", "name", "nickname", "fields"])
            // Preserve the existing strict codec's null-to-omission normalization.
            assert.deepStrictEqual(response.toolCalls[0]?.params, { id: "c1" })
          } else {
            assert.deepStrictEqual(schema.required, ["id"])
            assert.deepStrictEqual(schema.properties.name, { type: "string", minLength: 1, maxLength: 255 })
            assert.strictEqual(schema.properties.fields.type, "object")
            assert.deepStrictEqual(schema.properties.fields.additionalProperties, { type: "string" })
            assert.deepStrictEqual(response.toolCalls.map((call) => call.params), [
              { id: "c1", nickname: null },
              { id: "c1", fields: { a: "x" } }
            ])
          }
        }))
    }

    for (const initialContent of [true, false]) {
      it.effect(
        `preserves non-strict params in streaming ${initialContent ? "initial content" : "JSON deltas"}`,
        () =>
          Effect.gen(function*() {
            const inputs = [{ id: "c1", nickname: null }, { id: "c1", fields: { a: "x" } }]
            const content = inputs.map((input, index) => ({
              type: "tool_use",
              id: `call_${index}`,
              name: "UpdateContact",
              input
            }))
            const parts = yield* LanguageModel.streamText({
              prompt: "Update the contact",
              toolkit: Toolkit.make(Contact),
              disableToolCallResolution: true
            }).pipe(
              Stream.runCollect,
              Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-5", { strictJsonSchema: false })),
              Effect.provide(AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") })),
              Effect.provideService(
                HttpClient.HttpClient,
                makeHttpClient((request) =>
                  Effect.succeed(sseResponse(request, [
                    {
                      type: "message_start",
                      message: {
                        id: "msg_contact",
                        type: "message",
                        role: "assistant",
                        model: "claude-sonnet-4-5",
                        content: initialContent ? content : [],
                        stop_reason: null,
                        stop_sequence: null,
                        usage: { input_tokens: 1, output_tokens: 0 }
                      }
                    },
                    ...initialContent ? [] : content.flatMap((block, index) => [
                      { type: "content_block_start", index, content_block: { ...block, input: {} } },
                      {
                        type: "content_block_delta",
                        index,
                        delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) }
                      },
                      { type: "content_block_stop", index }
                    ]),
                    {
                      type: "message_delta",
                      delta: { stop_reason: "tool_use", stop_sequence: null },
                      usage: { output_tokens: 1 }
                    },
                    { type: "message_stop" }
                  ]))
                )
              )
            )
            assert.deepStrictEqual(parts.filter((part) => part.type === "tool-call").map((part) => part.params), inputs)
          })
      )
    }
  })

  describe("streamText", () => {
    it.effect("reports total input tokens and cache usage on the span", () =>
      Effect.gen(function*() {
        const spans: Array<Tracer.NativeSpan> = []
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options)
            spans.push(span)
            return span
          }
        })
        const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
          Layer.provide(Layer.succeed(
            HttpClient.HttpClient,
            makeHttpClient((request) =>
              Effect.succeed(sseResponse(request, [
                {
                  type: "message_start",
                  message: {
                    id: "msg_test_1",
                    type: "message",
                    role: "assistant",
                    model: "claude-sonnet-4-20250514",
                    content: [],
                    stop_reason: null,
                    stop_sequence: null,
                    usage: {
                      cache_creation: null,
                      cache_creation_input_tokens: 20,
                      cache_read_input_tokens: 30,
                      input_tokens: 10,
                      output_tokens: 0,
                      service_tier: null
                    }
                  }
                },
                {
                  type: "message_delta",
                  delta: { stop_reason: "end_turn", stop_sequence: null },
                  usage: {
                    cache_creation_input_tokens: null,
                    cache_read_input_tokens: null,
                    input_tokens: null,
                    output_tokens: 5
                  }
                },
                { type: "message_stop" }
              ]))
            )
          ))
        )

        const parts = yield* LanguageModel.streamText({ prompt: "Hello" }).pipe(
          Stream.runCollect,
          Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-20250514")),
          Effect.provide(layer),
          Effect.withTracer(tracer)
        )
        const finish = parts.find((part) => part.type === "finish")
        assertDefined(finish)
        assert.deepStrictEqual(finish.usage.inputTokens, { uncached: 10, total: 60, cacheRead: 30, cacheWrite: 20 })
        const span = spans.find((span) => span.name === "LanguageModel.streamText")
        assertDefined(span)
        assert.strictEqual(span.attributes.get("gen_ai.usage.input_tokens"), 60)
        assert.strictEqual(span.attributes.get("gen_ai.usage.cache_read.input_tokens"), 30)
        assert.strictEqual(span.attributes.get("gen_ai.usage.cache_write.input_tokens"), 20)
        assert.strictEqual(span.attributes.get("gen_ai.usage.output_tokens"), 5)
      }))

    it.effect("accepts minimal usage and preserves input and cache tokens omitted from message_delta", () =>
      Effect.gen(function*() {
        const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
          Layer.provide(Layer.succeed(
            HttpClient.HttpClient,
            makeHttpClient((request) =>
              Effect.succeed(sseResponse(request, [
                {
                  type: "message_start",
                  message: {
                    id: "msg_test_1",
                    type: "message",
                    role: "assistant",
                    model: "claude-sonnet-4-20250514",
                    content: [],
                    stop_reason: null,
                    stop_sequence: null,
                    usage: {
                      cache_creation_input_tokens: 20,
                      cache_read_input_tokens: 30,
                      input_tokens: 10,
                      output_tokens: 1
                    }
                  }
                },
                {
                  type: "message_delta",
                  delta: { stop_reason: "end_turn", stop_sequence: null },
                  usage: { output_tokens: 5 }
                },
                { type: "message_stop" }
              ]))
            )
          ))
        )

        const parts = yield* LanguageModel.streamText({ prompt: "Hello" }).pipe(
          Stream.runCollect,
          Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-20250514")),
          Effect.provide(layer)
        )
        const finish = parts.find((part) => part.type === "finish")
        assertDefined(finish)
        assert.deepStrictEqual(finish.usage.inputTokens, { uncached: 10, total: 60, cacheRead: 30, cacheWrite: 20 })
        assert.strictEqual(finish.usage.outputTokens.total, 5)
      }))

    for (
      const [label, geo] of [
        ["missing", {}],
        ["null", { inference_geo: null }],
        ["string", { inference_geo: "us" }]
      ] as const
    ) {
      it.effect(`accepts ${label} usage.inference_geo in message_start`, () =>
        Effect.gen(function*() {
          const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
            Layer.provide(Layer.succeed(
              HttpClient.HttpClient,
              makeHttpClient((request) =>
                Effect.succeed(sseResponse(request, [
                  {
                    type: "message_start",
                    message: {
                      id: "msg_test_1",
                      type: "message",
                      role: "assistant",
                      model: "claude-sonnet-4-20250514",
                      content: [],
                      stop_reason: null,
                      stop_sequence: null,
                      usage: {
                        cache_creation: null,
                        cache_creation_input_tokens: null,
                        cache_read_input_tokens: null,
                        ...geo,
                        input_tokens: 10,
                        output_tokens: 0,
                        service_tier: null
                      }
                    }
                  },
                  { type: "content_block_start", index: 0, content_block: { type: "text", text: "Hello" } },
                  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } },
                  { type: "content_block_stop", index: 0 },
                  {
                    type: "message_delta",
                    delta: { stop_reason: "end_turn", stop_sequence: null },
                    usage: {
                      cache_creation_input_tokens: null,
                      cache_read_input_tokens: null,
                      input_tokens: null,
                      output_tokens: 5
                    }
                  },
                  { type: "message_stop" }
                ]))
              )
            ))
          )

          const parts = yield* LanguageModel.streamText({ prompt: "Hello" }).pipe(
            Stream.runCollect,
            Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-20250514")),
            Effect.provide(layer)
          )
          assert.isTrue(
            globalThis.Array.from(parts).some((part) => part.type === "text-delta" && part.delta === "Hello")
          )
        }))
    }

    it.effect("decodes thinking deltas without the beta token estimate", () =>
      Effect.gen(function*() {
        const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
          Layer.provide(Layer.succeed(
            HttpClient.HttpClient,
            makeHttpClient((request) =>
              Effect.succeed(sseResponse(request, [
                {
                  type: "message_start",
                  message: {
                    id: "msg_test_1",
                    type: "message",
                    role: "assistant",
                    model: "claude-sonnet-4-20250514",
                    content: [],
                    stop_reason: null,
                    stop_sequence: null,
                    usage: {
                      cache_creation: null,
                      cache_creation_input_tokens: null,
                      cache_read_input_tokens: null,
                      input_tokens: 10,
                      output_tokens: 0,
                      service_tier: null
                    }
                  }
                },
                {
                  type: "content_block_start",
                  index: 0,
                  content_block: { type: "thinking", thinking: "", signature: "" }
                },
                // The documented thinking delta, without `estimated_tokens` from the token-count beta
                { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Thinking..." } },
                { type: "content_block_stop", index: 0 },
                {
                  type: "message_delta",
                  delta: { stop_reason: "end_turn", stop_sequence: null },
                  usage: {
                    cache_creation_input_tokens: null,
                    cache_read_input_tokens: null,
                    input_tokens: null,
                    output_tokens: 5
                  }
                },
                { type: "message_stop" }
              ]))
            )
          ))
        )

        const parts = yield* LanguageModel.streamText({ prompt: "Hello" }).pipe(
          Stream.runCollect,
          Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-20250514")),
          Effect.provide(layer)
        )
        assert.isTrue(
          globalThis.Array.from(parts).some((part) => part.type === "reasoning-delta" && part.delta === "Thinking...")
        )
      }))

    it.effect("decodes tool call params in content_block_stop", () =>
      Effect.gen(function*() {
        const toolParams = { pattern: "*.ts" }

        const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
          Layer.provide(Layer.succeed(
            HttpClient.HttpClient,
            makeHttpClient((request) =>
              Effect.succeed(sseResponse(request, [
                {
                  type: "message_start",
                  message: {
                    id: "msg_test_1",
                    type: "message",
                    role: "assistant",
                    model: "claude-sonnet-4-20250514",
                    content: [],
                    stop_reason: null,
                    stop_sequence: null,
                    usage: {
                      cache_creation: null,
                      cache_creation_input_tokens: null,
                      cache_read_input_tokens: null,
                      inference_geo: null,
                      input_tokens: 10,
                      output_tokens: 0,
                      service_tier: null
                    }
                  }
                },
                {
                  type: "content_block_start",
                  index: 0,
                  content_block: {
                    type: "tool_use",
                    id: "toolu_test_1",
                    name: "GlobTool",
                    input: {}
                  }
                },
                {
                  type: "content_block_delta",
                  index: 0,
                  delta: {
                    type: "input_json_delta",
                    partial_json: JSON.stringify(toolParams)
                  }
                },
                {
                  type: "content_block_stop",
                  index: 0
                },
                {
                  type: "message_delta",
                  delta: {
                    stop_reason: "tool_use",
                    stop_sequence: null
                  },
                  usage: {
                    cache_creation_input_tokens: null,
                    cache_read_input_tokens: null,
                    input_tokens: null,
                    output_tokens: 5
                  }
                },
                {
                  type: "message_stop"
                }
              ]))
            )
          ))
        )

        const GlobTool = Tool.make("GlobTool", {
          description: "Search for files",
          parameters: Schema.Struct({ pattern: Schema.String }),
          success: Schema.String
        })

        const toolkit = Toolkit.make(GlobTool)
        const toolkitLayer = toolkit.toLayer({
          GlobTool: () => Effect.succeed("found.ts")
        })

        const partsChunk = yield* LanguageModel.streamText({
          prompt: "find ts files",
          toolkit,
          disableToolCallResolution: true
        }).pipe(
          Stream.runCollect,
          Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-20250514")),
          Effect.provide(toolkitLayer),
          Effect.provide(layer)
        )

        const parts = globalThis.Array.from(partsChunk)
        const toolCall = parts.find((part) => part.type === "tool-call")
        assert.isDefined(toolCall)
        if (toolCall?.type !== "tool-call") {
          return
        }

        assert.strictEqual(toolCall.name, "GlobTool")
        assert.deepStrictEqual(toolCall.params, toolParams)
      }))

    it.effect("streams undeclared tool calls when tool call validation is deferred", () =>
      Effect.gen(function*() {
        const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
          Layer.provide(Layer.succeed(
            HttpClient.HttpClient,
            makeHttpClient((request) =>
              Effect.succeed(sseResponse(request, [
                {
                  type: "message_start",
                  message: {
                    id: "msg_test_1",
                    type: "message",
                    role: "assistant",
                    model: "claude-sonnet-4-20250514",
                    content: [],
                    stop_reason: null,
                    stop_sequence: null,
                    usage: {
                      cache_creation: null,
                      cache_creation_input_tokens: null,
                      cache_read_input_tokens: null,
                      inference_geo: null,
                      input_tokens: 10,
                      output_tokens: 0,
                      service_tier: null
                    }
                  }
                },
                {
                  type: "content_block_start",
                  index: 0,
                  content_block: { type: "tool_use", id: "toolu_test_1", name: "Write", input: {} }
                },
                {
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "input_json_delta", partial_json: JSON.stringify({ path: "a" }) }
                },
                { type: "content_block_stop", index: 0 },
                {
                  type: "message_delta",
                  delta: { stop_reason: "tool_use", stop_sequence: null },
                  usage: {
                    cache_creation_input_tokens: null,
                    cache_read_input_tokens: null,
                    input_tokens: null,
                    output_tokens: 5
                  }
                },
                { type: "message_stop" }
              ]))
            )
          ))
        )
        const Read = Tool.make("Read", {
          parameters: Schema.Struct({ path: Schema.String }),
          success: Schema.String
        })
        const toolkit = Toolkit.make(Read)

        const parts = yield* LanguageModel.streamText({
          prompt: "use the tools",
          toolkit,
          disableToolCallResolution: true,
          toolCallValidation: "deferred"
        }).pipe(
          Stream.runCollect,
          Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-20250514")),
          Effect.provide(toolkit.toLayer({ Read: () => Effect.succeed("") })),
          Effect.provide(layer)
        )

        assert.deepStrictEqual(
          parts.filter((part) => part.type === "tool-call").map(({ name, params }) => ({ name, params })),
          [{ name: "Write", params: { path: "a" } }]
        )
      }))

    for (const blockType of ["tool_use", "server_tool_use"] as const) {
      it.effect(`fails with AiError for malformed streamed ${blockType} JSON`, () =>
        Effect.gen(function*() {
          const toolName = blockType === "tool_use" ? "GlobTool" : "web_search"
          const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
            Layer.provide(Layer.succeed(
              HttpClient.HttpClient,
              makeHttpClient((request) =>
                Effect.succeed(sseResponse(request, [
                  {
                    type: "message_start",
                    message: {
                      id: "msg_test_1",
                      type: "message",
                      role: "assistant",
                      model: "claude-sonnet-4-20250514",
                      content: [],
                      stop_reason: null,
                      stop_sequence: null,
                      usage: {
                        cache_creation: null,
                        cache_creation_input_tokens: null,
                        cache_read_input_tokens: null,
                        inference_geo: null,
                        input_tokens: 10,
                        output_tokens: 0,
                        service_tier: null
                      }
                    }
                  },
                  {
                    type: "content_block_start",
                    index: 0,
                    content_block: {
                      type: blockType,
                      id: blockType === "tool_use" ? "toolu_test_1" : "srvtoolu_test_1",
                      name: toolName,
                      input: {}
                    }
                  },
                  {
                    type: "content_block_delta",
                    index: 0,
                    delta: { type: "input_json_delta", partial_json: "{\"pattern\":" }
                  },
                  {
                    type: "content_block_delta",
                    index: 0,
                    delta: { type: "input_json_delta", partial_json: "\"*.ts" }
                  },
                  { type: "content_block_stop", index: 0 },
                  {
                    type: "message_delta",
                    delta: { stop_reason: "max_tokens", stop_sequence: null },
                    usage: {
                      cache_creation_input_tokens: null,
                      cache_read_input_tokens: null,
                      input_tokens: null,
                      output_tokens: 5
                    }
                  },
                  { type: "message_stop" }
                ]))
              )
            ))
          )
          const toolkit = Toolkit.make(
            Tool.make("GlobTool", { parameters: Schema.Struct({ pattern: Schema.String }) }),
            AnthropicTool.WebSearch_20250305({})
          )
          const exit = yield* LanguageModel.streamText({
            prompt: "find ts files",
            toolkit,
            disableToolCallResolution: true
          }).pipe(
            Stream.runCollect,
            Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-20250514")),
            Effect.provide(layer),
            Effect.exit
          )

          assert.isTrue(Exit.isFailure(exit))
          if (!Exit.isFailure(exit)) {
            return yield* Effect.die(new Error("Expected malformed tool JSON to fail"))
          }
          assert.isFalse(Cause.hasDies(exit.cause))
          const error = Option.getOrThrow(Cause.findErrorOption(exit.cause))
          assert.strictEqual(error._tag, "AiError")
          assert.strictEqual(error.reason._tag, "ToolParameterValidationError")
        }))
    }

    it.effect("routes invalid tool call params through failureMode: return without failing the stream", () =>
      Effect.gen(function*() {
        const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
          Layer.provide(Layer.succeed(
            HttpClient.HttpClient,
            makeHttpClient((request) =>
              Effect.succeed(sseResponse(request, [
                {
                  type: "message_start",
                  message: {
                    id: "msg_test_1",
                    type: "message",
                    role: "assistant",
                    model: "claude-sonnet-4-20250514",
                    content: [],
                    stop_reason: null,
                    stop_sequence: null,
                    usage: {
                      cache_creation: null,
                      cache_creation_input_tokens: null,
                      cache_read_input_tokens: null,
                      inference_geo: null,
                      input_tokens: 10,
                      output_tokens: 0,
                      service_tier: null
                    }
                  }
                },
                {
                  type: "content_block_start",
                  index: 0,
                  content_block: {
                    type: "tool_use",
                    id: "toolu_test_1",
                    name: "GlobTool",
                    input: {}
                  }
                },
                {
                  type: "content_block_delta",
                  index: 0,
                  delta: {
                    type: "input_json_delta",
                    partial_json: JSON.stringify({ pattern: 123 })
                  }
                },
                {
                  type: "content_block_stop",
                  index: 0
                },
                {
                  type: "message_delta",
                  delta: {
                    stop_reason: "tool_use",
                    stop_sequence: null
                  },
                  usage: {
                    cache_creation_input_tokens: null,
                    cache_read_input_tokens: null,
                    input_tokens: null,
                    output_tokens: 5
                  }
                },
                {
                  type: "message_stop"
                }
              ]))
            )
          ))
        )

        const GlobTool = Tool.make("GlobTool", {
          description: "Search for files",
          failureMode: "return",
          parameters: Schema.Struct({ pattern: Schema.String }),
          success: Schema.String,
          failure: Schema.String
        })

        const toolkit = Toolkit.make(GlobTool)
        const toolkitLayer = toolkit.toLayer({
          GlobTool: () => Effect.succeed("found.ts")
        })

        const partsChunk = yield* LanguageModel.streamText({
          prompt: "find ts files",
          toolkit
        }).pipe(
          Stream.runCollect,
          Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-20250514")),
          Effect.provide(toolkitLayer),
          Effect.provide(layer)
        )

        const parts = globalThis.Array.from(partsChunk)
        const toolResult = parts.find((part) => part.type === "tool-result")
        assert.isDefined(toolResult)
        if (toolResult?.type !== "tool-result") {
          return
        }

        assert.strictEqual(toolResult.isFailure, true)
        const failure = toolResult.result as AiError.AiError
        assert.strictEqual(failure._tag, "AiError")
        assert.strictEqual(failure.reason._tag, "ToolParameterValidationError")
      }))

    const codeExecutionCases = [
      {
        providerName: "bash_code_execution",
        toolParams: { command: "pwd" },
        expectedParams: { type: "bash_code_execution", command: "pwd" }
      },
      {
        providerName: "text_editor_code_execution",
        toolParams: { command: "view", path: "/tmp/example.txt" },
        expectedParams: {
          type: "text_editor_code_execution",
          command: "view",
          path: "/tmp/example.txt"
        }
      }
    ] as const

    for (const { expectedParams, providerName, toolParams } of codeExecutionCases) {
      it.effect(`emits valid JSON for streamed ${providerName} parameters`, () =>
        Effect.gen(function*() {
          const toolkit = Toolkit.make(AnthropicTool.CodeExecution_20250522())
          const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
            Layer.provide(Layer.succeed(
              HttpClient.HttpClient,
              makeHttpClient((request) =>
                Effect.succeed(sseResponse(request, [
                  {
                    type: "message_start",
                    message: {
                      id: "msg_test_1",
                      type: "message",
                      role: "assistant",
                      model: "claude-sonnet-4-20250514",
                      content: [],
                      stop_reason: null,
                      stop_sequence: null,
                      usage: {
                        cache_creation: null,
                        cache_creation_input_tokens: null,
                        cache_read_input_tokens: null,
                        inference_geo: null,
                        input_tokens: 1,
                        output_tokens: 0,
                        service_tier: null
                      }
                    }
                  },
                  {
                    type: "content_block_start",
                    index: 0,
                    content_block: {
                      type: "server_tool_use",
                      id: "srvtoolu_test_1",
                      name: providerName,
                      input: {}
                    }
                  },
                  {
                    type: "content_block_delta",
                    index: 0,
                    delta: {
                      type: "input_json_delta",
                      partial_json: JSON.stringify(toolParams)
                    }
                  },
                  {
                    type: "content_block_stop",
                    index: 0
                  },
                  {
                    type: "message_delta",
                    delta: {
                      stop_reason: "tool_use",
                      stop_sequence: null
                    },
                    usage: {
                      cache_creation_input_tokens: null,
                      cache_read_input_tokens: null,
                      input_tokens: null,
                      output_tokens: 1
                    }
                  },
                  {
                    type: "message_stop"
                  }
                ]))
              )
            ))
          )

          const partsChunk = yield* LanguageModel.streamText({
            prompt: "run pwd",
            toolkit,
            disableToolCallResolution: true
          }).pipe(
            Stream.runCollect,
            Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-20250514")),
            Effect.provide(layer)
          )

          const parts = globalThis.Array.from(partsChunk)

          const delta = parts.find((part) => part.type === "tool-params-delta")
          assert.isDefined(delta)
          if (delta?.type === "tool-params-delta") {
            assert.deepStrictEqual(JSON.parse(delta.delta), expectedParams)
          }

          const toolCall = parts.find((part) => part.type === "tool-call")
          assert.isDefined(toolCall)
          if (toolCall?.type === "tool-call") {
            assert.deepStrictEqual(toolCall.params, expectedParams)
          }
        }))
    }

    // `Model` is an open enum in Anthropic's spec (`anyOf: [{ type: string }, ...consts]`), and it is
    // $ref'd by response schemas. Responses must therefore decode for model ids that are newer than the
    // generated literals, and the id must survive decoding unchanged.
    it.effect("decodes responses for a model id that is not a known literal", () =>
      Effect.gen(function*() {
        const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
          Layer.provide(Layer.succeed(
            HttpClient.HttpClient,
            makeHttpClient((request) =>
              Effect.succeed(sseResponse(request, [
                {
                  type: "message_start",
                  message: {
                    id: "msg_test_1",
                    type: "message",
                    role: "assistant",
                    model: "claude-not-a-known-model-id",
                    content: [],
                    stop_reason: null,
                    stop_sequence: null,
                    usage: {
                      cache_creation: null,
                      cache_creation_input_tokens: null,
                      cache_read_input_tokens: null,
                      inference_geo: null,
                      input_tokens: 10,
                      output_tokens: 0,
                      service_tier: null
                    }
                  }
                },
                {
                  type: "content_block_start",
                  index: 0,
                  content_block: { type: "text", text: "" }
                },
                {
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "text_delta", text: "Hello" }
                },
                {
                  type: "content_block_stop",
                  index: 0
                },
                {
                  type: "message_delta",
                  delta: {
                    stop_reason: "end_turn",
                    stop_sequence: null
                  },
                  usage: {
                    cache_creation_input_tokens: null,
                    cache_read_input_tokens: null,
                    input_tokens: null,
                    output_tokens: 5
                  }
                },
                {
                  type: "message_stop"
                }
              ]))
            )
          ))
        )

        const partsChunk = yield* LanguageModel.streamText({
          prompt: "say hello"
        }).pipe(
          Stream.runCollect,
          Effect.provide(AnthropicLanguageModel.model("claude-not-a-known-model-id")),
          Effect.provide(layer)
        )

        const parts = globalThis.Array.from(partsChunk)
        const metadata = parts.find((part) => part.type === "response-metadata")
        assert.isDefined(metadata)
        if (metadata?.type !== "response-metadata") {
          return
        }

        assert.strictEqual(metadata.modelId, "claude-not-a-known-model-id")

        const text = parts.find((part) => part.type === "text-delta")
        assert.isDefined(text)
        if (text?.type !== "text-delta") {
          return
        }

        assert.strictEqual(text.delta, "Hello")
      }))

    it.effect("emits response metadata for a fallback block", () =>
      Effect.gen(function*() {
        const fallback = {
          type: "fallback",
          from: { model: "claude-opus-5-5" },
          to: { model: "claude-opus-4-8" },
          trigger: { type: "refusal", category: "cyber" }
        } as const
        const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
          Layer.provide(Layer.succeed(
            HttpClient.HttpClient,
            makeHttpClient((request) =>
              Effect.succeed(sseResponse(request, [
                {
                  type: "message_start",
                  message: {
                    id: "msg_test_1",
                    type: "message",
                    role: "assistant",
                    model: "claude-opus-4-8",
                    content: [],
                    stop_reason: null,
                    stop_sequence: null,
                    usage: {
                      cache_creation: null,
                      cache_creation_input_tokens: null,
                      cache_read_input_tokens: null,
                      input_tokens: 10,
                      output_tokens: 0,
                      service_tier: null
                    }
                  }
                },
                { type: "content_block_start", index: 0, content_block: fallback },
                { type: "content_block_stop", index: 0 },
                {
                  type: "message_delta",
                  delta: { stop_reason: "end_turn", stop_sequence: null },
                  usage: {
                    cache_creation_input_tokens: null,
                    cache_read_input_tokens: null,
                    input_tokens: null,
                    output_tokens: 5
                  }
                },
                { type: "message_stop" }
              ]))
            )
          ))
        )

        const parts = yield* LanguageModel.streamText({ prompt: "Hello" }).pipe(
          Stream.runCollect,
          Effect.provide(AnthropicLanguageModel.model("claude-opus-5-5")),
          Effect.provide(layer)
        )
        const metadata = globalThis.Array.from(parts).find((part) =>
          part.type === "response-metadata" && part.metadata.anthropic?.fallback !== undefined
        )
        assert.strictEqual(metadata?.type === "response-metadata" ? metadata.modelId : undefined, "claude-opus-4-8")
        assert.deepStrictEqual(
          metadata?.type === "response-metadata" ? metadata.metadata.anthropic?.fallback : undefined,
          fallback
        )
      }))

    it.effect("exposes refusal stop details on the finish part", () =>
      Effect.gen(function*() {
        const stopDetails = { type: "refusal", category: "cyber", explanation: "Declined." } as const
        const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
          Layer.provide(Layer.succeed(
            HttpClient.HttpClient,
            makeHttpClient((request) =>
              Effect.succeed(sseResponse(request, [
                {
                  type: "message_start",
                  message: {
                    id: "msg_test_1",
                    type: "message",
                    role: "assistant",
                    model: "claude-sonnet-4-20250514",
                    content: [],
                    stop_reason: null,
                    stop_sequence: null,
                    usage: { input_tokens: 10, output_tokens: 0 }
                  }
                },
                {
                  type: "message_delta",
                  delta: { stop_reason: "refusal", stop_sequence: null, stop_details: stopDetails },
                  usage: { output_tokens: 1 }
                },
                { type: "message_stop" }
              ]))
            )
          ))
        )

        const parts = yield* LanguageModel.streamText({ prompt: "Hello" }).pipe(
          Stream.runCollect,
          Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-20250514")),
          Effect.provide(layer)
        )
        const finish = parts.find((part) => part.type === "finish")
        assert.deepStrictEqual(finish?.metadata.anthropic?.stopDetails, stopDetails)
      }))
  })

  describe("generateText", () => {
    for (
      const [label, geo] of [
        ["missing", {}],
        ["null", { inference_geo: null }],
        ["string", { inference_geo: "us" }]
      ] as const
    ) {
      it.effect(`accepts ${label} usage.inference_geo in a message response`, () =>
        Effect.gen(function*() {
          const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
            Layer.provide(Layer.succeed(
              HttpClient.HttpClient,
              makeHttpClient((request) =>
                Effect.succeed(jsonResponse(request, {
                  id: "msg_test_1",
                  type: "message",
                  role: "assistant",
                  model: "claude-sonnet-4-20250514",
                  content: [{ type: "text", text: "Hello" }],
                  stop_reason: "end_turn",
                  stop_sequence: null,
                  usage: {
                    cache_creation: null,
                    cache_creation_input_tokens: null,
                    cache_read_input_tokens: null,
                    ...geo,
                    input_tokens: 10,
                    output_tokens: 5,
                    service_tier: null
                  }
                }))
              )
            ))
          )

          const response = yield* LanguageModel.generateText({ prompt: "Hello" }).pipe(
            Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-20250514")),
            Effect.provide(layer)
          )
          assert.isTrue(response.content.some((part) => part.type === "text" && part.text === "Hello"))
        }))
    }

    it.effect("accepts minimal usage in a message response", () =>
      Effect.gen(function*() {
        const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
          Layer.provide(Layer.succeed(
            HttpClient.HttpClient,
            makeHttpClient((request) =>
              Effect.succeed(jsonResponse(request, {
                id: "msg_test_1",
                type: "message",
                role: "assistant",
                model: "claude-sonnet-4-20250514",
                content: [{ type: "text", text: "Hello" }],
                stop_reason: "end_turn",
                stop_sequence: null,
                usage: { input_tokens: 3, output_tokens: 1 }
              }))
            )
          ))
        )

        const response = yield* LanguageModel.generateText({ prompt: "Hello" }).pipe(
          Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-20250514")),
          Effect.provide(layer)
        )
        assert.deepStrictEqual(response.usage.inputTokens, { uncached: 3, total: 3, cacheRead: 0, cacheWrite: 0 })
      }))

    it.effect("decodes a web fetch result whose document omits citations", () =>
      Effect.gen(function*() {
        const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
          Layer.provide(Layer.succeed(
            HttpClient.HttpClient,
            makeHttpClient((request) =>
              Effect.succeed(jsonResponse(request, {
                id: "msg_test_1",
                type: "message",
                role: "assistant",
                model: "claude-sonnet-4-20250514",
                content: [
                  {
                    type: "server_tool_use",
                    id: "srvtoolu_1",
                    name: "web_fetch",
                    input: { url: "https://example.com" }
                  },
                  {
                    type: "web_fetch_tool_result",
                    tool_use_id: "srvtoolu_1",
                    content: {
                      type: "web_fetch_result",
                      url: "https://example.com",
                      retrieved_at: "2026-03-03T15:05:04.091000+00:00",
                      content: {
                        type: "document",
                        source: { type: "text", media_type: "text/plain", data: "Example Domain" },
                        title: "Example Domain"
                      }
                    }
                  }
                ],
                stop_reason: "end_turn",
                stop_sequence: null,
                usage: { input_tokens: 3, output_tokens: 1 }
              }))
            )
          ))
        )

        const response = yield* LanguageModel.generateText({
          prompt: "What is on https://example.com?",
          toolkit: Toolkit.make(AnthropicTool.WebFetch_20250910({}))
        }).pipe(
          Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-20250514")),
          Effect.provide(layer)
        )
        const result = response.content.find((part) => part.type === "tool-result")
        assertDefined(result)
        assert.strictEqual(result.isFailure, false)
      }))

    it.effect("decodes citations without a file_id", () =>
      Effect.gen(function*() {
        const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
          Layer.provide(Layer.succeed(
            HttpClient.HttpClient,
            makeHttpClient((request) =>
              Effect.succeed(jsonResponse(request, {
                id: "msg_test_1",
                type: "message",
                role: "assistant",
                model: "claude-sonnet-4-20250514",
                content: [{
                  type: "text",
                  text: "Returns are accepted within 30 days.",
                  citations: [{
                    type: "char_location",
                    cited_text: "30 days",
                    document_index: 0,
                    document_title: null,
                    start_char_index: 24,
                    end_char_index: 31
                  }]
                }],
                stop_reason: "end_turn",
                stop_sequence: null,
                usage: { input_tokens: 3, output_tokens: 5 }
              }))
            )
          ))
        )

        const prompt = Prompt.make([{
          role: "user",
          content: [{
            type: "file",
            mediaType: "text/plain",
            data: new TextEncoder().encode("Returns are accepted within 30 days."),
            options: { anthropic: { citations: { enabled: true } } }
          }]
        }])

        const response = yield* LanguageModel.generateText({ prompt }).pipe(
          Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-20250514")),
          Effect.provide(layer)
        )
        const source = response.content.find((part) => part.type === "source")
        assertDefined(source)
        assert.deepStrictEqual(source.metadata.anthropic, {
          source: "document",
          type: "char_location",
          citedText: "30 days",
          startCharIndex: 24,
          endCharIndex: 31
        })
      }))

    it.effect("decodes a response container without skills", () =>
      Effect.gen(function*() {
        const container = { id: "container_1", expires_at: "2026-11-04T12:00:00.000000Z" }
        const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
          Layer.provide(Layer.succeed(
            HttpClient.HttpClient,
            makeHttpClient((request) =>
              Effect.succeed(jsonResponse(request, {
                id: "msg_test_1",
                type: "message",
                role: "assistant",
                model: "claude-sonnet-4-20250514",
                content: [{ type: "text", text: "Hello" }],
                container,
                stop_reason: "end_turn",
                stop_sequence: null,
                usage: { input_tokens: 3, output_tokens: 1 }
              }))
            )
          ))
        )

        const response = yield* LanguageModel.generateText({ prompt: "Hello" }).pipe(
          Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-20250514")),
          Effect.provide(layer)
        )
        const finish = response.content.find((part) => part.type === "finish")
        assert.deepStrictEqual(finish?.type === "finish" ? finish.metadata.anthropic?.container : undefined, container)
      }))

    it.effect("emits response metadata for a fallback block and keeps fallback usage iterations", () =>
      Effect.gen(function*() {
        const fallback = {
          type: "fallback",
          from: { model: "claude-opus-5-5" },
          to: { model: "claude-opus-4-8" },
          trigger: { type: "refusal", category: "cyber" }
        } as const
        const iterations = [
          {
            type: "message",
            model: "claude-opus-5-5",
            cache_creation: null,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            input_tokens: 10,
            output_tokens: 0
          },
          {
            type: "fallback_message",
            model: "claude-opus-4-8",
            cache_creation: null,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            input_tokens: 10,
            output_tokens: 5
          }
        ] as const
        const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
          Layer.provide(Layer.succeed(
            HttpClient.HttpClient,
            makeHttpClient((request) =>
              Effect.succeed(jsonResponse(request, {
                id: "msg_test_1",
                type: "message",
                role: "assistant",
                model: "claude-opus-4-8",
                content: [fallback, { type: "text", text: "Hello" }],
                stop_reason: "end_turn",
                stop_sequence: null,
                usage: {
                  cache_creation: null,
                  cache_creation_input_tokens: null,
                  cache_read_input_tokens: null,
                  input_tokens: 10,
                  output_tokens: 5,
                  service_tier: null,
                  iterations
                }
              }))
            )
          ))
        )

        const response = yield* LanguageModel.generateText({ prompt: "Hello" }).pipe(
          Effect.provide(AnthropicLanguageModel.model("claude-opus-5-5")),
          Effect.provide(layer)
        )
        const metadata = response.content.find((part) =>
          part.type === "response-metadata" && part.metadata.anthropic?.fallback !== undefined
        )
        assert.strictEqual(metadata?.type === "response-metadata" ? metadata.modelId : undefined, "claude-opus-4-8")
        assert.deepStrictEqual(
          metadata?.type === "response-metadata" ? metadata.metadata.anthropic?.fallback : undefined,
          fallback
        )
        const finish = response.content.find((part) => part.type === "finish")
        assert.deepStrictEqual(
          finish?.type === "finish" ? finish.metadata.anthropic?.usage?.iterations : undefined,
          iterations
        )
      }))

    it.effect("reports length when the model context window is exceeded", () =>
      Effect.gen(function*() {
        const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
          Layer.provide(Layer.succeed(
            HttpClient.HttpClient,
            makeHttpClient((request) =>
              Effect.succeed(jsonResponse(request, {
                id: "msg_test_1",
                type: "message",
                role: "assistant",
                model: "claude-sonnet-4-20250514",
                content: [{ type: "text", text: "Hello" }],
                stop_reason: "model_context_window_exceeded",
                stop_sequence: null,
                usage: {
                  cache_creation: null,
                  cache_creation_input_tokens: null,
                  cache_read_input_tokens: null,
                  input_tokens: 10,
                  output_tokens: 5,
                  service_tier: null
                }
              }))
            )
          ))
        )

        const response = yield* LanguageModel.generateText({ prompt: "Hello" }).pipe(
          Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-20250514")),
          Effect.provide(layer)
        )
        assert.strictEqual(response.finishReason, "length")
      }))

    it.effect("exposes refusal stop details on the finish part", () =>
      Effect.gen(function*() {
        const stopDetails = { type: "refusal", category: "cyber", explanation: "Declined." } as const
        const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
          Layer.provide(Layer.succeed(
            HttpClient.HttpClient,
            makeHttpClient((request) =>
              Effect.succeed(jsonResponse(request, {
                id: "msg_test_1",
                type: "message",
                role: "assistant",
                model: "claude-sonnet-4-20250514",
                content: [],
                stop_reason: "refusal",
                stop_sequence: null,
                stop_details: stopDetails,
                usage: { input_tokens: 3, output_tokens: 1 }
              }))
            )
          ))
        )

        const response = yield* LanguageModel.generateText({ prompt: "Hello" }).pipe(
          Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-20250514")),
          Effect.provide(layer)
        )
        const finish = response.content.find((part) => part.type === "finish")
        assert.deepStrictEqual(finish?.metadata.anthropic?.stopDetails, stopDetails)
      }))

    it.effect("reports total input tokens and cache usage on the span", () =>
      Effect.gen(function*() {
        const spans: Array<Tracer.NativeSpan> = []
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options)
            spans.push(span)
            return span
          }
        })
        const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
          Layer.provide(Layer.succeed(
            HttpClient.HttpClient,
            makeHttpClient((request) =>
              Effect.succeed(jsonResponse(request, {
                id: "msg_test_1",
                type: "message",
                role: "assistant",
                model: "claude-sonnet-4-20250514",
                content: [{ type: "text", text: "Hello" }],
                stop_reason: "end_turn",
                stop_sequence: null,
                usage: {
                  cache_creation: null,
                  cache_creation_input_tokens: 20,
                  cache_read_input_tokens: 30,
                  input_tokens: 10,
                  output_tokens: 5,
                  service_tier: null
                }
              }))
            )
          ))
        )

        yield* LanguageModel.generateText({ prompt: "Hello" }).pipe(
          Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-20250514")),
          Effect.provide(layer),
          Effect.withTracer(tracer)
        )
        const span = spans.find((span) => span.name === "LanguageModel.generateText")
        assertDefined(span)
        const attributes = span.attributes
        assert.strictEqual(attributes.get("gen_ai.provider.name"), "anthropic")
        assert.strictEqual(attributes.get("gen_ai.usage.input_tokens"), 60)
        assert.strictEqual(attributes.get("gen_ai.usage.cache_read.input_tokens"), 30)
        assert.strictEqual(attributes.get("gen_ai.usage.cache_write.input_tokens"), 20)
        assert.strictEqual(attributes.get("gen_ai.usage.output_tokens"), 5)
      }))

    it.effect("omits strictJsonSchema from the request while preserving tool strictness", () =>
      Effect.gen(function*() {
        let capturedRequest: HttpClientRequest.HttpClientRequest | undefined = undefined
        const model = "claude-sonnet-4-5"
        const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
          Layer.provide(Layer.succeed(
            HttpClient.HttpClient,
            makeHttpClient((request) => {
              capturedRequest = request
              return Effect.succeed(jsonResponse(request, {
                id: "msg_test_1",
                type: "message",
                role: "assistant",
                model,
                content: [{ type: "text", text: "Hello" }],
                stop_reason: "end_turn",
                stop_sequence: null,
                usage: {
                  cache_creation: null,
                  cache_creation_input_tokens: null,
                  cache_read_input_tokens: null,
                  inference_geo: null,
                  input_tokens: 1,
                  output_tokens: 1,
                  service_tier: null
                }
              }))
            })
          ))
        )

        yield* LanguageModel.generateText({
          prompt: "Hello",
          toolkit: Toolkit.make(Tool.make("Search", {
            parameters: Schema.Struct({ query: Schema.String }),
            success: Schema.String
          })),
          disableToolCallResolution: true
        }).pipe(
          Effect.provide(AnthropicLanguageModel.model(model, { strictJsonSchema: false })),
          Effect.provide(layer)
        )

        assert.isDefined(capturedRequest)
        const body = yield* getRequestBody(capturedRequest)
        assert.strictEqual(body.model, model)
        assert.strictEqual(body.tools[0].name, "Search")
        assert.strictEqual(body.tools[0].strict, false)
        assert.notProperty(body, "strictJsonSchema")
      }))

    it.effect("passes tool call params with non-JSON types to the Toolkit", () =>
      Effect.gen(function*() {
        const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
          Layer.provide(Layer.succeed(
            HttpClient.HttpClient,
            makeHttpClient((request) =>
              Effect.succeed(jsonResponse(request, {
                id: "msg_test_1",
                type: "message",
                role: "assistant",
                model: "claude-sonnet-4-20250514",
                content: [{
                  type: "tool_use",
                  id: "toolu_1",
                  name: "Schedule",
                  input: { at: "2026-01-01T00:00:00.000Z" }
                }],
                stop_reason: "tool_use",
                stop_sequence: null,
                usage: {
                  cache_creation: null,
                  cache_creation_input_tokens: null,
                  cache_read_input_tokens: null,
                  inference_geo: null,
                  input_tokens: 10,
                  output_tokens: 5,
                  service_tier: null
                }
              }))
            )
          ))
        )
        let approvalAt: number | undefined
        const toolkit = Toolkit.make(Tool.make("Schedule", {
          parameters: Schema.Struct({ at: Schema.Date }),
          success: Schema.Number,
          needsApproval: ({ at }) => {
            approvalAt = at.getTime()
            return false
          }
        }))

        const response = yield* LanguageModel.generateText({ prompt: "Schedule it", toolkit }).pipe(
          Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-20250514")),
          Effect.provide(toolkit.toLayer({ Schedule: ({ at }) => Effect.succeed(at.getTime()) })),
          Effect.provide(layer)
        )

        assert.strictEqual(approvalAt, 1767225600000)
        assert.strictEqual(response.toolResults[0]?.result, 1767225600000)
      }))

    it.effect("preserves string tool results", () =>
      Effect.gen(function*() {
        let capturedRequest: HttpClientRequest.HttpClientRequest | undefined = undefined
        const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
          Layer.provide(Layer.succeed(
            HttpClient.HttpClient,
            makeHttpClient((request) => {
              capturedRequest = request
              return Effect.succeed(jsonResponse(request, {
                id: "msg_test_1",
                type: "message",
                role: "assistant",
                model: "claude-sonnet-4-20250514",
                content: [{ type: "text", text: "Done" }],
                stop_reason: "end_turn",
                stop_sequence: null,
                usage: {
                  cache_creation: null,
                  cache_creation_input_tokens: null,
                  cache_read_input_tokens: null,
                  inference_geo: null,
                  input_tokens: 10,
                  output_tokens: 5,
                  service_tier: null
                }
              }))
            })
          ))
        )

        yield* LanguageModel.generateText({
          prompt: Prompt.make([
            { role: "user", content: "Use the tool" },
            {
              role: "assistant",
              content: [Prompt.toolCallPart({
                id: "call_text",
                name: "text_tool",
                params: {},
                providerExecuted: false
              })]
            },
            {
              role: "tool",
              content: [Prompt.toolResultPart({
                id: "call_text",
                name: "text_tool",
                result: "PLAIN_TEXT_SENTINEL\n",
                isFailure: false,
                providerExecuted: false
              })]
            }
          ]),
          disableToolCallResolution: true
        }).pipe(
          Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-20250514")),
          Effect.provide(layer)
        )

        assert.isDefined(capturedRequest)
        if (capturedRequest === undefined) {
          return
        }

        const body = yield* getRequestBody(capturedRequest)
        const toolResult = body.messages
          .flatMap((message: any) => Array.isArray(message.content) ? message.content : [])
          .find((block: any) => block.type === "tool_result")

        assert.isDefined(toolResult)
        assert.strictEqual(toolResult.content, "PLAIN_TEXT_SENTINEL\n")
      }))

    const plaintext = "Café ✓"
    const plaintextBase64 = "Q2Fmw6kg4pyT"
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGP4DwQACfsD/fteaysAAAAASUVORK5CYII="
    const pdf = "JVBERi0xLjcK"
    const modelOutputCases = [
      {
        label: "as native content blocks",
        modelOutput: [
          Prompt.textPart({ text: "Screenshot of /home" }),
          Prompt.filePart({ mediaType: "text/plain", data: `data:text/plain;base64,${plaintextBase64}` }),
          Prompt.filePart({ mediaType: "image/png", data: png }),
          Prompt.filePart({ mediaType: "application/pdf", data: `data:application/pdf;base64,${pdf}` })
        ],
        content: [
          { type: "text", text: "Screenshot of /home" },
          { type: "document", source: { type: "text", media_type: "text/plain", data: plaintext }, title: null },
          { type: "image", source: { type: "base64", media_type: "image/png", data: png } },
          { type: "document", source: { type: "base64", media_type: "application/pdf", data: pdf }, title: null }
        ]
      },
      { label: "without the result when it is empty", modelOutput: [], content: "" }
    ]

    for (const { content, label, modelOutput } of modelOutputCases) {
      it.effect(`sends tool result model output ${label}`, () =>
        Effect.gen(function*() {
          let capturedRequest: HttpClientRequest.HttpClientRequest | undefined = undefined
          const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
            Layer.provide(Layer.succeed(
              HttpClient.HttpClient,
              makeHttpClient((request) => {
                capturedRequest = request
                return Effect.succeed(jsonResponse(request, {
                  id: "msg_test_1",
                  type: "message",
                  role: "assistant",
                  model: "claude-sonnet-4-20250514",
                  content: [{ type: "text", text: "Done" }],
                  stop_reason: "end_turn",
                  stop_sequence: null,
                  usage: {
                    cache_creation: null,
                    cache_creation_input_tokens: null,
                    cache_read_input_tokens: null,
                    inference_geo: null,
                    input_tokens: 1,
                    output_tokens: 1,
                    service_tier: null
                  }
                }))
              })
            ))
          )

          yield* LanguageModel.generateText({
            prompt: Prompt.make([
              { role: "user", content: "Take a screenshot" },
              {
                role: "assistant",
                content: [Prompt.toolCallPart({
                  id: "call_screenshot",
                  name: "screenshot",
                  params: {},
                  providerExecuted: false
                })]
              },
              {
                role: "tool",
                content: [Prompt.toolResultPart({
                  id: "call_screenshot",
                  name: "screenshot",
                  result: { path: "/home", png },
                  modelOutput,
                  isFailure: false,
                  providerExecuted: false
                })]
              }
            ]),
            disableToolCallResolution: true
          }).pipe(
            Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-20250514")),
            Effect.provide(layer)
          )

          assert.isDefined(capturedRequest)
          const body = yield* getRequestBody(capturedRequest)
          const toolResult = body.messages
            .flatMap((message: any) => Array.isArray(message.content) ? message.content : [])
            .find((block: any) => block.type === "tool_result")

          assert.strictEqual(toolResult.tool_use_id, "call_screenshot")
          assert.deepStrictEqual(
            Array.isArray(toolResult.content)
              ? toolResult.content.map(({ cache_control: _, ...block }: any) => block)
              : toolResult.content,
            content
          )
        }))
    }

    it.effect("preserves base64 image string payloads", () =>
      Effect.gen(function*() {
        const base64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGP4DwQACfsD/fteaysAAAAASUVORK5CYII="
        let capturedRequest: HttpClientRequest.HttpClientRequest | undefined = undefined
        const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
          Layer.provide(Layer.succeed(
            HttpClient.HttpClient,
            makeHttpClient((request) => {
              capturedRequest = request
              return Effect.succeed(jsonResponse(request, {
                id: "msg_test_1",
                type: "message",
                role: "assistant",
                model: "claude-sonnet-4-20250514",
                content: [{ type: "text", text: "Done" }],
                stop_reason: "end_turn",
                stop_sequence: null,
                usage: {
                  cache_creation: null,
                  cache_creation_input_tokens: null,
                  cache_read_input_tokens: null,
                  inference_geo: null,
                  input_tokens: 1,
                  output_tokens: 1,
                  service_tier: null
                }
              }))
            })
          ))
        )

        yield* LanguageModel.generateText({
          prompt: Prompt.make([Prompt.userMessage({
            content: [Prompt.filePart({ mediaType: "image/png", data: base64 })]
          })])
        }).pipe(
          Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-20250514")),
          Effect.provide(layer)
        )

        assert.isDefined(capturedRequest)
        const body = yield* getRequestBody(capturedRequest)
        assert.strictEqual(body.messages[0].content[0].source.data, base64)
      }))

    it.effect("encodes dynamic tools", () =>
      Effect.gen(function*() {
        let capturedRequest: HttpClientRequest.HttpClientRequest | undefined = undefined
        const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
          Layer.provide(Layer.succeed(
            HttpClient.HttpClient,
            makeHttpClient((request) => {
              capturedRequest = request
              return Effect.succeed(jsonResponse(request, {
                id: "msg_test_1",
                type: "message",
                role: "assistant",
                model: "claude-sonnet-4-20250514",
                content: [{ type: "text", text: "Done" }],
                stop_reason: "end_turn",
                stop_sequence: null,
                usage: {
                  cache_creation: null,
                  cache_creation_input_tokens: null,
                  cache_read_input_tokens: null,
                  inference_geo: null,
                  input_tokens: 10,
                  output_tokens: 5,
                  service_tier: null
                }
              }))
            })
          ))
        )

        const inputSchema = {
          properties: {
            query: { type: "string" }
          }
        } as const

        const DynamicTool = Tool.dynamic("DynamicTool", {
          description: "A dynamic tool",
          parameters: inputSchema
        })

        yield* LanguageModel.generateText({
          prompt: "Use the dynamic tool",
          toolkit: Toolkit.make(DynamicTool),
          disableToolCallResolution: true
        }).pipe(
          Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-20250514")),
          Effect.provide(layer)
        )

        assert.isDefined(capturedRequest)
        if (capturedRequest === undefined) {
          return
        }

        const body = yield* getRequestBody(capturedRequest)
        const dynamicTool = body.tools.find((tool: any) => tool.name === "DynamicTool")

        assert.isDefined(dynamicTool)
        if (dynamicTool === undefined) {
          return
        }

        assert.strictEqual(dynamicTool.description, "A dynamic tool")
        assert.deepStrictEqual(dynamicTool.input_schema, inputSchema)
      }))

    it.effect("names the tool when its parameters are not an object schema", () =>
      Effect.gen(function*() {
        const error = yield* LanguageModel.generateText({
          prompt: "Use the tool",
          toolkit: Toolkit.make(Tool.make("NoParams", { parameters: Schema.Struct({}) })),
          disableToolCallResolution: true
        }).pipe(
          Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-20250514")),
          Effect.provide(AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") })),
          Effect.provideService(HttpClient.HttpClient, makeHttpClient(() => Effect.die("unexpected request"))),
          Effect.flip
        )

        assert.strictEqual(error.reason._tag, "UnsupportedSchemaError")
        assert.include(error.message, `"NoParams"`)
        assert.include(error.message, "Tool.EmptyParams")
      }))

    it.effect("sends recursive parameters for a non-strict tool and returns nested tool call params", () =>
      Effect.gen(function*() {
        let capturedRequest: HttpClientRequest.HttpClientRequest | undefined = undefined
        const model = "claude-sonnet-4-5"
        const params = { filter: { name: null, OR: [{ name: "Anna" }, { name: "Ben" }] } }
        const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
          Layer.provide(Layer.succeed(
            HttpClient.HttpClient,
            makeHttpClient((request) => {
              capturedRequest = request
              return Effect.succeed(jsonResponse(request, {
                id: "msg_test_1",
                type: "message",
                role: "assistant",
                model,
                content: [{ type: "tool_use", id: "toolu_test_1", name: "ListContacts", input: params }],
                stop_reason: "tool_use",
                stop_sequence: null,
                usage: {
                  cache_creation: null,
                  cache_creation_input_tokens: null,
                  cache_read_input_tokens: null,
                  inference_geo: null,
                  input_tokens: 1,
                  output_tokens: 1,
                  service_tier: null
                }
              }))
            })
          ))
        )

        const response = yield* LanguageModel.generateText({
          prompt: "Find the contacts named Anna or Ben",
          toolkit: Toolkit.make(RecursiveFilterTool),
          disableToolCallResolution: true
        }).pipe(
          Effect.provide(AnthropicLanguageModel.model(model, { strictJsonSchema: false })),
          Effect.provide(layer)
        )

        assert.isDefined(capturedRequest)
        const body = yield* getRequestBody(capturedRequest)
        assert.strictEqual(body.tools[0].strict, false)
        const inputSchema = body.tools[0].input_schema
        assert.strictEqual(inputSchema.type, "object")
        assert.deepStrictEqual(inputSchema.properties.filter, { $ref: "#/$defs/Filter" })
        assert.deepStrictEqual(inputSchema.$defs.Filter.properties.OR.items, { $ref: "#/$defs/Filter" })
        assert.strictEqual(response.toolCalls.length, 1)
        // Encoded params hold the JSON encoding, where an omitted optional is `null`
        assert.deepStrictEqual(response.toolCalls[0].params, params)
      }))

    it.effect("rejects recursive parameters for a strict tool", () =>
      Effect.gen(function*() {
        const error = yield* LanguageModel.generateText({
          prompt: "Find the contacts named Anna or Ben",
          toolkit: Toolkit.make(RecursiveFilterTool),
          disableToolCallResolution: true
        }).pipe(
          Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-5")),
          Effect.provide(AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") })),
          Effect.provideService(HttpClient.HttpClient, makeHttpClient(() => Effect.die("unexpected request"))),
          Effect.flip
        )

        assert.strictEqual(error.reason._tag, "UnsupportedSchemaError")
        assert.include(error.message, "Recursive schemas are not supported")
      }))

    it.effect("serializes provider-executed web_search parts from the assistant message", () =>
      Effect.gen(function*() {
        let capturedRequest: HttpClientRequest.HttpClientRequest | undefined = undefined
        const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
          Layer.provide(Layer.succeed(
            HttpClient.HttpClient,
            makeHttpClient((request) => {
              capturedRequest = request
              return Effect.succeed(jsonResponse(request, {
                id: "msg_test_2",
                type: "message",
                role: "assistant",
                model: "claude-sonnet-4-20250514",
                content: [{ type: "text", text: "You're welcome" }],
                stop_reason: "end_turn",
                stop_sequence: null,
                usage: {
                  cache_creation: null,
                  cache_creation_input_tokens: null,
                  cache_read_input_tokens: null,
                  inference_geo: null,
                  input_tokens: 10,
                  output_tokens: 5,
                  service_tier: null
                }
              }))
            })
          ))
        )

        const searchResults = [{
          type: "web_search_result",
          url: "https://example.com/gold",
          title: "Gold price",
          encrypted_content: "encrypted",
          page_age: null
        }]

        const history = Prompt.fromResponseParts([
          AiResponse.makePart("tool-call", {
            id: "srvtoolu_1",
            name: "AnthropicWebSearch",
            params: { query: "gold price today" },
            providerExecuted: true
          }),
          AiResponse.makePart("tool-result", {
            id: "srvtoolu_1",
            name: "AnthropicWebSearch",
            isFailure: false,
            result: searchResults,
            encodedResult: searchResults,
            preliminary: false,
            providerExecuted: true
          }),
          AiResponse.makePart("text", { text: "Gold is around $4,000." })
        ])

        const prompt = Prompt.concat(
          Prompt.concat(Prompt.make("what is the gold price?"), history),
          Prompt.make("thanks")
        )

        yield* LanguageModel.generateText({
          prompt,
          toolkit: Toolkit.make(AnthropicTool.WebSearch_20250305({})),
          disableToolCallResolution: true
        }).pipe(
          Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-20250514")),
          Effect.provide(layer)
        )

        assert.isDefined(capturedRequest)
        if (capturedRequest === undefined) {
          return
        }

        const body = yield* getRequestBody(capturedRequest)
        const assistantMessage = body.messages.find((message: any) => message.role === "assistant")
        assert.isDefined(assistantMessage)

        const serverToolUse = assistantMessage.content.find((block: any) => block.type === "server_tool_use")
        assert.isDefined(serverToolUse)
        assert.strictEqual(serverToolUse.id, "srvtoolu_1")
        assert.strictEqual(serverToolUse.name, "web_search")

        const searchResult = assistantMessage.content.find((block: any) => block.type === "web_search_tool_result")
        assert.isDefined(searchResult)
        assert.strictEqual(searchResult.tool_use_id, "srvtoolu_1")

        const clientToolResults = body.messages.flatMap((message: any) =>
          Array.isArray(message.content)
            ? message.content.filter((block: any) => block.type === "tool_result")
            : []
        )
        assert.strictEqual(clientToolResults.length, 0)
      }))

    it.effect("decodes plaintext files from base64 data URLs", () =>
      Effect.gen(function*() {
        let capturedRequest: HttpClientRequest.HttpClientRequest | undefined
        yield* LanguageModel.generateText({
          prompt: Prompt.make([{
            role: "user",
            content: [
              Prompt.filePart({
                mediaType: "text/plain",
                data: `data:text/plain;charset=utf-8;base64,${plaintextBase64}`,
                fileName: "policy.txt",
                options: {
                  anthropic: {
                    documentTitle: "Policy",
                    documentContext: "Returns policy",
                    citations: { enabled: true },
                    cacheControl: { type: "ephemeral" }
                  }
                }
              }),
              Prompt.filePart({ mediaType: "text/plain", data: new URL(`data:text/plain;base64,${plaintextBase64}`) }),
              Prompt.filePart({ mediaType: "text/plain", data: "plain text" })
            ]
          }])
        }).pipe(
          Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-20250514")),
          Effect.provide(AnthropicClient.layer({ apiKey: Redacted.make("test") })),
          Effect.provideService(
            HttpClient.HttpClient,
            makeHttpClient((request) => {
              capturedRequest = request
              return Effect.succeed(jsonResponse(request, {
                id: "msg_text",
                type: "message",
                role: "assistant",
                model: "claude-sonnet-4-20250514",
                content: [{ type: "text", text: "ok" }],
                stop_reason: "end_turn",
                stop_sequence: null,
                usage: { input_tokens: 1, output_tokens: 1 }
              }))
            })
          )
        )

        assertDefined(capturedRequest)
        const body = yield* getRequestBody(capturedRequest)
        assert.deepStrictEqual(body.messages[0].content[0], {
          type: "document",
          source: { type: "text", media_type: "text/plain", data: plaintext },
          title: "Policy",
          context: "Returns policy",
          citations: { enabled: true },
          cache_control: { type: "ephemeral" }
        })
        assert.deepStrictEqual(body.messages[0].content[1].source, {
          type: "text",
          media_type: "text/plain",
          data: plaintext
        })
        assert.deepStrictEqual(body.messages[0].content[2].source, {
          type: "text",
          media_type: "text/plain",
          data: "plain text"
        })
      }))

    it.effect("rejects malformed base64 plaintext before sending a request", () =>
      Effect.gen(function*() {
        const error = yield* LanguageModel.generateText({
          prompt: Prompt.make([{
            role: "user",
            content: [Prompt.filePart({ mediaType: "text/plain", data: "data:text/plain;base64,%%%%" })]
          }])
        }).pipe(
          Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-20250514")),
          Effect.provide(AnthropicClient.layer({ apiKey: Redacted.make("test") })),
          Effect.provideService(HttpClient.HttpClient, makeHttpClient(() => Effect.die("unexpected request"))),
          Effect.flip
        )
        assert.strictEqual(error.reason._tag, "InvalidUserInputError")
      }))

    it.effect("encodes plaintext bytes as UTF-8 text", () =>
      Effect.gen(function*() {
        let body: any
        const client = AnthropicClient.layer({ apiKey: Redacted.make("test") }).pipe(
          Layer.provide(Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.makeWith(
              Effect.fnUntraced(function*(requestEffect) {
                const request = yield* requestEffect
                body = JSON.parse(new TextDecoder().decode((request.body as any).body))
                return HttpClientResponse.fromWeb(
                  request,
                  new Response(
                    JSON.stringify({
                      id: "msg_1",
                      type: "message",
                      role: "assistant",
                      model: "claude-sonnet-4-20250514",
                      content: [{ type: "text", text: "ok" }],
                      stop_reason: "end_turn",
                      stop_sequence: null,
                      usage: {
                        cache_creation: null,
                        cache_creation_input_tokens: null,
                        cache_read_input_tokens: null,
                        inference_geo: null,
                        input_tokens: 1,
                        output_tokens: 1,
                        service_tier: null
                      }
                    }),
                    { status: 200 }
                  )
                )
              }),
              Effect.succeed as HttpClient.HttpClient.Preprocess<HttpClientError.HttpClientError, never>
            )
          ))
        )

        yield* LanguageModel.generateText({
          prompt: Prompt.make([{
            role: "user",
            content: [Prompt.filePart({ mediaType: "text/plain", data: new TextEncoder().encode("hello") })]
          }])
        }).pipe(
          Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-20250514")),
          Effect.provide(client)
        )

        assert.strictEqual(body.messages[0].content[0].source.data, "hello")
      }))
  })

  describe("generateObject", () => {
    const getRequest = Effect.fnUntraced(function*(
      model: string,
      config?: { readonly structuredOutputs?: boolean | undefined }
    ) {
      let capturedRequest: HttpClientRequest.HttpClientRequest | undefined = undefined
      const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
        Layer.provide(Layer.succeed(
          HttpClient.HttpClient,
          makeHttpClient((request) => {
            capturedRequest = request
            return Effect.succeed(jsonResponse(request, {
              id: "msg_test_1",
              type: "message",
              role: "assistant",
              model,
              content: [{ type: "text", text: JSON.stringify({ name: "John", age: 30 }) }],
              stop_reason: "end_turn",
              stop_sequence: null,
              usage: {
                cache_creation: null,
                cache_creation_input_tokens: null,
                cache_read_input_tokens: null,
                inference_geo: null,
                input_tokens: 10,
                output_tokens: 5,
                service_tier: null
              }
            }))
          })
        ))
      )

      // Assert the request shape; the response outcome is irrelevant here.
      yield* LanguageModel.generateObject({
        prompt: "Give me a person",
        schema: Schema.Struct({ name: Schema.String, age: Schema.Number })
      }).pipe(
        Effect.provide(AnthropicLanguageModel.model(model, config)),
        Effect.provide(layer),
        Effect.ignore
      )

      assert.isDefined(capturedRequest)
      if (capturedRequest === undefined) {
        return yield* Effect.die(new Error("Expected a captured request"))
      }

      return yield* getRequestBody(capturedRequest)
    })

    it.effect("uses native structured output and 128K for Claude 4.6", () =>
      Effect.gen(function*() {
        const body = yield* getRequest("claude-opus-4-6")

        assert.strictEqual(body.max_tokens, 128000)
        assert.strictEqual(body.output_config?.format?.type, "json_schema")
      }))

    it.effect("uses optimistic modern defaults for an unknown future model", () =>
      Effect.gen(function*() {
        const body = yield* getRequest("claude-sonnet-6-0")

        assert.strictEqual(body.max_tokens, 128000)
        assert.strictEqual(body.output_config?.format?.type, "json_schema")
      }))

    it.effect("preserves frozen legacy model exceptions", () =>
      Effect.gen(function*() {
        const body = yield* getRequest("claude-sonnet-4-20250514")

        assert.strictEqual(body.max_tokens, 64000)
        assert.isUndefined(body.output_config)
      }))

    it.effect("can disable structured outputs for a modern model", () =>
      Effect.gen(function*() {
        const body = yield* getRequest("claude-sonnet-6-0", { structuredOutputs: false })

        assert.strictEqual(body.max_tokens, 128000)
        assert.isUndefined(body.output_config)
        assert.notProperty(body, "structuredOutputs")
      }))

    it.effect("can enable structured outputs for a legacy model", () =>
      Effect.gen(function*() {
        const body = yield* getRequest("claude-sonnet-4-20250514", { structuredOutputs: true })

        assert.strictEqual(body.max_tokens, 64000)
        assert.strictEqual(body.output_config?.format?.type, "json_schema")
        assert.notProperty(body, "structuredOutputs")
      }))

    const summaryResponse = (request: HttpClientRequest.HttpClientRequest, content: ReadonlyArray<unknown>) =>
      jsonResponse(request, {
        id: "msg_summary",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-4-6",
        content,
        stop_reason: "tool_use",
        stop_sequence: null,
        usage: {
          cache_creation: null,
          cache_creation_input_tokens: null,
          cache_read_input_tokens: null,
          inference_geo: null,
          input_tokens: 1,
          output_tokens: 1,
          service_tier: null
        }
      })

    it.effect("forces the fallback response tool and decodes its input alongside prose", () =>
      Effect.gen(function*() {
        const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
          Layer.provide(Layer.succeed(
            HttpClient.HttpClient,
            makeHttpClient((request) =>
              Effect.gen(function*() {
                const body = yield* getRequestBody(request)
                assert.deepStrictEqual(body.tools?.map((tool: { name: string }) => tool.name), ["summary"])
                assert.deepStrictEqual(body.tool_choice, {
                  type: "tool",
                  name: "summary",
                  disable_parallel_tool_use: true
                })
                return summaryResponse(request, [
                  { type: "text", text: "Here is the summary." },
                  { type: "tool_use", id: "toolu_summary", name: "summary", input: { title: "Rain" } }
                ])
              })
            )
          ))
        )

        const response = yield* LanguageModel.generateObject({
          prompt: "Give a title for a story about rain.",
          objectName: "summary",
          schema: Schema.Struct({ title: Schema.String })
        }).pipe(
          Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-6", { structuredOutputs: false })),
          Effect.provide(layer)
        )

        assert.deepStrictEqual(response.value, { title: "Rain" })
        assert.strictEqual(response.finishReason, "stop")
      }))

    it.effect("decodes native JSON alongside an ordinary tool call", () =>
      Effect.gen(function*() {
        const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
          Layer.provide(Layer.succeed(
            HttpClient.HttpClient,
            makeHttpClient((request) =>
              Effect.succeed(summaryResponse(request, [
                { type: "text", text: JSON.stringify({ title: "Rain" }) },
                { type: "tool_use", id: "toolu_weather", name: "Weather", input: { city: "SF" } }
              ]))
            )
          ))
        )
        const toolkit = Toolkit.make(Tool.make("Weather", {
          parameters: Schema.Struct({ city: Schema.String }),
          success: Schema.String
        }))

        const response = yield* LanguageModel.generateObject({
          prompt: "Give a title for a story about rain.",
          objectName: "summary",
          schema: Schema.Struct({ title: Schema.String }),
          toolkit
        }).pipe(
          Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-6")),
          Effect.provide(toolkit.toLayer({ Weather: () => Effect.succeed("Rain") })),
          Effect.provide(layer)
        )

        assert.deepStrictEqual(response.value, { title: "Rain" })
        assert.strictEqual(response.toolCalls[0]?.name, "Weather")
        assert.strictEqual(response.finishReason, "tool-calls")
      }))
  })

  describe("system messages", () => {
    const getRequest = Effect.fnUntraced(function*(
      model: string,
      prompt: Prompt.RawInput,
      config?: { readonly midConversationSystemMessages?: boolean | undefined }
    ) {
      let capturedRequest: HttpClientRequest.HttpClientRequest | undefined = undefined
      const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
        Layer.provide(Layer.succeed(
          HttpClient.HttpClient,
          makeHttpClient((request) => {
            capturedRequest = request
            return Effect.succeed(jsonResponse(request, {
              id: "msg_test_1",
              type: "message",
              role: "assistant",
              model,
              content: [{ type: "text", text: "Done" }],
              stop_reason: "end_turn",
              stop_sequence: null,
              usage: {
                cache_creation: null,
                cache_creation_input_tokens: null,
                cache_read_input_tokens: null,
                inference_geo: null,
                input_tokens: 1,
                output_tokens: 1,
                service_tier: null
              }
            }))
          })
        ))
      )

      yield* LanguageModel.generateText({ prompt, disableToolCallResolution: true }).pipe(
        Effect.provide(AnthropicLanguageModel.model(model, config)),
        Effect.provide(layer)
      )

      if (capturedRequest === undefined) {
        return yield* Effect.die(new Error("Expected a captured request"))
      }
      return yield* getRequestBody(capturedRequest)
    })

    const conversation = Prompt.make([
      { role: "system", content: "A" },
      { role: "user", content: "Question 1" },
      { role: "assistant", content: "Answer 1" },
      { role: "system", content: "B" },
      { role: "user", content: "Question 2" }
    ])

    it.effect("sends later system messages after the next user turn", () =>
      Effect.gen(function*() {
        const body = yield* getRequest("claude-sonnet-5-5", conversation)

        assert.deepStrictEqual(body.system.map((block: any) => block.text), ["A"])
        assert.deepStrictEqual(body.messages.map((message: any) => message.role), [
          "user",
          "assistant",
          "user",
          "system"
        ])
        assert.deepStrictEqual(body.messages.at(-1), {
          role: "system",
          content: [{ type: "text", text: "B", cache_control: null }]
        })
      }))

    it.effect("sends every system message top-level when disabled", () =>
      Effect.gen(function*() {
        const body = yield* getRequest("claude-sonnet-5-5", conversation, { midConversationSystemMessages: false })

        assert.deepStrictEqual(body.system.map((block: any) => block.text), ["A", "B"])
        assert.deepStrictEqual(body.messages.map((message: any) => message.role), ["user", "assistant", "user"])
        assert.notProperty(body, "midConversationSystemMessages")
      }))

    it.effect("sends every system message top-level in order when one cannot follow a user turn", () =>
      Effect.gen(function*() {
        const body = yield* getRequest(
          "claude-sonnet-5-5",
          Prompt.make([
            { role: "system", content: "A" },
            { role: "user", content: "Question" },
            { role: "system", content: "B" },
            { role: "assistant", content: "Answer" },
            { role: "system", content: "C" }
          ])
        )

        assert.deepStrictEqual(body.system.map((block: any) => block.text), ["A", "B", "C"])
        assert.deepStrictEqual(body.messages.map((message: any) => message.role), ["user", "assistant"])
      }))

    it.effect("reports support for the requested model", () =>
      Effect.gen(function*() {
        const model = yield* LanguageModel.LanguageModel

        assert.isTrue(yield* model.supportsSystemMessagesInHistory!)
        assert.isFalse(
          yield* model.supportsSystemMessagesInHistory!.pipe(
            AnthropicLanguageModel.withConfigOverride({ model: "claude-sonnet-5" })
          )
        )
      }).pipe(
        Effect.provide(AnthropicLanguageModel.model("claude-sonnet-5-5")),
        Effect.provide(AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") })),
        Effect.provide(Layer.succeed(HttpClient.HttpClient, makeHttpClient(() => Effect.die("unexpected request"))))
      ))
  })

  describe("assistant cache control", () => {
    const ephemeral = { type: "ephemeral" } as const
    const cached = { anthropic: { cacheControl: ephemeral } }

    const getAssistantContent = Effect.fnUntraced(function*(prompt: Prompt.RawInput) {
      let capturedRequest: HttpClientRequest.HttpClientRequest | undefined = undefined
      const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
        Layer.provide(Layer.succeed(
          HttpClient.HttpClient,
          makeHttpClient((request) => {
            capturedRequest = request
            return Effect.succeed(jsonResponse(request, {
              id: "msg_test_1",
              type: "message",
              role: "assistant",
              model: "claude-sonnet-4-20250514",
              content: [{ type: "text", text: "Done" }],
              stop_reason: "end_turn",
              stop_sequence: null,
              usage: {
                cache_creation: null,
                cache_creation_input_tokens: null,
                cache_read_input_tokens: null,
                inference_geo: null,
                input_tokens: 1,
                output_tokens: 1,
                service_tier: null
              }
            }))
          })
        ))
      )

      yield* LanguageModel.generateText({ prompt, disableToolCallResolution: true }).pipe(
        Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-20250514")),
        Effect.provide(layer)
      )

      if (capturedRequest === undefined) {
        return yield* Effect.die(new Error("Expected a captured request"))
      }
      const body = yield* getRequestBody(capturedRequest)
      return body.messages.find((message: any) => message.role === "assistant").content as Array<any>
    })

    const thinking = {
      type: "reasoning",
      text: "Thinking",
      options: { anthropic: { info: { type: "thinking", signature: "sig" } } }
    } as const

    const redactedThinking = {
      type: "reasoning",
      text: "",
      options: { anthropic: { info: { type: "redacted_thinking", redactedData: "hidden" } } }
    } as const

    it.effect("places part and message breakpoints without overriding a part's TTL", () =>
      Effect.gen(function*() {
        const oneHour = { type: "ephemeral", ttl: "1h" } as const
        const content = yield* getAssistantContent([
          { role: "user", content: "Question" },
          {
            role: "assistant",
            content: [
              { type: "text", text: "Answer", options: { anthropic: { cacheControl: oneHour } } },
              { type: "tool-call", id: "toolu_1", name: "lookup", params: {} },
              {
                type: "tool-call",
                id: "toolu_2",
                name: "lookup",
                params: {},
                options: { anthropic: { cacheControl: oneHour } }
              }
            ],
            options: cached
          },
          {
            role: "assistant",
            content: [{ type: "tool-call", id: "toolu_3", name: "lookup", params: {} }],
            options: cached
          },
          { role: "user", content: "Thanks" }
        ])

        assert.deepStrictEqual(content, [
          { type: "text", text: "Answer", cache_control: oneHour },
          { type: "tool_use", id: "toolu_1", name: "lookup", input: {} },
          { type: "tool_use", id: "toolu_2", name: "lookup", input: {}, cache_control: oneHour },
          { type: "tool_use", id: "toolu_3", name: "lookup", input: {}, cache_control: ephemeral }
        ])
      }))

    it.effect("places a message breakpoint before trailing thinking and skipped parts", () =>
      Effect.gen(function*() {
        const content = yield* getAssistantContent([
          { role: "user", content: "Question" },
          {
            role: "assistant",
            content: [
              { type: "text", text: "Answer" },
              thinking,
              redactedThinking,
              { type: "file", mediaType: "image/png", data: "aGVsbG8=" }
            ],
            options: cached
          },
          { role: "user", content: "Thanks" }
        ])

        assert.deepStrictEqual(content, [
          { type: "text", text: "Answer", cache_control: ephemeral },
          { type: "thinking", thinking: "Thinking", signature: "sig" },
          { type: "redacted_thinking", data: "hidden" }
        ])
      }))

    it.effect("drops thinking-only breakpoints without marking other parts or messages", () =>
      Effect.gen(function*() {
        const content = yield* getAssistantContent([
          { role: "user", content: "Question" },
          { role: "assistant", content: "Unmarked" },
          {
            role: "assistant",
            content: [
              { type: "text", text: "Answer" },
              { ...thinking, options: { anthropic: { ...thinking.options.anthropic, ...cached.anthropic } } },
              {
                ...redactedThinking,
                options: { anthropic: { ...redactedThinking.options.anthropic, ...cached.anthropic } }
              }
            ]
          },
          { role: "assistant", content: [thinking, redactedThinking], options: cached },
          { role: "user", content: "Thanks" }
        ])

        assert.deepStrictEqual(content, [
          { type: "text", text: "Unmarked" },
          { type: "text", text: "Answer" },
          { type: "thinking", thinking: "Thinking", signature: "sig" },
          { type: "redacted_thinking", data: "hidden" },
          { type: "thinking", thinking: "Thinking", signature: "sig" },
          { type: "redacted_thinking", data: "hidden" }
        ])
      }))
  })

  // Server tool calls and their results, including errors, must replay in the
  // assistant message as received; only client tool results belong in the
  // following user message (#10268).
  describe("tool search", () => {
    const ListContacts = Tool.make("ListContacts", {
      parameters: Schema.Struct({ name: Schema.String }),
      success: Schema.Array(Schema.String)
    })
    const toolkit = Toolkit.make(
      ListContacts,
      AnthropicTool.ToolSearchRegex_20251119(),
      AnthropicTool.ToolSearchBM25_20251119(),
      AnthropicTool.WebSearch_20250305({}),
      AnthropicTool.WebFetch_20250910({}),
      AnthropicTool.CodeExecution_20250522()
    )
    const toolkitLayer = toolkit.toLayer({ ListContacts: () => Effect.succeed([]) })

    const toolReferences = [{ type: "tool_reference", tool_name: "ListContacts" }]
    const content = [
      {
        type: "server_tool_use",
        id: "srvtoolu_1",
        name: "tool_search_tool_regex",
        input: { pattern: "contacts", limit: 5 }
      },
      {
        type: "tool_search_tool_result",
        tool_use_id: "srvtoolu_1",
        content: { type: "tool_search_tool_search_result", tool_references: toolReferences }
      },
      {
        type: "server_tool_use",
        id: "srvtoolu_2",
        name: "tool_search_tool_bm25",
        input: { query: "contacts", limit: 5 }
      },
      {
        type: "tool_search_tool_result",
        tool_use_id: "srvtoolu_2",
        content: { type: "tool_search_tool_result_error", error_code: "unavailable", error_message: null }
      },
      { type: "server_tool_use", id: "srvtoolu_3", name: "web_search", input: { query: "contacts" } },
      {
        type: "web_search_tool_result",
        tool_use_id: "srvtoolu_3",
        content: [{
          type: "web_search_result",
          url: "https://example.com/contacts",
          title: "Contacts",
          encrypted_content: "encrypted",
          page_age: null
        }]
      },
      { type: "server_tool_use", id: "srvtoolu_4", name: "web_fetch", input: { url: "https://example.com/contacts" } },
      {
        type: "web_fetch_tool_result",
        tool_use_id: "srvtoolu_4",
        content: {
          type: "web_fetch_result",
          url: "https://example.com/contacts",
          retrieved_at: null,
          content: {
            type: "document",
            source: { type: "text", media_type: "text/plain", data: "Anna" },
            title: null,
            citations: { enabled: true }
          }
        }
      },
      { type: "server_tool_use", id: "srvtoolu_5", name: "web_fetch", input: { url: "https://example.com/missing" } },
      {
        type: "web_fetch_tool_result",
        tool_use_id: "srvtoolu_5",
        content: { type: "web_fetch_tool_result_error", error_code: "url_not_accessible" }
      },
      { type: "server_tool_use", id: "srvtoolu_6", name: "code_execution", input: { code: "print(1)" } },
      {
        type: "code_execution_tool_result",
        tool_use_id: "srvtoolu_6",
        content: { type: "code_execution_result", stdout: "1\n", stderr: "", return_code: 0, content: [] }
      },
      { type: "server_tool_use", id: "srvtoolu_7", name: "code_execution", input: { code: "print(2)" } },
      {
        type: "code_execution_tool_result",
        tool_use_id: "srvtoolu_7",
        content: { type: "code_execution_tool_result_error", error_code: "unavailable" }
      },
      { type: "server_tool_use", id: "srvtoolu_8", name: "code_execution", input: { code: "print(3)" } },
      {
        type: "code_execution_tool_result",
        tool_use_id: "srvtoolu_8",
        content: {
          type: "encrypted_code_execution_result",
          encrypted_stdout: "encrypted",
          stderr: "",
          return_code: 0,
          content: []
        }
      },
      { type: "tool_use", id: "toolu_1", name: "ListContacts", input: { name: "Anna" } }
    ]

    const message = (content: ReadonlyArray<unknown>, stop_reason: string | null) => ({
      id: "msg_test_1",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-4-20250514",
      content,
      stop_reason,
      stop_sequence: null,
      usage: {
        cache_creation: null,
        cache_creation_input_tokens: null,
        cache_read_input_tokens: null,
        inference_geo: null,
        input_tokens: 1,
        output_tokens: 1,
        service_tier: null
      }
    })

    const streamEvents = (content: ReadonlyArray<any>) => [
      { type: "message_start", message: message([], null) },
      ...content.flatMap((block, index) =>
        "input" in block
          ? [
            { type: "content_block_start", index, content_block: { ...block, input: {} } },
            {
              type: "content_block_delta",
              index,
              delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) }
            },
            { type: "content_block_stop", index }
          ]
          : [{ type: "content_block_start", index, content_block: block }, { type: "content_block_stop", index }]
      ),
      { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: "message_stop" }
    ]

    // Answers the first request with `first` and every later request with text.
    const makeLayer = (requests: Array<HttpClientRequest.HttpClientRequest>, first: ReadonlyArray<unknown>) =>
      AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
        Layer.provide(Layer.succeed(
          HttpClient.HttpClient,
          makeHttpClient(Effect.fnUntraced(function*(request) {
            requests.push(request)
            const body = yield* getRequestBody(request)
            if (requests.length > 1) {
              return jsonResponse(request, message([{ type: "text", text: "Done" }], "end_turn"))
            }
            return body.stream
              ? sseResponse(request, streamEvents(first))
              : jsonResponse(request, message(first, "tool_use"))
          }))
        ))
      )

    for (const mode of ["generateText", "streamText"] as const) {
      it.effect(`replays provider-executed results in the assistant message (${mode})`, () => {
        const requests: Array<HttpClientRequest.HttpClientRequest> = []
        return Effect.gen(function*() {
          const prompt = Prompt.make("Which contacts are there?")
          const firstParts: ReadonlyArray<AiResponse.AnyPart> = mode === "generateText"
            ? (yield* LanguageModel.generateText({ prompt, toolkit })).content
            : globalThis.Array.from(yield* Stream.runCollect(LanguageModel.streamText({ prompt, toolkit })))

          // The public success result stays the bare array of tool references
          const searchResult = firstParts
            .filter((part) => part.type === "tool-result")
            .find((part) => part.id === "srvtoolu_1")
          assertDefined(searchResult)
          assert.deepStrictEqual(searchResult.result, toolReferences)

          const encryptedResult = firstParts
            .filter((part) => part.type === "tool-result")
            .find((part) => part.id === "srvtoolu_8")
          assertDefined(encryptedResult)
          assert.isFalse(encryptedResult.isFailure)

          yield* LanguageModel.generateText({
            prompt: Prompt.concat(prompt, Prompt.fromResponseParts(firstParts)),
            toolkit,
            disableToolCallResolution: true
          })

          const body = yield* getRequestBody(requests[1])
          assert.deepStrictEqual(body.messages.map((message: any) => message.role), ["user", "assistant", "user"])
          assert.deepStrictEqual(body.messages[1].content, content)
          assert.deepStrictEqual(body.messages[2].content.map((block: any) => block.tool_use_id), ["toolu_1"])
        }).pipe(
          Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-20250514")),
          Effect.provide(toolkitLayer),
          Effect.provide(makeLayer(requests, content))
        )
      })
    }

    const codeExecutionOperations = [
      {
        name: "code_execution",
        input: { code: "print(1)" },
        result: { type: "code_execution_result", stdout: "1\n", stderr: "", return_code: 0, content: [] }
      },
      {
        name: "bash_code_execution",
        input: { command: "printf hello" },
        result: { type: "bash_code_execution_result", stdout: "hello", stderr: "", return_code: 0, content: [] }
      },
      {
        name: "text_editor_code_execution",
        input: { command: "create", path: "/tmp/example.txt", file_text: "hello" },
        result: { type: "text_editor_code_execution_create_result", is_file_update: false }
      },
      {
        name: "text_editor_code_execution",
        input: { command: "view", path: "/tmp/example.txt" },
        result: {
          type: "text_editor_code_execution_view_result",
          content: "hello",
          file_type: "text",
          num_lines: 1,
          start_line: 1,
          total_lines: 1
        }
      },
      {
        name: "text_editor_code_execution",
        input: { command: "str_replace", path: "/tmp/example.txt", old_str: "hello", new_str: "world" },
        result: {
          type: "text_editor_code_execution_str_replace_result",
          lines: ["world"],
          new_lines: 1,
          new_start: 1,
          old_lines: 1,
          old_start: 1
        }
      },
      {
        name: "bash_code_execution",
        input: { command: "pwd" },
        result: { type: "bash_code_execution_tool_result_error", error_code: "unavailable" }
      },
      {
        name: "text_editor_code_execution",
        input: { command: "view", path: "/tmp/missing.txt" },
        result: {
          type: "text_editor_code_execution_tool_result_error",
          error_code: "file_not_found",
          error_message: null
        }
      }
    ]

    for (const mode of ["generateText", "streamText"] as const) {
      it.effect(`completes and replays CodeExecution_20250825 operations (${mode})`, () => {
        const requests: Array<HttpClientRequest.HttpClientRequest> = []
        const toolkit = Toolkit.make(AnthropicTool.CodeExecution_20250825())
        const content = codeExecutionOperations.flatMap(({ input, name, result }, index) => [
          { type: "server_tool_use", id: `srvtoolu_${index}`, name, input },
          { type: `${name}_tool_result`, tool_use_id: `srvtoolu_${index}`, content: result }
        ])
        return Effect.gen(function*() {
          const prompt = Prompt.make("Create, read, and edit a file, then run a command")
          const parts: ReadonlyArray<AiResponse.AnyPart> = mode === "generateText"
            ? (yield* LanguageModel.generateText({ prompt, toolkit })).content
            : globalThis.Array.from(yield* Stream.runCollect(LanguageModel.streamText({ prompt, toolkit })))

          assert.deepStrictEqual(
            parts.filter((part) => part.type === "tool-result").map((part) => part.isFailure),
            [false, false, false, false, false, true, true]
          )

          yield* LanguageModel.generateText({
            prompt: Prompt.concat(prompt, Prompt.fromResponseParts(parts)),
            toolkit
          })

          const firstBody = yield* getRequestBody(requests[0])
          assert.deepStrictEqual(firstBody.tools, [{ name: "code_execution", type: "code_execution_20250825" }])
          const body = yield* getRequestBody(requests[1])
          assert.deepStrictEqual(body.messages.map((message: any) => message.role), ["user", "assistant"])
          assert.deepStrictEqual(body.messages[1].content, content)
        }).pipe(
          Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-20250514")),
          Effect.provide(makeLayer(requests, content))
        )
      })
    }

    it.effect("sends defer_loading only for tools that opt in", () =>
      Effect.gen(function*() {
        const requests: Array<HttpClientRequest.HttpClientRequest> = []
        yield* LanguageModel.generateText({
          prompt: "Which contacts are there?",
          toolkit: Toolkit.make(
            ListContacts.annotate(AnthropicTool.DeferLoading, true),
            Tool.make("Ping", { parameters: Schema.Struct({ host: Schema.String }) }),
            AnthropicTool.ToolSearchRegex_20251119()
          ),
          disableToolCallResolution: true
        }).pipe(
          Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-20250514")),
          Effect.provide(makeLayer(requests, [{ type: "text", text: "Done" }]))
        )

        const body = yield* getRequestBody(requests[0])
        assert.deepStrictEqual(
          body.tools.map((tool: any) => [tool.name, tool.defer_loading]),
          [["ListContacts", true], ["Ping", undefined], ["tool_search_tool_regex", undefined]]
        )
      }))
  })

  // The packaged `Memory_20250818` tool ships `customName: "AnthropicMemory"` /
  // `providerName: "memory"`, and is a client-executed provider tool. These
  // tests cover the round-trip that was broken on beta.98 (see #2615):
  //  - the provider wire name ("memory") must resolve to the toolkit's custom
  //    name ("AnthropicMemory"), otherwise `makeResponse` raises ToolNotFound
  //  - `view_range` uses `Schema.optionalKey`, otherwise the Anthropic codec
  //    rejects the tool schema with "Unsupported AST Undefined"
  //  - `create` must carry `file_text`, otherwise the file body is dropped
  describe("Memory tool", () => {
    const memoryResponse = (request: HttpClientRequest.HttpClientRequest, input: unknown) =>
      jsonResponse(request, {
        id: "msg_test_1",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-4-20250514",
        content: [{ type: "tool_use", id: "toolu_mem_1", name: "memory", input }],
        stop_reason: "tool_use",
        stop_sequence: null,
        usage: {
          cache_creation: null,
          cache_creation_input_tokens: null,
          cache_read_input_tokens: null,
          inference_geo: null,
          input_tokens: 10,
          output_tokens: 5,
          service_tier: null
        }
      })

    it.effect("resolves the provider wire name to the tool's custom name (view)", () =>
      Effect.gen(function*() {
        let receivedParams: unknown = undefined
        const toolkit = Toolkit.make(AnthropicTool.Memory_20250818({}))
        const toolkitLayer = toolkit.toLayer({
          AnthropicMemory: (params) => {
            receivedParams = params
            return Effect.succeed("memory listing")
          }
        })

        const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
          Layer.provide(Layer.succeed(
            HttpClient.HttpClient,
            makeHttpClient((request) => Effect.succeed(memoryResponse(request, { command: "view", path: "/memories" })))
          ))
        )

        const response = yield* LanguageModel.generateText({
          prompt: "check memory",
          toolkit
        }).pipe(
          Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-20250514")),
          Effect.provide(toolkitLayer),
          Effect.provide(layer)
        )

        // Handler was resolved under the custom name and received the decoded command
        assert.deepStrictEqual(receivedParams, { command: "view", path: "/memories" })

        const toolResult = response.toolResults[0]
        assert.isDefined(toolResult)
        assert.strictEqual(toolResult.name, "AnthropicMemory")
        assert.strictEqual(toolResult.result, "memory listing")
      }))

    it.effect("decodes the create command including file_text", () =>
      Effect.gen(function*() {
        let receivedParams: unknown = undefined
        const toolkit = Toolkit.make(AnthropicTool.Memory_20250818({}))
        const toolkitLayer = toolkit.toLayer({
          AnthropicMemory: (params) => {
            receivedParams = params
            return Effect.succeed("File created successfully at: /memories/notes.txt")
          }
        })

        const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
          Layer.provide(Layer.succeed(
            HttpClient.HttpClient,
            makeHttpClient((request) =>
              Effect.succeed(memoryResponse(request, {
                command: "create",
                path: "/memories/notes.txt",
                file_text: "hello world"
              }))
            )
          ))
        )

        const response = yield* LanguageModel.generateText({
          prompt: "save a note",
          toolkit
        }).pipe(
          Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-20250514")),
          Effect.provide(toolkitLayer),
          Effect.provide(layer)
        )

        assert.deepStrictEqual(receivedParams, {
          command: "create",
          path: "/memories/notes.txt",
          file_text: "hello world"
        })
        assert.strictEqual(response.toolResults[0]?.name, "AnthropicMemory")
      }))
  })

  describe("Text editor tool", () => {
    it("decodes insert_text for the insert command", () => {
      const input = { command: "insert", path: "notes.md", insert_line: 0, insert_text: "# Notes\n" } as const
      const tool = AnthropicTool.TextEditor_20250728({})
      assert.deepStrictEqual(Schema.decodeUnknownSync(tool.parametersSchema)(input), input)
    })

    it("decodes new_str for the legacy insert command", () => {
      const input = { command: "insert", path: "notes.md", insert_line: 0, new_str: "# Notes\n" } as const
      const tool = AnthropicTool.TextEditor_20250124({})
      assert.deepStrictEqual(Schema.decodeUnknownSync(tool.parametersSchema)(input), input)
      assert.deepStrictEqual(Schema.decodeUnknownSync(AnthropicTool.TextEditorInsertCommand)(input), input)
    })
  })

  describe("provider tool names", () => {
    const toolkit = Toolkit.make(
      AnthropicTool.Memory_20250818({}),
      AnthropicTool.ComputerUse_20241022({ displayWidthPx: 800, displayHeightPx: 600 })
    )

    const generate = Effect.fnUntraced(function*(
      options: Omit<LanguageModel.GenerateTextOptions<typeof toolkit.tools>, "toolkit">,
      content: ReadonlyArray<unknown> = [{ type: "text", text: "Done" }]
    ) {
      let capturedRequest: HttpClientRequest.HttpClientRequest | undefined = undefined
      const layer = AnthropicClient.layer({ apiKey: Redacted.make("sk-test-key") }).pipe(
        Layer.provide(Layer.succeed(
          HttpClient.HttpClient,
          makeHttpClient((request) => {
            capturedRequest = request
            return Effect.succeed(jsonResponse(request, {
              id: "msg_test_1",
              type: "message",
              role: "assistant",
              model: "claude-sonnet-4-20250514",
              content,
              stop_reason: "end_turn",
              stop_sequence: null,
              usage: {
                cache_creation: null,
                cache_creation_input_tokens: null,
                cache_read_input_tokens: null,
                inference_geo: null,
                input_tokens: 1,
                output_tokens: 1,
                service_tier: null
              }
            }))
          })
        ))
      )

      const response = yield* LanguageModel.generateText({
        ...options,
        toolkit,
        disableToolCallResolution: true
      }).pipe(
        Effect.provide(AnthropicLanguageModel.model("claude-sonnet-4-20250514")),
        Effect.provide(layer)
      )

      assertDefined(capturedRequest)
      return { body: yield* getRequestBody(capturedRequest), response }
    })

    it.effect("sends provider names for an explicit tool choice and replayed tool calls", () =>
      Effect.gen(function*() {
        const { body } = yield* generate({
          prompt: Prompt.make([
            { role: "user", content: "what do you remember?" },
            {
              role: "assistant",
              content: [{
                type: "tool-call",
                id: "toolu_mem_1",
                name: "AnthropicMemory",
                params: { command: "view", path: "/memories" },
                providerExecuted: false
              }]
            }
          ]),
          toolChoice: { tool: "AnthropicMemory" }
        })

        assert.deepStrictEqual(body.tool_choice, { type: "tool", name: "memory" })
        assert.strictEqual(body.messages[1].content[0].name, "memory")
      }))

    it.effect("keeps provider tools selected by a oneOf tool choice", () =>
      Effect.gen(function*() {
        const { body } = yield* generate({
          prompt: "remember this",
          toolChoice: { oneOf: ["AnthropicMemory"] }
        })

        assert.deepStrictEqual(body.tools.map((tool: any) => tool.name), ["memory"])
      }))

    it.effect("decodes ComputerUse_20241022 calls named computer", () =>
      Effect.gen(function*() {
        const { response } = yield* generate({ prompt: "take a screenshot" }, [
          { type: "tool_use", id: "toolu_cu_1", name: "computer", input: { action: "screenshot" } }
        ])

        assert.strictEqual(response.toolCalls[0]?.name, "AnthropicComputerUse")
      }))
  })

  // Client-executed (`requiresHandler`) provider tools have their `parameters`
  // decoded via `toCodecAnthropic` when the model calls them. Optional
  // parameters must use `Schema.optionalKey` (not `Schema.optional`), otherwise
  // the codec rejects the schema with "Unsupported AST Undefined" (see #2615).
  describe("client provider tool parameters compile with the Anthropic codec", () => {
    const displayArgs = { displayWidthPx: 800, displayHeightPx: 600 }
    const clientTools: ReadonlyArray<readonly [string, Tool.AnyProviderDefined]> = [
      ["Bash_20241022", AnthropicTool.Bash_20241022({})],
      ["Bash_20250124", AnthropicTool.Bash_20250124({})],
      ["ComputerUse_20241022", AnthropicTool.ComputerUse_20241022(displayArgs)],
      ["ComputerUse_20250124", AnthropicTool.ComputerUse_20250124(displayArgs)],
      ["ComputerUse_20251124", AnthropicTool.ComputerUse_20251124(displayArgs)],
      ["Memory_20250818", AnthropicTool.Memory_20250818({})],
      ["TextEditor_20241022", AnthropicTool.TextEditor_20241022({})],
      ["TextEditor_20250124", AnthropicTool.TextEditor_20250124({})],
      ["TextEditor_20250429", AnthropicTool.TextEditor_20250429({})],
      ["TextEditor_20250728", AnthropicTool.TextEditor_20250728({})]
    ]

    for (const [name, tool] of clientTools) {
      it(name, () => {
        const codec = AnthropicStructuredOutput.toCodecAnthropic(tool.parametersSchema)
        assert.isDefined(codec)
      })
    }
  })
})

interface Filter {
  readonly name?: string | undefined
  readonly OR?: ReadonlyArray<Filter>
}

const Filter = Schema.Struct({
  name: Schema.optional(Schema.String),
  OR: Schema.optionalKey(Schema.Array(Schema.suspend((): Schema.Codec<Filter> => Filter)))
}).annotate({ identifier: "Filter" })

const RecursiveFilterTool = Tool.make("ListContacts", {
  // An identified alias of an identified root produces a chain of root references
  parameters: Schema.suspend(() => Schema.Struct({ filter: Filter }).annotate({ identifier: "ListContactsParams" }))
    .annotate({ identifier: "Params" })
})

const makeHttpClient = (
  handler: (
    request: HttpClientRequest.HttpClientRequest
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>
) =>
  HttpClient.makeWith(
    Effect.fnUntraced(function*(requestEffect) {
      const request = yield* requestEffect
      return yield* handler(request)
    }),
    Effect.succeed as HttpClient.HttpClient.Preprocess<HttpClientError.HttpClientError, never>
  )

const sseResponse = (
  request: HttpClientRequest.HttpClientRequest,
  events: ReadonlyArray<unknown>
): HttpClientResponse.HttpClientResponse =>
  HttpClientResponse.fromWeb(
    request,
    new Response(toSseBody(events), {
      status: 200,
      headers: {
        "content-type": "text/event-stream"
      }
    })
  )

const jsonResponse = (
  request: HttpClientRequest.HttpClientRequest,
  body: unknown
): HttpClientResponse.HttpClientResponse =>
  HttpClientResponse.fromWeb(
    request,
    new Response(JSON.stringify(body), {
      status: 200,
      headers: {
        "content-type": "application/json"
      }
    })
  )

const getRequestBody = Effect.fnUntraced(function*(request: HttpClientRequest.HttpClientRequest) {
  const body = request.body
  if (body._tag !== "Uint8Array") {
    return yield* Effect.die(new Error("Expected Uint8Array body"))
  }
  return JSON.parse(new TextDecoder().decode(body.body))
})

const toSseBody = (events: ReadonlyArray<unknown>): string =>
  events.map((event) => `event: message_stream\ndata: ${JSON.stringify(event)}\n\n`).join("")
