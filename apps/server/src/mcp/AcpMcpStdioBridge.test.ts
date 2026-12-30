// oxlint-disable effecttsgo/node-builtin-import -- in-memory PassThrough streams stand in for the bridge's stdio
import * as NodeStream from "node:stream";

import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { vi } from "vite-plus/test";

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

  it("reports a failed tool call as one stderr line and a nonzero exit, not a thrown stack", async () => {
    const originalEnvironment = process.env;
    const originalExitCode = process.exitCode;
    using _environment = {
      [Symbol.dispose]: () => {
        process.env = originalEnvironment;
        process.exitCode = originalExitCode;
      },
    };
    process.env = {
      ...originalEnvironment,
      T3_ACP_MCP_ENDPOINT: "http://127.0.0.1:1/mcp",
      T3_ACP_MCP_AUTHORIZATION: "Bearer bridge-test",
    };
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      const message = JSON.parse(String(init?.body)) as { id?: string; method: string };
      if (message.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      return Response.json(
        message.method === "initialize"
          ? { jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18" } }
          : {
              jsonrpc: "2.0",
              id: message.id,
              error: { code: -32602, message: "Tool 'memory_retain' not found" },
            },
      );
    });
    using _output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    using errors = vi.spyOn(process.stderr, "write").mockReturnValue(true);

    await expect(
      runAcpMcpCliFastPath("acp-mcp-call", ["memory_retain", "{}"]),
    ).resolves.toBeUndefined();

    expect(process.exitCode).toBe(1);
    expect(errors).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("Tool 'memory_retain' not found"),
    );
    expect(errors.mock.calls[0]?.[0]).toContain("tools of other MCP servers are not served here");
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

  it.effect("drops the prior session id and protocol version when the client re-initializes", () =>
    Effect.gen(function* () {
      const replies = new Map([1, 2, 3, 4].map((id) => [id, Promise.withResolvers<void>()]));
      const input = new NodeStream.PassThrough();
      const headers = new Map<number, Headers>();
      const fiber = yield* Effect.forkChild(
        runAcpMcpStdioBridge({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer bridge-test",
          input,
          output: { write: (chunk) => replies.get(JSON.parse(chunk).id)?.resolve() },
          fetchImplementation: async (_url, init) => {
            const { id } = JSON.parse(String(init?.body)) as { id: number };
            headers.set(id, new Request("http://127.0.0.1:1/mcp", init).headers);
            const [session, version] =
              id < 3 ? ["session-1", "2025-06-18"] : ["session-2", "2025-03-26"];
            return Response.json(
              { jsonrpc: "2.0", id, result: { protocolVersion: version } },
              { headers: { "mcp-session-id": session } },
            );
          },
        }),
      );
      for (const [id, method] of [
        [1, "initialize"],
        [2, "tools/list"],
        [3, "initialize"],
        [4, "tools/list"],
      ] as const) {
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method })}\n`);
        yield* Effect.promise(() => replies.get(id)!.promise);
      }
      input.end();
      yield* Fiber.join(fiber);

      // MCP rejects an initialize that carries a session id.
      expect(headers.get(3)?.has("mcp-session-id")).toBe(false);
      expect(headers.get(3)?.has("mcp-protocol-version")).toBe(false);
      expect(headers.get(4)?.get("mcp-session-id")).toBe("session-2");
      expect(headers.get(4)?.get("mcp-protocol-version")).toBe("2025-03-26");
    }),
  );

  it.effect(
    "sends a 2026-07-28 client's protocol version and method headers from its first request",
    () =>
      Effect.gen(function* () {
        const { input, requests, bridge } = makeHarness((request) => {
          const body = JSON.parse(String(requests.at(-1)?.body ?? "{}")) as { id?: number };
          void request;
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? null, result: {} }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        });
        const fiber = yield* Effect.forkChild(bridge);
        const _meta = {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "agent", version: "1.0.0" },
        };

        input.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta } })}\n`,
        );
        input.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta } })}\n`,
        );
        input.end();
        yield* Fiber.join(fiber);

        expect(
          requests.map(({ headers }) => [
            headers.get("mcp-protocol-version"),
            headers.get("mcp-method"),
          ]),
        ).toEqual([
          ["2026-07-28", "server/discover"],
          ["2026-07-28", "tools/list"],
        ]);
      }),
  );

  it.effect("keeps a failed 2026-07-28 discovery's version off a legacy initialize", () =>
    Effect.gen(function* () {
      const { input, requests, bridge } = makeHarness(() => new Response(null, { status: 400 }));
      const fiber = yield* Effect.forkChild(bridge);
      const _meta = {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {},
        "io.modelcontextprotocol/clientInfo": { name: "agent", version: "1.0.0" },
      };

      input.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta } })}\n`,
      );
      input.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "agent", version: "1.0.0" } } })}\n`,
      );
      input.end();
      yield* Fiber.join(fiber);

      expect(requests.map(({ headers }) => headers.get("mcp-protocol-version"))).toEqual([
        "2026-07-28",
        null,
      ]);
    }),
  );

  it.effect("cancels a 2026-07-28 request by closing its HTTP request", () =>
    Effect.gen(function* () {
      const aborted: Array<string> = [];
      const sent = Promise.withResolvers<void>();
      const { input, written, requests, bridge } = makeHarness(
        (request) =>
          new Promise<Response>((_resolve, reject) => {
            sent.resolve();
            request.signal.addEventListener("abort", () => {
              aborted.push(request.headers.get("mcp-method") ?? "");
              reject(request.signal.reason);
            });
          }),
      );
      const fiber = yield* Effect.forkChild(bridge);
      const _meta = {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {},
        "io.modelcontextprotocol/clientInfo": { name: "agent", version: "1.0.0" },
      };

      input.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "slow", arguments: {}, _meta } })}\n`,
      );
      yield* Effect.promise(() => sent.promise);
      input.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7 } })}\n`,
      );
      input.end();
      yield* Fiber.join(fiber);

      expect(requests.map(({ headers }) => headers.get("mcp-name"))).toEqual(["slow"]);
      expect(aborted).toEqual(["tools/call"]);
      expect(written).toEqual([]);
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

  it("preserves JSON-RPC errors on non-2xx responses in acp-mcp-call and ignores non-JSON-RPC bodies", async () => {
    const originalEnvironment = process.env;
    const originalExitCode = process.exitCode;
    using _environment = {
      [Symbol.dispose]: () => {
        process.env = originalEnvironment;
        process.exitCode = originalExitCode;
      },
    };
    process.env = {
      ...originalEnvironment,
      T3_ACP_MCP_ENDPOINT: "http://127.0.0.1:1/mcp",
      T3_ACP_MCP_AUTHORIZATION: "Bearer bridge-test",
    };
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      const message = JSON.parse(String(init?.body)) as { id?: string; method: string };
      if (message.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (message.method === "initialize") {
        return Response.json({
          jsonrpc: "2.0",
          id: message.id,
          result: { protocolVersion: "2025-06-18" },
        });
      }
      return Response.json(
        {
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32602, message: "Tool 'memory_retain' not found" },
        },
        { status: 400 },
      );
    });
    using _output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    using errors = vi.spyOn(process.stderr, "write").mockReturnValue(true);

    await runAcpMcpCliFastPath("acp-mcp-call", ["memory_retain", "{}"]);

    expect(process.exitCode).toBe(1);
    expect(errors).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("tools of other MCP servers are not served here"),
    );
  });

  it.effect(
    "falls back to HTTP status error in mcpToolSession on non-JSON-RPC JSON error bodies and keeps raw diagnostics in cause",
    () =>
      Effect.gen(function* () {
        const rpcFailure = yield* mcpToolSession({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer bridge-test",
          clientName: "t3-thread-cli",
          fetchImplementation: async () =>
            Response.json(
              {
                jsonrpc: "2.0",
                id: "t3-cli-0",
                error: {
                  code: -32602,
                  message: "Invalid params",
                  data: { secretDetail: "raw-diagnostic-payload" },
                },
              },
              { status: 400 },
            ),
        }).pipe(Effect.scoped, Effect.asVoid, Effect.flip);

        expect(rpcFailure.rpcError).toEqual({ code: -32602, message: "Invalid params" });
        expect(rpcFailure.message).toBe(
          "T3 Code MCP endpoint responded with HTTP 400: Invalid params",
        );
        expect(rpcFailure.message).not.toContain("raw-diagnostic-payload");
        expect(rpcFailure.cause).toEqual({
          jsonrpc: "2.0",
          id: "t3-cli-0",
          error: {
            code: -32602,
            message: "Invalid params",
            data: { secretDetail: "raw-diagnostic-payload" },
          },
        });

        const error = yield* mcpToolSession({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer bridge-test",
          clientName: "t3-thread-cli",
          fetchImplementation: async () =>
            Response.json(
              {
                error: "invalid_mcp_credential",
                message: "A valid T3 Code MCP credential is required.",
              },
              { status: 401 },
            ),
        }).pipe(Effect.scoped, Effect.asVoid, Effect.flip);

        expect(error.rpcError).toBeUndefined();
        expect(error.message).toContain("HTTP 401");
      }),
  );

  it.effect(
    "preserves valid JSON-RPC errors on non-2xx responses in runAcpMcpStdioBridge and falls back otherwise",
    () =>
      Effect.gen(function* () {
        const { input, written, bridge } = makeHarness(async (request) => {
          const message = (await request.json()) as { id?: number; method?: string };
          if (message.method === "unknown/method") {
            return Response.json(
              {
                jsonrpc: "2.0",
                id: message.id,
                error: { code: -32601, message: "Method not found: unknown/method" },
              },
              { status: 404 },
            );
          }
          if (message.method === "expired/session") {
            return Response.json(
              {
                jsonrpc: "2.0",
                id: null,
                error: {
                  code: -32600,
                  message: "Unknown or expired MCP-Session-Id",
                  data: { expired: true },
                },
              },
              { status: 404 },
            );
          }
          return Response.json({ error: "invalid_mcp_credential" }, { status: 401 });
        });
        const fiber = yield* Effect.forkChild(bridge);

        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "unknown/method" })}\n`);
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 0, method: "expired/session" })}\n`);
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
        input.end();
        yield* Fiber.join(fiber);

        const replies = written.map((line) => JSON.parse(line) as { id: unknown; error: unknown });
        expect(replies).toEqual(
          expect.arrayContaining([
            {
              jsonrpc: "2.0",
              id: 1,
              error: { code: -32601, message: "Method not found: unknown/method" },
            },
            {
              jsonrpc: "2.0",
              id: 0,
              error: {
                code: -32600,
                message: "Unknown or expired MCP-Session-Id",
                data: { expired: true },
              },
            },
            {
              jsonrpc: "2.0",
              id: 2,
              error: {
                code: -32603,
                message: "T3 Code MCP endpoint responded with HTTP 401.",
              },
            },
          ]),
        );
      }),
  );

  it.effect(
    "handles JSON-RPC batch arrays as one response array, preserving session order and rejecting invalid entries",
    () =>
      Effect.gen(function* () {
        const { input, written, requests, bridge } = makeHarness(async (request) => {
          const message = (await request.json()) as { id?: number; method?: string };
          if (message.method === "initialize") {
            return Response.json(
              { jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18" } },
              { headers: { "mcp-session-id": "batch-session" } },
            );
          }
          if (message.id === undefined) {
            return new Response(null, { status: 202 });
          }
          if (message.method === "tools/fail") {
            return new Response("upstream broke", { status: 500 });
          }
          return Response.json({ jsonrpc: "2.0", id: message.id, result: { ok: true } });
        });
        const fiber = yield* Effect.forkChild(bridge);

        input.write(
          `${JSON.stringify([
            { jsonrpc: "2.0", id: 1, method: "initialize" },
            { jsonrpc: "2.0", method: "notifications/initialized" },
            { jsonrpc: "2.0", id: 2, method: "tools/list" },
            { jsonrpc: "2.0", id: 3, method: "tools/fail" },
            {},
            null,
            42,
            [{ jsonrpc: "2.0", id: 99, method: "nested" }],
          ])}\n`,
        );
        input.write(`${JSON.stringify([{ jsonrpc: "2.0", method: "notifications/progress" }])}\n`);
        input.write("[]\n");
        input.write("123\n");
        input.write("{}\n");
        input.end();
        yield* Fiber.join(fiber);

        const messages = written.map((line) => JSON.parse(line) as unknown);
        const batchResponse = messages.find(Array.isArray);
        expect(batchResponse).toEqual([
          { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18" } },
          { jsonrpc: "2.0", id: 2, result: { ok: true } },
          {
            jsonrpc: "2.0",
            id: 3,
            error: { code: -32603, message: "T3 Code MCP endpoint responded with HTTP 500." },
          },
          { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } },
          { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } },
          { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } },
          { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } },
        ]);
        const singleErrors = messages.filter((message) => !Array.isArray(message));
        expect(singleErrors).toEqual([
          { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } },
          { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } },
          { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } },
        ]);
        expect(requests.some((entry) => entry.body === "{}")).toBe(false);
        const toolsListRequest = requests.find((entry) => entry.body.includes('"tools/list"'));
        expect(toolsListRequest?.headers.get("mcp-session-id")).toBe("batch-session");
        expect(toolsListRequest?.headers.get("mcp-protocol-version")).toBe("2025-06-18");
      }),
  );

  it.effect(
    "does not block a batch response array on a long-lived subscriptions/listen SSE stream",
    () =>
      Effect.gen(function* () {
        const batchWritten = Promise.withResolvers<ReadonlyArray<unknown>>();
        const ackWritten = Promise.withResolvers<unknown>();
        const listChangedWritten = Promise.withResolvers<unknown>();
        const subscriptionCancelled = Promise.withResolvers<void>();
        const subscriptionControllerReady =
          Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
        const input = new NodeStream.PassThrough();
        const written: Array<unknown> = [];
        const fiber = yield* Effect.forkChild(
          runAcpMcpStdioBridge({
            endpoint: "http://127.0.0.1:1/mcp",
            authorization: "Bearer bridge-test",
            input,
            output: {
              write: (chunk) => {
                const parsed = JSON.parse(chunk) as unknown;
                written.push(parsed);
                if (Array.isArray(parsed)) {
                  batchWritten.resolve(parsed);
                } else if (
                  typeof parsed === "object" &&
                  parsed !== null &&
                  "method" in parsed &&
                  parsed.method === "notifications/subscriptions/acknowledged"
                ) {
                  ackWritten.resolve(parsed);
                } else if (
                  typeof parsed === "object" &&
                  parsed !== null &&
                  "method" in parsed &&
                  parsed.method === "notifications/tools/list_changed"
                ) {
                  listChangedWritten.resolve(parsed);
                }
              },
            },
            fetchImplementation: async (_url, init) => {
              const body = JSON.parse(String(init?.body ?? "{}")) as {
                readonly id?: unknown;
                readonly method?: unknown;
              };
              if (body.method === "subscriptions/listen") {
                return new Response(
                  new ReadableStream<Uint8Array>({
                    start: (controller) => {
                      subscriptionControllerReady.resolve(controller);
                      controller.enqueue(
                        new TextEncoder().encode(
                          'data: {"jsonrpc":"2.0","method":"notifications/subscriptions/acknowledged","params":{"notifications":{"toolsListChanged":true}}}\n\n',
                        ),
                      );
                    },
                    cancel: () => {
                      subscriptionCancelled.resolve();
                    },
                  }),
                  { headers: { "content-type": "text/event-stream" } },
                );
              }
              return Response.json({
                jsonrpc: "2.0",
                id: body.id,
                result: { tools: [{ name: "echo" }] },
              });
            },
          }),
        );

        const _meta = {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "agent", version: "1.0.0" },
        };
        input.write(
          `${JSON.stringify([
            {
              jsonrpc: "2.0",
              id: 9,
              method: "subscriptions/listen",
              params: { notifications: { toolsListChanged: true }, _meta },
            },
            { jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta } },
          ])}\n`,
        );

        const subscriptionController = yield* Effect.promise(
          () => subscriptionControllerReady.promise,
        );
        expect(yield* Effect.promise(() => batchWritten.promise)).toEqual([
          { jsonrpc: "2.0", id: 2, result: { tools: [{ name: "echo" }] } },
        ]);
        expect(yield* Effect.promise(() => ackWritten.promise)).toMatchObject({
          method: "notifications/subscriptions/acknowledged",
        });

        subscriptionController.enqueue(
          new TextEncoder().encode(
            'data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n',
          ),
        );
        expect(yield* Effect.promise(() => listChangedWritten.promise)).toEqual({
          jsonrpc: "2.0",
          method: "notifications/tools/list_changed",
        });

        input.write(
          `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 9 } })}\n`,
        );
        yield* Effect.promise(() => subscriptionCancelled.promise);
        input.end();
        yield* Fiber.join(fiber);

        expect(written).toHaveLength(3);
      }),
  );
});
