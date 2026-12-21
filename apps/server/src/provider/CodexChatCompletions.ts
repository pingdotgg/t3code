import * as NodeModule from "node:module";
import type * as Zod from "zod";

const { z } = NodeModule.createRequire(import.meta.url)("zod") as typeof Zod;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const CodexResponsesRequest = z.object({
  model: z.string().min(1),
  stream: z.boolean().default(false),
  instructions: z.string().nullish(),
  input: z.union([z.string(), z.array(z.record(z.string(), z.unknown()))]),
  tools: z.array(z.record(z.string(), z.unknown())).optional(),
  tool_choice: z.unknown().optional(),
  parallel_tool_calls: z.boolean().optional(),
  max_output_tokens: z.number().int().positive().nullish(),
  temperature: z.number().nullish(),
  top_p: z.number().nullish(),
  reasoning: z
    .object({
      effort: z.string().nullish(),
      summary: z.string().nullish(),
    })
    .nullish(),
  text: z
    .object({
      format: z.record(z.string(), z.unknown()).nullish(),
      verbosity: z.string().nullish(),
    })
    .nullish(),
});

export interface CodexToolTarget {
  readonly kind: "function" | "custom";
  readonly name: string;
  readonly namespace?: string;
}

export interface CodexToolMap {
  readonly byWireName: ReadonlyMap<string, CodexToolTarget>;
  readonly byKey: ReadonlyMap<string, string>;
}

type ChatContent =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail?: string } };

type ChatToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | ChatContent[] }
  | {
      role: "assistant";
      content: string | null;
      reasoning_content?: string;
      tool_calls?: ChatToolCall[];
    }
  | { role: "tool"; content: string; tool_call_id: string };

type ChatTool = {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters: Record<string, unknown>;
  };
};

const toolKey = (name: string, namespace?: string) => `${namespace ?? ""}\0${name}`;

function allocateWireName(
  taken: ReadonlyMap<string, CodexToolTarget>,
  name: string,
  namespace?: string,
): string {
  const raw = (namespace ? `${namespace}__${name}` : name).replace(/[^a-zA-Z0-9_-]/g, "_");
  const base = raw.slice(0, 64) || "tool";
  if (!taken.has(base)) return base;
  for (let suffix = 2; ; suffix++) {
    const tag = `_${suffix}`;
    const candidate = `${base.slice(0, 64 - tag.length)}${tag}`;
    if (!taken.has(candidate)) return candidate;
  }
}

function registerTools(rawTools: ReadonlyArray<Record<string, unknown>> | undefined): {
  readonly chatTools: ChatTool[];
  readonly toolMap: CodexToolMap;
} {
  const byWireName = new Map<string, CodexToolTarget>();
  const byKey = new Map<string, string>();
  const chatTools: ChatTool[] = [];

  const registerOne = (tool: Record<string, unknown>, namespace?: string) => {
    const type = tool.type;
    const name = tool.name;
    if (typeof name !== "string" || !name) return;
    if (type === "function") {
      const wireName = allocateWireName(byWireName, name, namespace);
      byWireName.set(wireName, {
        kind: "function",
        name,
        ...(namespace ? { namespace } : {}),
      });
      byKey.set(toolKey(name, namespace), wireName);
      chatTools.push({
        type: "function",
        function: {
          name: wireName,
          ...(typeof tool.description === "string" ? { description: tool.description } : {}),
          parameters: isRecord(tool.parameters)
            ? tool.parameters
            : { type: "object", properties: {} },
        },
      });
      return;
    }
    if (type === "custom") {
      const wireName = allocateWireName(byWireName, name, namespace);
      byWireName.set(wireName, {
        kind: "custom",
        name,
        ...(namespace ? { namespace } : {}),
      });
      byKey.set(toolKey(name, namespace), wireName);
      chatTools.push({
        type: "function",
        function: {
          name: wireName,
          ...(typeof tool.description === "string" ? { description: tool.description } : {}),
          parameters: {
            type: "object",
            properties: { input: { type: "string" } },
            required: ["input"],
            additionalProperties: false,
          },
        },
      });
    }
  };

  for (const tool of rawTools ?? []) {
    if (tool.type === "namespace" && typeof tool.name === "string" && Array.isArray(tool.tools)) {
      for (const nested of tool.tools) {
        if (isRecord(nested)) registerOne(nested, tool.name);
      }
      continue;
    }
    registerOne(tool);
  }
  return { chatTools, toolMap: { byWireName, byKey } };
}

function extractImagePart(part: Record<string, unknown>): ChatContent | null {
  const url =
    typeof part.image_url === "string"
      ? part.image_url
      : isRecord(part.image_url) && typeof part.image_url.url === "string"
        ? part.image_url.url
        : null;
  if (!url) return null;
  const detail =
    typeof part.detail === "string"
      ? part.detail
      : isRecord(part.image_url) && typeof part.image_url.detail === "string"
        ? part.image_url.detail
        : undefined;
  return {
    type: "image_url",
    image_url: { url, ...(detail ? { detail } : {}) },
  };
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const entry of content) {
    if (typeof entry === "string") {
      parts.push(entry);
      continue;
    }
    if (!isRecord(entry)) continue;
    if (typeof entry.text === "string") parts.push(entry.text);
    else if (typeof entry.refusal === "string") parts.push(entry.refusal);
  }
  return parts.join("\n");
}

function extractUserContent(content: unknown): string | ChatContent[] {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: ChatContent[] = [];
  let hasImage = false;
  for (const entry of content) {
    if (typeof entry === "string") {
      parts.push({ type: "text", text: entry });
      continue;
    }
    if (!isRecord(entry)) continue;
    if (
      (entry.type === "input_text" || entry.type === "text" || entry.type === "output_text") &&
      typeof entry.text === "string"
    ) {
      parts.push({ type: "text", text: entry.text });
    } else if (entry.type === "input_image" || entry.type === "image_url") {
      const image = extractImagePart(entry);
      if (image) {
        hasImage = true;
        parts.push(image);
      }
    }
  }
  if (!hasImage) {
    return parts.map((part) => (part.type === "text" ? part.text : "")).join("\n");
  }
  return parts;
}

function extractReasoningText(item: Record<string, unknown>): string {
  const fromContent = extractTextFromContent(item.content);
  if (fromContent) return fromContent;
  return extractTextFromContent(item.summary);
}

function translateResponseFormat(
  format: Record<string, unknown> | null | undefined,
): Record<string, unknown> | undefined {
  if (!format) return undefined;
  if (format.type === "json_object") return { type: "json_object" };
  if (format.type === "json_schema" && isRecord(format.schema)) {
    return {
      type: "json_schema",
      json_schema: {
        name: typeof format.name === "string" && format.name ? format.name : "response",
        schema: format.schema,
        ...(typeof format.strict === "boolean" ? { strict: format.strict } : {}),
        ...(typeof format.description === "string" ? { description: format.description } : {}),
      },
    };
  }
  return undefined;
}

function translateToolChoice(
  choice: unknown,
  toolMap: CodexToolMap,
  hasTools: boolean,
): unknown | undefined {
  if (choice === undefined || choice === null || !hasTools) return undefined;
  if (choice === "none" || choice === "auto" || choice === "required") return choice;
  if (isRecord(choice)) {
    if (choice.type === "function" && typeof choice.name === "string") {
      const namespace = typeof choice.namespace === "string" ? choice.namespace : undefined;
      const wireName =
        toolMap.byKey.get(toolKey(choice.name, namespace)) ??
        (namespace ? `${namespace}__${choice.name}` : choice.name);
      return { type: "function", function: { name: wireName } };
    }
    if (
      choice.type === "allowed_tools" &&
      (choice.mode === "auto" || choice.mode === "required" || choice.mode === "none")
    ) {
      return choice.mode;
    }
  }
  return undefined;
}

export function toChatCompletions(input: unknown) {
  const request = CodexResponsesRequest.parse(input);
  const modelName = request.model.slice(request.model.lastIndexOf("/") + 1);
  const usesThinkingExtension = /^(?:deepseek|kimi|glm)-/i.test(modelName);
  const usesOpenAiCompletionLimit = /^(?:gpt-[56](?:[.-]|$)|o[134](?:-|$))/i.test(modelName);
  const { chatTools, toolMap } = registerTools(request.tools);

  const messages: ChatMessage[] = [];
  let pendingAssistant: {
    text: string[];
    reasoning: string[];
    toolCalls: ChatToolCall[];
  } | null = null;
  let pendingToolImages: ChatContent[] = [];

  const ensureAssistant = () => {
    pendingAssistant ??= { text: [], reasoning: [], toolCalls: [] };
    return pendingAssistant;
  };
  const flushAssistant = () => {
    if (!pendingAssistant) return;
    const text = pendingAssistant.text.join("\n");
    const reasoning = pendingAssistant.reasoning.join("\n");
    if (text || reasoning || pendingAssistant.toolCalls.length > 0) {
      messages.push({
        role: "assistant",
        content: text || (pendingAssistant.toolCalls.length > 0 ? null : ""),
        ...(pendingAssistant.toolCalls.length > 0
          ? { tool_calls: pendingAssistant.toolCalls }
          : {}),
        ...(reasoning ? { reasoning_content: reasoning } : {}),
      });
    }
    pendingAssistant = null;
  };
  const flushToolImages = () => {
    if (pendingToolImages.length === 0) return;
    messages.push({ role: "user", content: pendingToolImages });
    pendingToolImages = [];
  };
  const pushSystem = (text: string) => {
    if (!text) return;
    const previous = messages.at(-1);
    if (previous?.role === "system") {
      previous.content = `${previous.content}\n\n${text}`;
      return;
    }
    messages.push({ role: "system", content: text });
  };
  const outgoingToolName = (name: string, namespace?: string) =>
    toolMap.byKey.get(toolKey(name, namespace)) ?? (namespace ? `${namespace}__${name}` : name);

  if (request.instructions) {
    pushSystem(request.instructions);
  }

  if (typeof request.input === "string") {
    messages.push({ role: "user", content: request.input });
  } else {
    for (const item of request.input) {
      const type = item.type;
      if (type === "function_call_output" || type === "custom_tool_call_output") {
        flushAssistant();
        const callId = typeof item.call_id === "string" ? item.call_id : "";
        if (!callId) continue;
        if (typeof item.output === "string") {
          messages.push({ role: "tool", tool_call_id: callId, content: item.output });
        } else if (Array.isArray(item.output)) {
          const texts: string[] = [];
          const images: ChatContent[] = [];
          for (const entry of item.output) {
            if (typeof entry === "string") {
              texts.push(entry);
            } else if (isRecord(entry)) {
              if (typeof entry.text === "string") texts.push(entry.text);
              else if (entry.type === "input_image" || entry.type === "image_url") {
                const image = extractImagePart(entry);
                if (image) images.push(image);
              }
            }
          }
          messages.push({
            role: "tool",
            tool_call_id: callId,
            content: texts.join("\n") || (images.length > 0 ? "(image attached)" : ""),
          });
          if (images.length > 0) {
            pendingToolImages.push(
              { type: "text", text: `Image from tool result ${callId}:` },
              ...images,
            );
          }
        } else {
          messages.push({
            role: "tool",
            tool_call_id: callId,
            content: item.output == null ? "" : JSON.stringify(item.output),
          });
        }
        continue;
      }

      flushToolImages();

      if (type === "reasoning") {
        const text = extractReasoningText(item);
        if (text) ensureAssistant().reasoning.push(text);
        continue;
      }
      if (type === "function_call") {
        const callId = typeof item.call_id === "string" ? item.call_id : "";
        const name = typeof item.name === "string" ? item.name : "";
        const namespace = typeof item.namespace === "string" ? item.namespace : undefined;
        const args = typeof item.arguments === "string" ? item.arguments : "{}";
        if (callId && name) {
          ensureAssistant().toolCalls.push({
            id: callId,
            type: "function",
            function: { name: outgoingToolName(name, namespace), arguments: args },
          });
        }
        continue;
      }
      if (type === "custom_tool_call") {
        const callId = typeof item.call_id === "string" ? item.call_id : "";
        const name = typeof item.name === "string" ? item.name : "";
        const customInput = typeof item.input === "string" ? item.input : "";
        if (callId && name) {
          ensureAssistant().toolCalls.push({
            id: callId,
            type: "function",
            function: {
              name: outgoingToolName(name),
              arguments: JSON.stringify({ input: customInput }),
            },
          });
        }
        continue;
      }
      if (type === "message" || (type === undefined && typeof item.role === "string")) {
        const role = item.role;
        if (role === "developer" || role === "system") {
          flushAssistant();
          pushSystem(extractTextFromContent(item.content));
        } else if (role === "user") {
          flushAssistant();
          messages.push({ role: "user", content: extractUserContent(item.content) });
        } else if (role === "assistant") {
          const text = extractTextFromContent(item.content);
          if (text) ensureAssistant().text.push(text);
        }
      }
    }
    flushAssistant();
    flushToolImages();
  }

  if (messages.length === 0) {
    throw new Error("Empty Responses API input");
  }

  const effort = request.reasoning?.effort?.trim();
  const thinkingField =
    usesThinkingExtension && effort
      ? { thinking: { type: effort === "none" ? "disabled" : "enabled" } }
      : {};
  const effortField =
    effort &&
    ((usesThinkingExtension && effort !== "none") ||
      (usesOpenAiCompletionLimit && !/-chat-latest$/i.test(modelName)))
      ? { reasoning_effort: effort }
      : {};
  const responseFormat = translateResponseFormat(request.text?.format);
  const toolChoice = translateToolChoice(request.tool_choice, toolMap, chatTools.length > 0);

  return {
    body: {
      model: request.model,
      messages,
      stream: request.stream,
      ...(request.stream ? { stream_options: { include_usage: true } } : {}),
      ...(request.max_output_tokens == null
        ? {}
        : usesOpenAiCompletionLimit
          ? { max_completion_tokens: request.max_output_tokens }
          : { max_tokens: request.max_output_tokens }),
      ...(chatTools.length > 0 ? { tools: chatTools } : {}),
      ...(toolChoice === undefined ? {} : { tool_choice: toolChoice }),
      ...(chatTools.length > 0 && request.parallel_tool_calls !== undefined
        ? { parallel_tool_calls: request.parallel_tool_calls }
        : {}),
      ...(request.temperature == null ? {} : { temperature: request.temperature }),
      ...(request.top_p == null ? {} : { top_p: request.top_p }),
      ...(responseFormat ? { response_format: responseFormat } : {}),
      ...thinkingField,
      ...effortField,
    },
    toolMap,
  };
}

const TokenCount = z.number().int().nonnegative().optional().catch(undefined);
const Usage = z
  .object({
    prompt_tokens: z.number().int().nonnegative().optional().catch(undefined),
    completion_tokens: z.number().int().nonnegative().optional().catch(undefined),
    total_tokens: z.number().int().nonnegative().optional().catch(undefined),
    prompt_tokens_details: z.object({ cached_tokens: TokenCount }).nullish().catch(undefined),
    prompt_cache_hit_tokens: TokenCount,
    completion_tokens_details: z
      .object({ reasoning_tokens: TokenCount })
      .nullish()
      .catch(undefined),
  })
  .nullish()
  .catch(undefined);

const ToolCall = z.object({
  id: z.string().min(1),
  function: z.object({
    name: z.string().min(1),
    arguments: z.string().nullish(),
  }),
});

const ChatCompletion = z.object({
  id: z.string().nullish(),
  usage: Usage,
  choices: z
    .array(
      z.object({
        finish_reason: z.string().nullish(),
        message: z.object({
          content: z.string().nullish(),
          refusal: z.string().nullish(),
          reasoning_content: z.string().nullish(),
          reasoning: z.string().nullish(),
          tool_calls: z.array(ToolCall).nullish(),
        }),
      }),
    )
    .min(1),
});

export const ChatChunk = z
  .object({
    id: z.string().nullish(),
    usage: Usage,
    choices: z
      .array(
        z.object({
          index: z.number().nullish(),
          finish_reason: z.string().nullish(),
          delta: z
            .object({
              content: z.string().nullish(),
              refusal: z.string().nullish(),
              reasoning_content: z.string().nullish(),
              reasoning: z.string().nullish(),
              tool_calls: z
                .array(
                  z.object({
                    index: z.number().int().nonnegative().nullish(),
                    id: z.string().nullish(),
                    function: z
                      .object({
                        name: z.string().nullish(),
                        arguments: z.string().nullish(),
                      })
                      .nullish(),
                  }),
                )
                .nullish(),
            })
            .nullish(),
        }),
      )
      .nullish(),
  })
  .refine(
    (chunk) => chunk.choices !== undefined || chunk.usage !== undefined || chunk.id !== undefined,
    { message: "Empty chat chunk" },
  );

export function toResponsesUsage(value: Zod.infer<typeof Usage>) {
  const inputTokens = value?.prompt_tokens ?? 0;
  const cachedTokens = Math.min(
    Math.max(0, inputTokens),
    value?.prompt_tokens_details?.cached_tokens ?? value?.prompt_cache_hit_tokens ?? 0,
  );
  const outputTokens = value?.completion_tokens ?? 0;
  const reasoningTokens = Math.min(
    Math.max(0, outputTokens),
    value?.completion_tokens_details?.reasoning_tokens ?? 0,
  );
  return {
    input_tokens: inputTokens,
    input_tokens_details: { cached_tokens: cachedTokens },
    output_tokens: outputTokens,
    output_tokens_details: { reasoning_tokens: reasoningTokens },
    total_tokens: value?.total_tokens ?? inputTokens + outputTokens,
  };
}

let generatedItemSequence = 0;
const nextItemId = (prefix: string) => `${prefix}_${++generatedItemSequence}`;

export function buildResponsesToolCallItem(
  call: { readonly id: string; readonly name: string; readonly arguments: string },
  toolMap: CodexToolMap,
) {
  if (!call.id || !call.name) throw new Error("Incomplete tool call");
  const normalizedArgs = call.arguments.trim() || "{}";
  const target = toolMap.byWireName.get(call.name);
  if (target?.kind === "custom") {
    const parsedArgs = z.record(z.string(), z.unknown()).parse(JSON.parse(normalizedArgs));
    const customInput =
      typeof parsedArgs.input === "string" ? parsedArgs.input : JSON.stringify(parsedArgs);
    return {
      id: nextItemId("ctc"),
      type: "custom_tool_call" as const,
      status: "completed" as const,
      call_id: call.id,
      name: target.name,
      input: customInput,
    };
  }
  return {
    id: nextItemId("fc"),
    type: "function_call" as const,
    status: "completed" as const,
    call_id: call.id,
    name: target?.name ?? call.name,
    ...(target?.namespace ? { namespace: target.namespace } : {}),
    arguments: normalizedArgs,
  };
}

export function fromChatCompletion(input: unknown, model: string, toolMap: CodexToolMap) {
  const result = ChatCompletion.parse(input);
  const choice = result.choices[0]!;
  if (
    !choice.finish_reason ||
    (choice.finish_reason === "tool_calls" && !choice.message.tool_calls?.length)
  ) {
    throw new Error("Incomplete Chat Completions response");
  }
  const output: Array<Record<string, unknown>> = [];
  const reasoning = choice.message.reasoning_content ?? choice.message.reasoning;
  if (reasoning) {
    output.push({
      id: nextItemId("rs"),
      type: "reasoning",
      summary: [{ type: "summary_text", text: reasoning }],
      content: [{ type: "reasoning_text", text: reasoning }],
    });
  }
  const text = [choice.message.content, choice.message.refusal].filter(Boolean).join("");
  if (text) {
    output.push({
      id: nextItemId("msg"),
      type: "message",
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text, annotations: [] }],
    });
  }
  for (const call of choice.message.tool_calls ?? []) {
    output.push(
      buildResponsesToolCallItem(
        { id: call.id, name: call.function.name, arguments: call.function.arguments ?? "" },
        toolMap,
      ),
    );
  }
  const incomplete = choice.finish_reason === "length";
  return {
    id: result.id || nextItemId("resp"),
    object: "response",
    status: incomplete ? "incomplete" : "completed",
    ...(incomplete ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
    model,
    output,
    usage: toResponsesUsage(result.usage),
  };
}
