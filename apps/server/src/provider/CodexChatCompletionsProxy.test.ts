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
