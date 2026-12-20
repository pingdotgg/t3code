import { expect, it } from "vite-plus/test";
import { fromChatCompletion, toChatCompletions } from "./CodexChatCompletions.ts";

it("translates instructions, developer/user turns, coalesced assistant tool calls, namespaces, custom tools, and schemas", () => {
  const { body, toolMap } = toChatCompletions({
    model: "deepseek-v4.1-flash",
    stream: true,
    instructions: "Top-level instructions",
    parallel_tool_calls: true,
    tools: [
      {
        type: "function",
        name: "exec_command",
        description: "Run shell command",
        parameters: { type: "object", properties: { cmd: { type: "string" } } },
        strict: false,
      },
      {
        type: "namespace",
        name: "goals",
        description: "Goal tools",
        tools: [
          {
            type: "function",
            name: "get_goal",
            description: "Read active goal",
            parameters: { type: "object", properties: {} },
          },
        ],
      },
      {
        type: "custom",
        name: "apply_patch",
        description: "Apply a patch",
      },
      {
        type: "web_search",
        external_web_access: false,
      },
    ],
    tool_choice: { type: "function", name: "get_goal", namespace: "goals" },
    text: {
      format: {
        type: "json_schema",
        name: "codex_output_schema",
        strict: true,
        schema: { type: "object", properties: { ok: { type: "boolean" } } },
      },
    },
    input: [
      {
        type: "message",
        role: "developer",
        content: [{ type: "input_text", text: "Developer guidance" }],
      },
      {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: "Inspect this" },
          { type: "input_image", image_url: "data:image/png;base64,AAAA", detail: "high" },
        ],
      },
      {
        type: "reasoning",
        summary: [{ type: "summary_text", text: "Short summary" }],
        content: [{ type: "reasoning_text", text: "Full chain of thought" }],
      },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Running tools." }],
      },
      {
        type: "function_call",
        call_id: "call_1",
        name: "exec_command",
        arguments: '{"cmd":"ls"}',
      },
      {
        type: "function_call",
        call_id: "call_2",
        name: "get_goal",
        namespace: "goals",
        arguments: "{}",
      },
      {
        type: "custom_tool_call",
        call_id: "call_3",
        name: "apply_patch",
        input: "*** Begin Patch",
      },
      {
        type: "function_call_output",
        call_id: "call_1",
        output: [
          { type: "input_text", text: "file.txt" },
          { type: "input_image", image_url: "https://images.example/a.png" },
        ],
      },
      {
        type: "function_call_output",
        call_id: "call_2",
        output: "No active goal",
      },
      {
        type: "custom_tool_call_output",
        call_id: "call_3",
        output: "Patched",
      },
    ],
  });

  expect(body.model).toBe("deepseek-v4.1-flash");
  expect(body.stream_options).toEqual({ include_usage: true });
  expect(body.parallel_tool_calls).toBe(true);
  expect(body.tools).toEqual([
    {
      type: "function",
      function: {
        name: "exec_command",
        description: "Run shell command",
        parameters: { type: "object", properties: { cmd: { type: "string" } } },
      },
    },
    {
      type: "function",
      function: {
        name: "goals__get_goal",
        description: "Read active goal",
        parameters: { type: "object", properties: {} },
      },
    },
    {
      type: "function",
      function: {
        name: "apply_patch",
        description: "Apply a patch",
        parameters: {
          type: "object",
          properties: { input: { type: "string" } },
          required: ["input"],
          additionalProperties: false,
        },
      },
    },
  ]);
  expect(body.tool_choice).toEqual({
    type: "function",
    function: { name: "goals__get_goal" },
  });
  expect(body.response_format).toEqual({
    type: "json_schema",
    json_schema: {
      name: "codex_output_schema",
      strict: true,
      schema: { type: "object", properties: { ok: { type: "boolean" } } },
    },
  });
  expect(body.messages).toEqual([
    { role: "system", content: "Top-level instructions\n\nDeveloper guidance" },
    {
      role: "user",
      content: [
        { type: "text", text: "Inspect this" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA", detail: "high" } },
      ],
    },
    {
      role: "assistant",
      content: "Running tools.",
      reasoning_content: "Full chain of thought",
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "exec_command", arguments: '{"cmd":"ls"}' },
        },
        { id: "call_2", type: "function", function: { name: "goals__get_goal", arguments: "{}" } },
        {
          id: "call_3",
          type: "function",
          function: { name: "apply_patch", arguments: '{"input":"*** Begin Patch"}' },
        },
      ],
    },
    { role: "tool", tool_call_id: "call_1", content: "file.txt" },
    { role: "tool", tool_call_id: "call_2", content: "No active goal" },
    { role: "tool", tool_call_id: "call_3", content: "Patched" },
    {
      role: "user",
      content: [
        { type: "text", text: "Image from tool result call_1:" },
        { type: "image_url", image_url: { url: "https://images.example/a.png" } },
      ],
    },
  ]);
  expect(body).not.toHaveProperty("thinking");
  expect(body).not.toHaveProperty("reasoning_effort");

  const mapped = fromChatCompletion(
    {
      id: "chatcmpl_1",
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            reasoning_content: "Thinking...",
            content: null,
            tool_calls: [
              { id: "call_ns", function: { name: "goals__get_goal", arguments: "" } },
              {
                id: "call_custom",
                function: { name: "apply_patch", arguments: '{"input":"diff"}' },
              },
            ],
          },
        },
      ],
      usage: {
        prompt_tokens: 120,
        completion_tokens: 30,
        prompt_cache_hit_tokens: 40,
        completion_tokens_details: { reasoning_tokens: 12 },
      },
    },
    "deepseek-v4.1-flash",
    toolMap,
  );

  expect(mapped).toMatchObject({
    id: "chatcmpl_1",
    status: "completed",
    model: "deepseek-v4.1-flash",
    usage: {
      input_tokens: 120,
      input_tokens_details: { cached_tokens: 40 },
      output_tokens: 30,
      output_tokens_details: { reasoning_tokens: 12 },
      total_tokens: 150,
    },
  });
  expect(mapped.output).toEqual([
    expect.objectContaining({
      type: "reasoning",
      summary: [{ type: "summary_text", text: "Thinking..." }],
      content: [{ type: "reasoning_text", text: "Thinking..." }],
    }),
    expect.objectContaining({
      type: "function_call",
      call_id: "call_ns",
      name: "get_goal",
      namespace: "goals",
      arguments: "{}",
    }),
    expect.objectContaining({
      type: "custom_tool_call",
      call_id: "call_custom",
      name: "apply_patch",
      input: "diff",
    }),
  ]);
});

it("keeps reasoning fields off when effort is unset and applies model-family mappings when set", () => {
  const defaultDeepSeek = toChatCompletions({
    model: "deepseek-v4.1-flash",
    reasoning: { summary: "auto" },
    tools: [{ type: "web_search", external_web_access: false }],
    tool_choice: "none",
    input: "hi",
  });
  expect(defaultDeepSeek.body).not.toHaveProperty("thinking");
  expect(defaultDeepSeek.body).not.toHaveProperty("reasoning_effort");
  expect(defaultDeepSeek.body).not.toHaveProperty("tools");
  expect(defaultDeepSeek.body).not.toHaveProperty("tool_choice");

  const disabledDeepSeek = toChatCompletions({
    model: "deepseek-v4.1-flash",
    reasoning: { effort: "none" },
    max_output_tokens: 512,
    input: "hi",
  });
  expect(disabledDeepSeek.body).toMatchObject({
    max_tokens: 512,
    thinking: { type: "disabled" },
  });
  expect(disabledDeepSeek.body).not.toHaveProperty("reasoning_effort");

  const openAi = toChatCompletions({
    model: "gpt-5.2",
    reasoning: { effort: "high" },
    max_output_tokens: 1024,
    input: "hi",
  });
  expect(openAi.body).toMatchObject({
    max_completion_tokens: 1024,
    reasoning_effort: "high",
  });
  expect(openAi.body).not.toHaveProperty("max_tokens");
  expect(openAi.body).not.toHaveProperty("thinking");
});

it("marks length-truncated completions as incomplete and preserves refusals", () => {
  const result = fromChatCompletion(
    {
      id: "chatcmpl_len",
      choices: [
        {
          finish_reason: "length",
          message: { content: null, refusal: "Truncated refusal" },
        },
      ],
    },
    "deepseek-v4.1-flash",
    { byWireName: new Map(), byKey: new Map() },
  );
  expect(result).toMatchObject({
    status: "incomplete",
    incomplete_details: { reason: "max_output_tokens" },
    output: [
      expect.objectContaining({
        type: "message",
        content: [{ type: "output_text", text: "Truncated refusal", annotations: [] }],
      }),
    ],
  });
});
