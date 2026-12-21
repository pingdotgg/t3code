// oxlint-disable effecttsgo/node-builtin-import effecttsgo/global-fetch -- Native HTTP protocol adapter test for Codex BYOK Chat Completions.
import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";
import { expect, it } from "vite-plus/test";
import { startCodexChatCompletionsProxy } from "./CodexChatCompletionsProxy.ts";

it("translates streamed and non-streamed Responses traffic, rejects broken streams, and hides upstream errors", async () => {
  const requests: Array<Record<string, unknown>> = [];
  let mode: "tools" | "text" | "length" | "broken" | "error" | "hang" = "tools";
  const disconnected = Promise.withResolvers<void>();
  const upstream = NodeHttp.createServer(async (request, response) => {
    expect(request.headers.authorization).toBe("Bearer upstream-key");
    if (request.url === "/v1/openai/native/models") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ data: [{ id: "deepseek-v4.1-flash" }] }));
      return;
    }
    expect(request.url).toBe("/v1/openai/native/chat/completions");
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
    requests.push(body);
    if (mode === "error") {
      response.writeHead(429);
      response.end("upstream-key leaked");
      return;
    }
    if (!body.stream) {
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          id: "chatcmpl_sync",
          choices: [{ finish_reason: "stop", message: { content: "ok" } }],
          usage: { prompt_tokens: 10, completion_tokens: 2 },
        }),
      );
      return;
    }
    response.setHeader("content-type", "text/event-stream");
    if (mode === "hang") {
      response.on("close", () => disconnected.resolve());
      response.write("data: ");
      return;
    }
    const send = (delta: unknown, finish: string | null = null) =>
      response.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\r\n\r\n`,
      );
    if (mode === "tools") {
      send({ reasoning_content: "Check goal." });
      send({
        tool_calls: [
          {
            index: 0,
            id: "call-one",
            function: { name: "goals__get_", arguments: '{"a":' },
          },
        ],
      });
      // Gateways frequently send null id/name on continuation tool chunks.
      send({
        tool_calls: [{ index: 0, id: null, function: { name: "goal", arguments: "1}" } }],
      });
      // Some gateways omit index for a second tool call in the same turn.
      send({
        tool_calls: [
          { id: "call-two", function: { name: "goals__get_goal", arguments: '{"b":2}' } },
        ],
      });
      send({}, "tool_calls");
    } else if (mode === "length") {
      send({ content: "partial" });
      send({}, "length");
    } else {
      send({ content: "你好" });
      if (mode !== "broken") send({}, "stop");
    }
    response.write(
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 14, completion_tokens: 6, prompt_cache_hit_tokens: 4 } })}\r\n\r\n`,
    );
    response.end("data: [DONE]\r\n\r\n");
  });
  upstream.listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(upstream, "listening");
  await using _upstream = upstream;
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture port");
  const proxy = await startCodexChatCompletionsProxy({
    baseUrl: `http://127.0.0.1:${address.port}/v1/openai/native/`,
    apiKey: "upstream-key",
    rateLimitRetry: { maxRetries: 0 },
  });
  try {
    expect((await fetch(`${proxy.baseUrl}/models`)).status).toBe(401);
    const models = await fetch(`${proxy.baseUrl}/models`, {
      headers: { authorization: `Bearer ${proxy.token}` },
    });
    expect(await models.json()).toMatchObject({ data: [{ id: "deepseek-v4.1-flash" }] });

    const bad = await fetch(`${proxy.baseUrl}/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4.1-flash", input: [] }),
    });
    expect(bad.status).toBe(400);

    const streamed = await fetch(`${proxy.baseUrl}/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-v4.1-flash",
        stream: true,
        input: "Check goal",
        tools: [
          {
            type: "namespace",
            name: "goals",
            tools: [{ type: "function", name: "get_goal", parameters: { type: "object" } }],
          },
        ],
      }),
    });
    const frames = (await streamed.text())
      .split("\n\n")
      .filter(Boolean)
      .map((frame) => JSON.parse(frame.split("\ndata: ")[1]!));
    expect(frames[0]?.type).toBe("response.created");
    expect(
      frames.find((frame) => frame.type === "response.reasoning_summary_text.delta"),
    ).toMatchObject({
      delta: "Check goal.",
    });
    const completed = frames.at(-1);
    expect(completed?.type).toBe("response.completed");
    expect(completed?.response.usage).toEqual({
      input_tokens: 14,
      input_tokens_details: { cached_tokens: 4 },
      output_tokens: 6,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 20,
    });
    expect(completed?.response.output).toEqual([
      expect.objectContaining({
        type: "reasoning",
        content: [{ type: "reasoning_text", text: "Check goal." }],
      }),
      expect.objectContaining({
        type: "function_call",
        call_id: "call-one",
        name: "get_goal",
        namespace: "goals",
        arguments: '{"a":1}',
      }),
      expect.objectContaining({
        type: "function_call",
        call_id: "call-two",
        name: "get_goal",
        namespace: "goals",
        arguments: '{"b":2}',
      }),
    ]);

    mode = "text";
    const sync = await fetch(`${proxy.baseUrl}/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4.1-flash", stream: false, input: "hi" }),
    });
    expect(await sync.json()).toMatchObject({
      id: "chatcmpl_sync",
      status: "completed",
      output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
    });

    mode = "length";
    const truncated = await (
      await fetch(`${proxy.baseUrl}/responses`, {
        method: "POST",
        headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "deepseek-v4.1-flash", stream: true, input: "hi" }),
      })
    ).text();
    expect(truncated).toContain("event: response.incomplete");

    mode = "broken";
    const broken = await (
      await fetch(`${proxy.baseUrl}/responses`, {
        method: "POST",
        headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "deepseek-v4.1-flash", stream: true, input: "hi" }),
      })
    ).text();
    expect(broken).toContain("event: response.failed");
    expect(broken).not.toContain("event: response.completed");
    const brokenFrames = broken
      .split("\n\n")
      .filter(Boolean)
      .map((frame) => JSON.parse(frame.split("\ndata: ")[1]!));
    expect(brokenFrames.at(-1)?.response.id).toBe(brokenFrames[0]?.response.id);

    mode = "hang";
    const controller = new AbortController();
    const pending = await fetch(`${proxy.baseUrl}/responses`, {
      method: "POST",
      signal: controller.signal,
      headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4.1-flash", stream: true, input: "cancel" }),
    });
    controller.abort();
    await expect(pending.text()).rejects.toThrow();
    await disconnected.promise;

    mode = "error";
    const rejected = await fetch(`${proxy.baseUrl}/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4.1-flash", stream: false, input: "hi" }),
    });
    expect(rejected.status).toBe(429);
    expect(await rejected.text()).not.toContain("upstream-key");
  } finally {
    await proxy.close();
  }
});

it("retries transient 429 responses using Retry-After and backoff, and shares cooldown across requests", async () => {
  let attempts = 0;
  let currentNow = 1_000_000;
  const sleeps: number[] = [];
  const upstream = NodeHttp.createServer(async (request, response) => {
    for await (const _chunk of request) {
      // Drain request body before responding.
    }
    attempts += 1;
    if (attempts === 1) {
      response.writeHead(429, {
        "content-type": "application/json",
        "retry-after": "3",
      });
      response.end(
        JSON.stringify({ error: { message: "RPM exceeded", code: "rate_limit_exceeded" } }),
      );
      return;
    }
    if (attempts === 2) {
      response.writeHead(429, {
        "content-type": "application/json",
        // HTTP-date 20s ahead of fake clock at 1_003_000ms (exceeds maxDelayMs=16s, fits maxTotalWaitMs=30s).
        "retry-after": "Thu, 01 Jan 1970 00:17:03 GMT",
      });
      response.end(JSON.stringify({ error: { message: "Still busy" } }));
      return;
    }
    if (attempts === 3) {
      response.writeHead(429, {
        "content-type": "application/json",
      });
      response.end(JSON.stringify({ error: { message: "No Retry-After" } }));
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        id: `chatcmpl_${attempts}`,
        choices: [{ finish_reason: "stop", message: { content: "recovered" } }],
        usage: { prompt_tokens: 5, completion_tokens: 2 },
      }),
    );
  });
  upstream.listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(upstream, "listening");
  await using _upstream = upstream;
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture port");
  const proxy = await startCodexChatCompletionsProxy({
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    apiKey: "secret-api-key",
    rateLimitRetry: {
      maxRetries: 3,
      baseDelayMs: 2_000,
      maxDelayMs: 16_000,
      maxTotalWaitMs: 30_000,
      jitterRatio: 0,
      now: () => currentNow,
      sleep: async (ms) => {
        sleeps.push(ms);
        currentNow += ms;
      },
    },
  });
  try {
    const recovered = await fetch(`${proxy.baseUrl}/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4.1-flash", stream: false, input: "hi" }),
    });
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toMatchObject({
      id: "chatcmpl_4",
      status: "completed",
      output: [{ type: "message", content: [{ type: "output_text", text: "recovered" }] }],
    });
    expect(attempts).toBe(4);
    // Attempt 0: Retry-After 3s; attempt 1: HTTP-date 20s (> maxDelayMs=16s); attempt 2: remaining budget 7s.
    expect(sleeps).toEqual([3_000, 20_000, 7_000]);

    // Roll back into the 20s Retry-After cooldown window (18s before its expiry) to verify it was not clamped to 16s.
    currentNow = 1_003_000 + 2_000;
    const afterCooldown = await fetch(`${proxy.baseUrl}/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4.1-flash", stream: false, input: "next" }),
    });
    expect(afterCooldown.status).toBe(200);
    expect(sleeps).toEqual([3_000, 20_000, 7_000, 25_000]);
  } finally {
    await proxy.close();
  }
});

it("forwards rate-limit headers, scrubs secrets, skips non-retryable or over-budget 429s, and aborts during backoff", async () => {
  let scenario: "over-budget" | "quota" | "abort" = "over-budget";
  let upstreamAttempts = 0;
  const sleepStarted = Promise.withResolvers<void>();
  const sleepAborted = Promise.withResolvers<void>();
  const upstream = NodeHttp.createServer(async (request, response) => {
    for await (const _chunk of request) {
      // Drain request body before responding.
    }
    if (request.url === "/v1/models") {
      response.writeHead(429, {
        "content-type": "application/json",
        "retry-after": "60",
        "m-traceid": "trace-models-1",
      });
      response.end(
        JSON.stringify({
          error: {
            message: "Model list rate limited for secret-api-key",
            code: "rate_limit_exceeded",
          },
        }),
      );
      return;
    }
    upstreamAttempts += 1;
    if (scenario === "over-budget") {
      response.writeHead(429, {
        "content-type": "application/json",
        "retry-after": "120",
        "x-ratelimit-remaining-requests": "0",
        "m-traceid": "trace-abc-123",
        "x-request-id": "bad-\u00e9-header",
        "set-cookie": "session=secret-cookie",
      });
      response.end(
        JSON.stringify({
          error: {
            message: "TPM limit hit for secret-api-key with Bearer tok-999",
            type: "rate_limit_error",
            code: "rate_limit_exceeded",
          },
        }),
      );
      return;
    }
    if (scenario === "quota") {
      response.writeHead(429, {
        "content-type": "application/json",
        "m-traceid": "trace-quota-1",
      });
      response.end(
        JSON.stringify({
          error: {
            message: "Insufficient balance",
            type: "insufficient_quota",
            code: "insufficient_quota",
          },
        }),
      );
      return;
    }
    response.writeHead(429, { "content-type": "application/json", "retry-after": "10" });
    response.end(JSON.stringify({ error: { message: "Busy" } }));
  });
  upstream.listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(upstream, "listening");
  await using _upstream = upstream;
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture port");
  const sleeps: number[] = [];
  const proxy = await startCodexChatCompletionsProxy({
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    apiKey: "secret-api-key",
    rateLimitRetry: {
      maxRetries: 3,
      baseDelayMs: 2_000,
      maxDelayMs: 16_000,
      maxTotalWaitMs: 30_000,
      jitterRatio: 0,
      sleep: (ms, signal) => {
        sleeps.push(ms);
        sleepStarted.resolve();
        return new Promise((_resolve, reject) => {
          const onAbort = () => {
            sleepAborted.resolve();
            reject(signal.reason ?? new Error("Aborted"));
          };
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
        });
      },
    },
  });
  try {
    const overBudget = await fetch(`${proxy.baseUrl}/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4.1-flash", stream: false, input: "hi" }),
    });
    expect(overBudget.status).toBe(429);
    expect(overBudget.headers.get("retry-after")).toBe("120");
    expect(overBudget.headers.get("x-ratelimit-remaining-requests")).toBe("0");
    expect(overBudget.headers.get("m-traceid")).toBe("trace-abc-123");
    expect(overBudget.headers.get("x-request-id")).toBeNull();
    expect(overBudget.headers.get("set-cookie")).toBeNull();

    const modelsRejected = await fetch(`${proxy.baseUrl}/models`, {
      headers: { authorization: `Bearer ${proxy.token}` },
    });
    expect(modelsRejected.status).toBe(429);
    expect(modelsRejected.headers.get("retry-after")).toBe("60");
    expect(modelsRejected.headers.get("m-traceid")).toBe("trace-models-1");
    expect(await modelsRejected.json()).toEqual({
      error: {
        message: "Upstream model listing failed (429): Model list rate limited for [REDACTED]",
        type: "rate_limit_error",
        code: "rate_limit_exceeded",
      },
    });
    const overBudgetBody = (await overBudget.json()) as {
      error: { message: string; type: string; code?: string };
    };
    expect(overBudgetBody.error).toEqual({
      message:
        "Upstream Chat Completions request failed (429): TPM limit hit for [REDACTED] with Bearer [REDACTED]",
      type: "rate_limit_error",
      code: "rate_limit_exceeded",
    });
    expect(upstreamAttempts).toBe(1);
    expect(sleeps).toEqual([]);

    scenario = "quota";
    const quota = await fetch(`${proxy.baseUrl}/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4.1-flash", stream: false, input: "hi" }),
    });
    expect(quota.status).toBe(429);
    expect(quota.headers.get("m-traceid")).toBe("trace-quota-1");
    expect(await quota.json()).toEqual({
      error: {
        message: "Upstream Chat Completions request failed (429): Insufficient balance",
        type: "insufficient_quota",
        code: "insufficient_quota",
      },
    });
    expect(upstreamAttempts).toBe(2);
    expect(sleeps).toEqual([]);

    scenario = "abort";
    const abortController = new AbortController();
    const pending = fetch(`${proxy.baseUrl}/responses`, {
      method: "POST",
      signal: abortController.signal,
      headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4.1-flash", stream: false, input: "cancel" }),
    });
    await sleepStarted.promise;
    abortController.abort();
    await expect(pending).rejects.toThrow();
    await sleepAborted.promise;
    expect(upstreamAttempts).toBe(3);
    expect(sleeps).toEqual([10_000]);
  } finally {
    await proxy.close();
  }
});

it("handles nullable SSE chunks, multi-chunk reused tool indexes, malformed function args, and mid-stream errors", async () => {
  let scenario: "quirky-tools" | "stream-error" | "string-error" | "unknown-object" =
    "quirky-tools";
  const upstream = NodeHttp.createServer(async (request, response) => {
    for await (const _chunk of request) {
      // Drain request body before responding.
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    if (scenario === "stream-error") {
      response.write(
        `data: ${JSON.stringify({ id: null, choices: [{ index: null, delta: { content: "hi" } }] })}\n\n`,
      );
      response.end(
        `data: ${JSON.stringify({ error: { message: "Backend limit on secret-api-key", code: "rate_limit_exceeded" } })}\n\n`,
      );
      return;
    }
    if (scenario === "string-error") {
      response.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }] })}\n\n`,
      );
      response.end(`data: ${JSON.stringify({ error: "Overloaded for secret-api-key" })}\n\n`);
      return;
    }
    if (scenario === "unknown-object") {
      response.end(`data: ${JSON.stringify({ status: 429, msg: "busy" })}\n\n`);
      return;
    }
    // Empty keep-alive data frame + nullable id/index + reused index 0 across multi-chunk calls.
    response.write("data: \n\n");
    response.write(
      `data: ${JSON.stringify({
        id: null,
        choices: [
          {
            index: null,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call-a",
                  function: { name: "exec_command", arguments: '{"cmd":"ls"}' },
                },
              ],
            },
          },
        ],
      })}\n\n`,
    );
    // Second tool call reuses index 0, streamed across two chunks where the continuation omits id.
    response.write(
      `data: ${JSON.stringify({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call-b",
                  function: { name: "exec_command", arguments: '{"cmd":' },
                },
              ],
            },
          },
        ],
      })}\n\n`,
    );
    response.write(
      `data: ${JSON.stringify({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: null,
                  function: { arguments: '"pwd"}' },
                },
              ],
            },
          },
        ],
      })}\n\n`,
    );
    // Third call repeats id and full name on continuation and emits malformed JSON args.
    response.write(
      `data: ${JSON.stringify({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: null,
                  id: "call-c",
                  function: { name: "exec_command", arguments: '{"cmd":' },
                },
              ],
            },
          },
        ],
      })}\n\n`,
    );
    response.write(
      `data: ${JSON.stringify({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: null,
                  id: "call-c",
                  function: { name: "exec_command", arguments: "unterminated" },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
      })}\n\n`,
    );
    // Final usage chunk with choices: null (common on OpenAI-compatible gateways).
    response.write(
      `data: ${JSON.stringify({
        choices: null,
        usage: { prompt_tokens: 20, completion_tokens: 10 },
      })}\n\n`,
    );
    response.end("data: [DONE]\n\n");
  });
  upstream.listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(upstream, "listening");
  await using _upstream = upstream;
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture port");
  const proxy = await startCodexChatCompletionsProxy({
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    apiKey: "secret-api-key",
    rateLimitRetry: { maxRetries: 0 },
  });
  try {
    const res = await fetch(`${proxy.baseUrl}/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-v4.1-flash",
        stream: true,
        input: "run commands",
        tools: [{ type: "function", name: "exec_command", parameters: { type: "object" } }],
      }),
    });
    const frames = (await res.text())
      .split("\n\n")
      .filter(Boolean)
      .map((frame) => JSON.parse(frame.split("\ndata: ")[1]!));
    const completed = frames.at(-1);
    expect(completed?.type).toBe("response.completed");
    expect(completed?.response.usage).toEqual({
      input_tokens: 20,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 10,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 30,
    });
    expect(completed?.response.output).toEqual([
      expect.objectContaining({
        type: "function_call",
        call_id: "call-a",
        name: "exec_command",
        arguments: '{"cmd":"ls"}',
      }),
      expect.objectContaining({
        type: "function_call",
        call_id: "call-b",
        name: "exec_command",
        arguments: '{"cmd":"pwd"}',
      }),
      expect.objectContaining({
        type: "function_call",
        call_id: "call-c",
        name: "exec_command",
        arguments: '{"cmd":unterminated',
      }),
    ]);

    scenario = "stream-error";
    const failedRes = await fetch(`${proxy.baseUrl}/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4.1-flash", stream: true, input: "hi" }),
    });
    const failedFrames = (await failedRes.text())
      .split("\n\n")
      .filter(Boolean)
      .map((frame) => JSON.parse(frame.split("\ndata: ")[1]!));
    expect(failedFrames.at(-1)).toMatchObject({
      type: "response.failed",
      response: {
        status: "failed",
        error: {
          code: "rate_limit_exceeded",
          message: "Upstream Chat Completions stream failed: Backend limit on [REDACTED]",
        },
      },
    });

    scenario = "string-error";
    const stringErrRes = await fetch(`${proxy.baseUrl}/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4.1-flash", stream: true, input: "hi" }),
    });
    const stringErrFrames = (await stringErrRes.text())
      .split("\n\n")
      .filter(Boolean)
      .map((frame) => JSON.parse(frame.split("\ndata: ")[1]!));
    expect(stringErrFrames.at(-1)).toMatchObject({
      type: "response.failed",
      response: {
        status: "failed",
        error: {
          code: "server_error",
          message: "Upstream Chat Completions stream failed: Overloaded for [REDACTED]",
        },
      },
    });

    scenario = "unknown-object";
    const unknownRes = await fetch(`${proxy.baseUrl}/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4.1-flash", stream: true, input: "hi" }),
    });
    const unknownFrames = (await unknownRes.text())
      .split("\n\n")
      .filter(Boolean)
      .map((frame) => JSON.parse(frame.split("\ndata: ")[1]!));
    expect(unknownFrames.at(-1)).toMatchObject({
      type: "response.failed",
      response: {
        status: "failed",
        error: {
          code: "server_error",
          message: "Unsupported or malformed protocol payload.",
        },
      },
    });
  } finally {
    await proxy.close();
  }
});
