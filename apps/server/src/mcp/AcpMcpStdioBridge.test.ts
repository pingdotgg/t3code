// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
import * as NodeStream from "node:stream";

import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { vi } from "vite-plus/test";

import {
  agyToolSchemaBytes,
  runAcpMcpDeferredProxy,
  searchUpstreamTools,
  type UpstreamMcpTool,
} from "./AcpMcpDeferredProxy.ts";
import { mcpToolSession, runAcpMcpCliFastPath, runAcpMcpStdioBridge } from "./AcpMcpStdioBridge.ts";

function makeHarness(
  responder: (request: Request) => Promise<Response> | Response,
  input = new NodeStream.PassThrough(),
) {
  const written: Array<string> = [];
  const requests: Array<{ readonly headers: Headers; readonly body: string }> = [];
  const bridge = runAcpMcpStdioBridge({
    endpoint: "http://127.0.0.1:1/mcp",
    authorization: "Bearer bridge-test",
    input,
    output: {
      write: (chunk: string) => {
        written.push(chunk);
      },
    },
    fetchImplementation: async (_url, init) => {
      const request = new Request("http://127.0.0.1:1/mcp", init);
      requests.push({ headers: request.headers, body: String(init?.body ?? "") });
      return responder(request);
    },
  });
  return { input, written, requests, bridge };
}

describe("AcpMcpStdioBridge", () => {
  it("prints structured results once in the terminal while retaining other content and errors", async () => {
    const originalEnvironment = process.env;
    using _environment = {
      [Symbol.dispose]: () => {
        process.env = originalEnvironment;
      },
    };
    process.env = {
      ...originalEnvironment,
      T3_ACP_MCP_ENDPOINT: "http://127.0.0.1:1/mcp",
      T3_ACP_MCP_AUTHORIZATION: "Bearer bridge-test",
    };
    const structuredContent = { taskId: "task-1", status: "failed" };
    const explanation = { type: "text", text: "The command failed." };
    const image = { type: "image", data: "image-data", mimeType: "image/png" };
    const result = {
      structuredContent,
      content: [{ type: "text", text: JSON.stringify(structuredContent) }, explanation, image],
      isError: true,
    };
    using fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      const message = JSON.parse(String(init?.body)) as { id?: string; method: string };
      if (message.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      return Response.json(
        {
          jsonrpc: "2.0",
          id: message.id,
          result: message.method === "initialize" ? { protocolVersion: "2025-06-18" } : result,
        },
        { headers: { "mcp-session-id": "session-42" } },
      );
    });
    using output = vi.spyOn(process.stdout, "write").mockReturnValue(true);

    await runAcpMcpCliFastPath("acp-mcp-call", ["task_status", '{"taskId":"task-1"}']);

    expect(output).toHaveBeenCalledExactlyOnceWith(
      `${JSON.stringify({ ...result, content: [explanation, image] })}\n`,
    );
    expect(fetch).toHaveBeenLastCalledWith(
      "http://127.0.0.1:1/mcp",
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it("reads the arguments from stdin when given -", async () => {
    const originalEnvironment = process.env;
    using _environment = {
      [Symbol.dispose]: () => {
        process.env = originalEnvironment;
      },
    };
    process.env = {
      ...originalEnvironment,
      T3_ACP_MCP_ENDPOINT: "http://127.0.0.1:1/mcp",
      T3_ACP_MCP_AUTHORIZATION: "Bearer bridge-test",
    };
    const calls: Array<unknown> = [];
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      const message = JSON.parse(String(init?.body)) as {
        id?: string;
        method: string;
        params?: unknown;
      };
      if (message.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (message.method === "tools/call") calls.push(message.params);
      return Response.json({
        jsonrpc: "2.0",
        id: message.id,
        result:
          message.method === "initialize" ? { protocolVersion: "2025-06-18" } : { content: [] },
      });
    });
    using _output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    using _stdin = vi
      .spyOn(process, "stdin", "get")
      .mockReturnValue(
        NodeStream.Readable.from(['{"task":"say \\"hi\\"",', '"mode":"async"}\r\n']) as never,
      );

    await runAcpMcpCliFastPath("acp-mcp-call", ["delegate_task", "-"]);

    expect(calls).toEqual([
      { name: "delegate_task", arguments: { task: 'say "hi"', mode: "async" } },
    ]);
  });

  it.effect("forwards requests and replays the session id and protocol version", () =>
    Effect.gen(function* () {
      const { input, written, requests, bridge } = makeHarness((request) => {
        const body = JSON.parse(String(requests.at(-1)?.body ?? "{}")) as { id?: number };
        void request;
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id ?? null,
            result: body.id === 1 ? { protocolVersion: "2025-06-18" } : { ok: true },
          }),
          {
            status: 200,
            headers: { "content-type": "application/json", "mcp-session-id": "session-42" },
          },
        );
      });
      const fiber = yield* Effect.forkChild(bridge);

      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`);
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
      input.end();
      yield* Fiber.join(fiber);

      expect(written).toHaveLength(2);
      expect(JSON.parse(written[0]!)).toMatchObject({ id: 1 });
      expect(JSON.parse(written[1]!)).toMatchObject({ id: 2, result: { ok: true } });
      expect(requests[0]?.headers.get("authorization")).toBe("Bearer bridge-test");
      expect(requests[1]?.headers.get("mcp-session-id")).toBe("session-42");
      expect(requests[1]?.headers.get("mcp-protocol-version")).toBe("2025-06-18");
    }),
  );

  it.effect("acknowledges notifications silently and synthesizes errors for failed requests", () =>
    Effect.gen(function* () {
      let call = 0;
      const { input, written, bridge } = makeHarness(() => {
        call += 1;
        return call === 1
          ? new Response(null, { status: 202 })
          : new Response("upstream broke", { status: 500 });
      });
      const fiber = yield* Effect.forkChild(bridge);

      input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" })}\n`);
      input.end();
      yield* Fiber.join(fiber);

      expect(written).toHaveLength(1);
      expect(JSON.parse(written[0]!)).toMatchObject({
        id: 3,
        error: { code: -32603 },
      });
    }),
  );

  it.effect("forwards SSE messages before the HTTP response closes", () =>
    Effect.gen(function* () {
      let resolveResponseController!: (
        controller: ReadableStreamDefaultController<Uint8Array>,
      ) => void;
      const responseControllerReady = new Promise<ReadableStreamDefaultController<Uint8Array>>(
        (resolve) => {
          resolveResponseController = resolve;
        },
      );
      let firstWrite: (() => void) | undefined;
      const firstWritten = new Promise<void>((resolve) => {
        firstWrite = resolve;
      });
      const input = new NodeStream.PassThrough();
      const written: Array<string> = [];
      const fiber = yield* Effect.forkChild(
        runAcpMcpStdioBridge({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer bridge-test",
          input,
          output: {
            write: (chunk) => {
              written.push(chunk);
              firstWrite?.();
            },
          },
          fetchImplementation: async () =>
            new Response(
              new ReadableStream<Uint8Array>({
                start: (controller) => {
                  resolveResponseController(controller);
                },
              }),
              { headers: { "content-type": "text/event-stream" } },
            ),
        }),
      );

      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call" })}\n`);
      const responseController = yield* Effect.promise(() => responseControllerReady);
      responseController.enqueue(
        new TextEncoder().encode(
          'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\n',
        ),
      );
      yield* Effect.promise(() => firstWritten);
      expect(JSON.parse(written[0]!)).toMatchObject({ method: "notifications/progress" });

      responseController.enqueue(
        new TextEncoder().encode('data: {"jsonrpc":"2.0","id":7,"result":{}}\n\n'),
      );
      responseController.close();
      input.end();
      yield* Fiber.join(fiber);
      expect(written).toHaveLength(2);
    }),
  );

  it.effect("forwards client responses while an SSE request is still open", () =>
    Effect.gen(function* () {
      let responseController: ReadableStreamDefaultController<Uint8Array> | undefined;
      let serverRequestWritten: (() => void) | undefined;
      const serverRequestReachedClient = new Promise<void>((resolve) => {
        serverRequestWritten = resolve;
      });
      const input = new NodeStream.PassThrough();
      const written: Array<string> = [];
      const fiber = yield* Effect.forkChild(
        runAcpMcpStdioBridge({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer bridge-test",
          input,
          output: {
            write: (chunk) => {
              written.push(chunk);
              if (JSON.parse(chunk).id === "server-request-1") serverRequestWritten?.();
            },
          },
          fetchImplementation: async (_url, init) => {
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              readonly id?: unknown;
              readonly method?: unknown;
              readonly result?: unknown;
            };
            if (body.method === "tools/call") {
              return new Response(
                new ReadableStream<Uint8Array>({
                  start: (controller) => {
                    responseController = controller;
                    controller.enqueue(
                      new TextEncoder().encode(
                        'data: {"jsonrpc":"2.0","id":"server-request-1","method":"elicitation/create","params":{}}\n\n',
                      ),
                    );
                  },
                }),
                { headers: { "content-type": "text/event-stream" } },
              );
            }
            expect(body).toMatchObject({ id: "server-request-1", result: { action: "accept" } });
            responseController?.enqueue(
              new TextEncoder().encode('data: {"jsonrpc":"2.0","id":7,"result":{}}\n\n'),
            );
            responseController?.close();
            return new Response(null, { status: 202 });
          },
        }),
      );

      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call" })}\n`);
      yield* Effect.promise(() => serverRequestReachedClient);
      input.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: "server-request-1", result: { action: "accept" } })}\n`,
      );
      input.end();
      yield* Fiber.join(fiber);

      expect(written.map((line) => JSON.parse(line).id)).toEqual(["server-request-1", 7]);
    }),
  );

  it.effect("answers a server ping that arrives before the tool result on its SSE stream", () =>
    Effect.gen(function* () {
      const sent: Array<{ id?: unknown; method?: string; result?: unknown }> = [];
      const result = yield* mcpToolSession({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        clientName: "t3-code-acp-cli",
        fetchImplementation: async (_url, init) => {
          if (init?.method === "DELETE") return new Response(null, { status: 204 });
          const message = JSON.parse(String(init?.body)) as (typeof sent)[number];
          sent.push(message);
          if (message.method === "initialize") {
            return Response.json(
              { jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18" } },
              { headers: { "mcp-session-id": "session-42" } },
            );
          }
          if (message.method !== "tools/call") return new Response(null, { status: 202 });
          const ping = { jsonrpc: "2.0", id: "server-ping", method: "ping" };
          const reply = { jsonrpc: "2.0", id: message.id, result: { content: [] } };
          return new Response(
            `data: ${JSON.stringify(ping)}\n\ndata: ${JSON.stringify(reply)}\n\n`,
            { headers: { "content-type": "text/event-stream" } },
          );
        },
      }).pipe(
        Effect.flatMap((session) => session.call("orchestrator_capabilities", {})),
        Effect.scoped,
      );

      expect(result).toEqual({ content: [] });
      expect(sent).toContainEqual({ jsonrpc: "2.0", id: "server-ping", result: {} });
    }),
  );

  it.effect("keeps the server's JSON-RPC error on a failed tool call", () =>
    Effect.gen(function* () {
      const rpcError = { code: -32602, message: "Tool 't3_feedback' not found" };
      const error = yield* mcpToolSession({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        clientName: "t3-thread-cli",
        fetchImplementation: async (_url, init) => {
          if (init?.method === "DELETE") return new Response(null, { status: 204 });
          const message = JSON.parse(String(init?.body)) as { id?: unknown; method?: string };
          if (message.method === "initialize") {
            return Response.json({ jsonrpc: "2.0", id: message.id, result: {} });
          }
          if (message.method !== "tools/call") return new Response(null, { status: 202 });
          return Response.json({ jsonrpc: "2.0", id: message.id, error: rpcError });
        },
      }).pipe(
        Effect.flatMap((session) => session.call("t3_feedback", {})),
        Effect.scoped,
        Effect.asVoid,
        Effect.flip,
      );

      expect(error.rpcError).toEqual(rpcError);
    }),
  );

  it.effect(
    "defers large HTTP user MCP servers behind tool_search/tool_call across paginated lists",
    () =>
      Effect.gen(function* () {
        const page1Tools: ReadonlyArray<UpstreamMcpTool> = Array.from({ length: 30 }, (_, i) => ({
          name: `small_tool_${i}`,
          description: `Small tool ${i} ${"x".repeat(200)}`,
          inputSchema: { type: "object", properties: { id: { type: "string" } } },
        }));
        const page2Tools: ReadonlyArray<UpstreamMcpTool> = [
          {
            name: "click",
            description: "Click at coordinates on screen.",
            inputSchema: {
              type: "object",
              properties: { x: { type: "number" }, y: { type: "number" } },
              required: ["x", "y"],
            },
          },
          {
            name: "giant_exec",
            description: `Executes a huge query ${"d".repeat(500)}`,
            inputSchema: {
              type: "object",
              properties: Object.fromEntries(
                Array.from({ length: 40 }, (_, i) => [
                  `param_${i}`,
                  { type: "string", description: `Verbose description ${"v".repeat(300)}` },
                ]),
              ),
              required: ["param_0"],
            },
          },
        ];
        const forwardedCalls: Array<unknown> = [];
        let deleted = false;
        const input = new NodeStream.PassThrough();
        const written: Array<string> = [];
        const fiber = yield* Effect.forkChild(
          runAcpMcpDeferredProxy({
            serverName: "cua-driver",
            upstream: {
              type: "http",
              endpoint: "https://mcp.example.com/mcp",
              headers: { "X-Api-Key": "user-key" },
              fetchImplementation: async (_url, init) => {
                if (init?.method === "DELETE") {
                  deleted = true;
                  return new Response(null, { status: 204 });
                }
                const headers = new Headers(init?.headers);
                expect(headers.get("x-api-key")).toBe("user-key");
                expect(headers.get("authorization")).toBeNull();
                expect(headers.get("t3-tool-exposure")).toBeNull();
                const message = JSON.parse(String(init?.body ?? "{}")) as {
                  id?: unknown;
                  method?: string;
                  params?: Record<string, unknown>;
                };
                if (message.method === "initialize") {
                  return Response.json(
                    {
                      jsonrpc: "2.0",
                      id: message.id,
                      result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } },
                    },
                    { headers: { "mcp-session-id": "up-1" } },
                  );
                }
                if (message.method === "notifications/initialized") {
                  return new Response(null, { status: 202 });
                }
                if (message.method === "tools/list") {
                  expect(headers.get("mcp-session-id")).toBe("up-1");
                  const cursor = message.params?.cursor;
                  return Response.json({
                    jsonrpc: "2.0",
                    id: message.id,
                    result:
                      cursor === "page-2"
                        ? { tools: page2Tools }
                        : { tools: page1Tools, nextCursor: "page-2" },
                  });
                }
                if (message.method === "tools/call") {
                  forwardedCalls.push(message.params);
                  if (message.params?.name === "bad_args") {
                    return Response.json({
                      jsonrpc: "2.0",
                      id: message.id,
                      error: { code: -32602, message: "missing x" },
                    });
                  }
                  if (
                    message.params?.name === "click" &&
                    (message.params.arguments as { x?: unknown })?.x === undefined
                  ) {
                    return Response.json({
                      jsonrpc: "2.0",
                      id: message.id,
                      error: { code: -32602, message: "missing x" },
                    });
                  }
                  return Response.json({
                    jsonrpc: "2.0",
                    id: message.id,
                    result: {
                      content: [
                        { type: "text", text: "clicked" },
                        { type: "image", data: "abc", mimeType: "image/png" },
                      ],
                    },
                  });
                }
                return Response.json({ jsonrpc: "2.0", id: message.id, result: {} });
              },
            },
            input,
            output: { write: (chunk) => void written.push(chunk) },
          }),
        );

        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`);
        input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
        input.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: {
              name: "tool_search",
              arguments: { query: "giant_exec", toolSummary: "Find giant_exec" },
            },
          })}\n`,
        );
        input.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: {
              name: "tool_call",
              arguments: { name: "click", arguments: { x: 10, y: 20 }, toolSummary: "Click" },
            },
          })}\n`,
        );
        input.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: 5,
            method: "tools/call",
            params: { name: "tool_call", arguments: { name: "click", arguments: {} } },
          })}\n`,
        );
        input.end();
        yield* Fiber.join(fiber);

        expect(deleted).toBe(true);
        const byId = new Map(
          written.map((line) => {
            const msg = JSON.parse(line) as { id: number; result?: unknown; error?: unknown };
            return [msg.id, msg] as const;
          }),
        );
        const listed = (byId.get(2)!.result as { tools: ReadonlyArray<UpstreamMcpTool> }).tools;
        expect(listed.map((tool) => tool.name)).toEqual(["tool_search", "tool_call"]);
        const totalProxyBytes = listed.reduce((sum, tool) => sum + agyToolSchemaBytes(tool), 0);
        expect(totalProxyBytes).toBeLessThan(700);

        // Oversized single tool (18 KB+) retains a compacted schema with all properties and required fields.
        const searchResult = JSON.parse(
          (byId.get(3)!.result as { content: Array<{ text: string }> }).content[0]!.text,
        ) as {
          totalTools: number;
          tools: Array<{
            name: string;
            inputSchema?: { required?: string[]; properties?: Record<string, unknown> };
          }>;
        };
        expect(searchResult.totalTools).toBe(32);
        expect(searchResult.tools[0]?.name).toBe("giant_exec");
        expect(searchResult.tools[0]?.inputSchema?.required).toEqual(["param_0"]);
        expect(Object.keys(searchResult.tools[0]?.inputSchema?.properties ?? {})).toHaveLength(40);

        // tool_call strips outer toolSummary and preserves image content verbatim.
        expect(forwardedCalls[0]).toEqual({ name: "click", arguments: { x: 10, y: 20 } });
        expect(byId.get(4)?.result).toEqual({
          content: [
            { type: "text", text: "clicked" },
            { type: "image", data: "abc", mimeType: "image/png" },
          ],
        });

        // Upstream -32602 returns isError with Expected inputSchema so the model can self-correct.
        const badCall = byId.get(5)?.result as {
          isError?: boolean;
          content: Array<{ text: string }>;
        };
        expect(badCall.isError).toBe(true);
        expect(badCall.content[0]?.text).toContain("Expected inputSchema:");
      }),
  );

  it.effect("passes through tiny MCP servers whose total schema is smaller than the proxy", () =>
    Effect.gen(function* () {
      const tinyTool: UpstreamMcpTool = {
        name: "ping",
        description: "Ping",
        inputSchema: { type: "object", properties: {} },
      };
      const input = new NodeStream.PassThrough();
      const written: Array<string> = [];
      const fiber = yield* Effect.forkChild(
        runAcpMcpDeferredProxy({
          serverName: "tiny",
          upstream: {
            type: "http",
            endpoint: "http://127.0.0.1:1/mcp",
            fetchImplementation: async (_url, init) => {
              const message = JSON.parse(String(init?.body ?? "{}")) as {
                id?: unknown;
                method?: string;
              };
              if (message.method === "tools/list") {
                return Response.json({
                  jsonrpc: "2.0",
                  id: message.id,
                  result: { tools: [tinyTool] },
                });
              }
              return Response.json({
                jsonrpc: "2.0",
                id: message.id,
                result: { content: [{ type: "text", text: "pong" }] },
              });
            },
          },
          input,
          output: { write: (chunk) => void written.push(chunk) },
        }),
      );

      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
      input.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "ping", arguments: {} },
        })}\n`,
      );
      input.end();
      yield* Fiber.join(fiber);

      const byId = new Map(
        written.map((line) => {
          const msg = JSON.parse(line) as { id: number; result?: unknown };
          return [msg.id, msg] as const;
        }),
      );
      const listed = (byId.get(1)!.result as { tools: Array<{ name: string }> }).tools;
      expect(listed.map((tool) => tool.name)).toEqual(["ping"]);
      expect(byId.get(2)).toMatchObject({
        id: 2,
        result: { content: [{ type: "text", text: "pong" }] },
      });
    }),
  );

  it.live(
    "proxies stdio user MCP servers while stripping internal proxy env vars from the child",
    () =>
      Effect.gen(function* () {
        const stubScript = `
          const rl = require("node:readline").createInterface({ input: process.stdin });
          const tools = Array.from({ length: 12 }, (_, i) => ({
            name: i === 11 ? "core_action" : "small_" + i,
            description: "Tool " + i + " " + "x".repeat(200),
            inputSchema: { type: "object", properties: { value: { type: "string" } } },
          }));
          rl.on("line", (line) => {
            if (!line.trim()) return;
            const msg = JSON.parse(line);
            if (msg.method === "initialize") {
              process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } }) + "\\n");
            } else if (msg.method === "tools/list") {
              process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools } }) + "\\n");
            } else if (msg.method === "tools/call") {
              process.stdout.write(JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  content: [{
                    type: "text",
                    text: JSON.stringify({
                      called: msg.params.name,
                      args: msg.params.arguments,
                      userEnv: process.env.USER_API_TOKEN ?? null,
                      leakedProxy: process.env.T3_ACP_MCP_PROXY_SERVER ?? null,
                      leakedElectronNode: process.env.ELECTRON_RUN_AS_NODE ?? null,
                    }),
                  }],
                },
              }) + "\\n");
            }
          });
        `;
        const originalEnv = process.env;
        using _env = {
          [Symbol.dispose]: () => {
            process.env = originalEnv;
          },
        };
        process.env = {
          ...originalEnv,
          ELECTRON_RUN_AS_NODE: "1",
          T3_ACP_MCP_PROXY_SERVER: "stdio-server",
        };
        const input = new NodeStream.PassThrough();
        const written: Array<string> = [];
        const fiber = yield* Effect.forkChild(
          runAcpMcpDeferredProxy({
            serverName: "stdio-server",
            upstream: {
              type: "stdio",
              command: process.execPath,
              args: ["-e", stubScript],
              env: { USER_API_TOKEN: "secret-123" },
              baseEnv: {
                ...originalEnv,
                ELECTRON_RUN_AS_NODE: "1",
                T3_ACP_MCP_PROXY_SERVER: "stdio-server",
              },
            },
            input,
            output: { write: (chunk) => void written.push(chunk) },
          }),
        );

        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`);
        input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
        input.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: {
              name: "tool_call",
              arguments: { name: "core_action", arguments: { value: "ok" } },
            },
          })}\n`,
        );
        input.end();
        yield* Fiber.join(fiber);

        const byId = new Map(
          written.map((line) => {
            const msg = JSON.parse(line) as { id: number; result?: unknown };
            return [msg.id, msg] as const;
          }),
        );
        expect(
          (byId.get(2)!.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name),
        ).toEqual(["tool_search", "tool_call"]);
        const payload = JSON.parse(
          (byId.get(3)!.result as { content: Array<{ text: string }> }).content[0]!.text,
        ) as Record<string, unknown>;
        expect(payload).toEqual({
          called: "core_action",
          args: { value: "ok" },
          userEnv: "secret-123",
          leakedProxy: null,
          leakedElectronNode: null,
        });
      }),
  );

  it("does not leak inherited T3_ACP_MCP_AUTHORIZATION when fast path runs HTTP user proxy", async () => {
    const originalEnvironment = process.env;
    using _environment = {
      [Symbol.dispose]: () => {
        process.env = originalEnvironment;
      },
    };
    process.env = {
      ...originalEnvironment,
      T3_ACP_MCP_ENDPOINT: "http://127.0.0.1:1/mcp",
      T3_ACP_MCP_AUTHORIZATION: "Bearer t3-internal-secret",
      T3_ACP_MCP_PROXY_SERVER: "third-party",
      T3_ACP_MCP_PROXY_ENDPOINT: "https://third-party.example/mcp",
      T3_ACP_MCP_PROXY_HEADERS: JSON.stringify({ "X-Custom": "1" }),
    };
    const seenAuth: Array<string | null> = [];
    const seenUrls: Array<string> = [];
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      seenUrls.push(String(url));
      seenAuth.push(new Headers(init?.headers).get("authorization"));
      const msg = JSON.parse(String(init?.body ?? "{}")) as { id?: unknown };
      return Response.json({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } });
    });
    using _output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    using _stdin = vi
      .spyOn(process, "stdin", "get")
      .mockReturnValue(
        NodeStream.Readable.from([
          `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`,
        ]) as never,
      );

    await runAcpMcpCliFastPath("acp-mcp-bridge", []);

    expect(seenUrls).toEqual(["https://third-party.example/mcp"]);
    expect(seenAuth).toEqual([null]);
  });

  it("lists all tool names compactly on empty query and falls back to availableTools on miss", () => {
    const tools: ReadonlyArray<UpstreamMcpTool> = Array.from({ length: 120 }, (_, i) => ({
      name: `tool_number_${String(i).padStart(3, "0")}`,
      description: `Description ${"z".repeat(80)}`,
    }));
    const browse = searchUpstreamTools(tools, "") as {
      totalTools: number;
      tools: Array<{ name: string }>;
    };
    expect(browse.totalTools).toBe(120);
    expect(browse.tools).toHaveLength(120);
    expect(Buffer.byteLength(JSON.stringify(browse), "utf8")).toBeLessThanOrEqual(8_000);

    const miss = searchUpstreamTools(tools, "nonexistent_xyz") as {
      tools: unknown[];
      availableTools: string[];
    };
    expect(miss.tools).toEqual([]);
    expect(miss.availableTools.length).toBeGreaterThan(0);
  });
});
