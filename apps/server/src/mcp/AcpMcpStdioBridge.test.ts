// oxlint-disable effecttsgo/node-builtin-import -- in-memory PassThrough streams stand in for stdio, and node:http serves a local test MCP endpoint
import * as NodeHttp from "node:http";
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

  it.live("clears cached session headers on re-initialize for evicted and live sessions", () =>
    Effect.gen(function* () {
      const live = new Set<string>();
      const seen: Array<[string, string | undefined, string | undefined]> = [];
      let next = 0;
      const endpoint = yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<{ server: NodeHttp.Server; url: string }>((resolve) => {
              const server = NodeHttp.createServer((req, res) => {
                const chunks: Array<Buffer> = [];
                req.on("data", (chunk: Buffer) => chunks.push(chunk));
                req.on("end", () => {
                  const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
                    id?: unknown;
                    method: string;
                  };
                  const sid = req.headers["mcp-session-id"] as string | undefined;
                  const pv = req.headers["mcp-protocol-version"] as string | undefined;
                  seen.push([body.method, sid, pv]);
                  const reply = (status: number, extra: object, hdrs?: Record<string, string>) => {
                    res.writeHead(status, { "content-type": "application/json", ...hdrs });
                    res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? null, ...extra }));
                  };
                  // Matches Effect's mcpRuntime: missing session returns 404 before initialize checks.
                  if (sid !== undefined && !live.has(sid))
                    return reply(404, { error: { code: -32600, message: "Unknown session" } });
                  if (body.method === "initialize") {
                    if (sid !== undefined)
                      return reply(400, { error: { code: -32600, message: "Live session" } });
                    const created = `session-${++next}`;
                    live.add(created);
                    return reply(
                      200,
                      { result: { protocolVersion: next === 2 ? "2025-03-26" : "2025-06-18" } },
                      { "mcp-session-id": created },
                    );
                  }
                  reply(200, { result: { ok: true } });
                });
              });
              server.listen(0, "127.0.0.1", () => {
                const { port } = server.address() as { port: number };
                resolve({ server, url: `http://127.0.0.1:${port}/mcp` });
              });
            }),
        ),
        ({ server }) => Effect.promise(() => new Promise<void>((r) => server.close(() => r()))),
      );
      const input = new NodeStream.PassThrough();
      let onLine: ((line: string) => void) | undefined;
      const send = (id: number, method: string) =>
        Effect.promise(
          () =>
            new Promise<Record<string, unknown>>((resolve) => {
              onLine = (line) => {
                onLine = undefined;
                resolve(JSON.parse(line) as Record<string, unknown>);
              };
              input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method })}\n`);
            }),
        );
      const fiber = yield* Effect.forkChild(
        runAcpMcpStdioBridge({
          endpoint: endpoint.url,
          authorization: "Bearer bridge-test",
          input,
          output: { write: (chunk) => onLine?.(chunk) },
        }),
      );
      expect(yield* send(1, "initialize")).toMatchObject({
        result: { protocolVersion: "2025-06-18" },
      });
      live.delete("session-1");
      expect(yield* send(2, "tools/list")).toMatchObject({
        error: { code: -32603, message: expect.stringContaining("404") },
      });
      expect(yield* send(3, "initialize")).toMatchObject({
        result: { protocolVersion: "2025-03-26" },
      });
      expect(yield* send(4, "tools/list")).toMatchObject({ result: { ok: true } });
      // session-2 remains live, so a stale header on initialize would return HTTP 400.
      expect(yield* send(5, "initialize")).toMatchObject({
        result: { protocolVersion: "2025-06-18" },
      });
      input.end();
      yield* Fiber.join(fiber);
      expect(seen).toEqual([
        ["initialize", undefined, undefined],
        ["tools/list", "session-1", "2025-06-18"],
        ["initialize", undefined, undefined],
        ["tools/list", "session-2", "2025-03-26"],
        ["initialize", undefined, undefined],
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("ignores stale responses from before re-initialize", () =>
    Effect.gen(function* () {
      const stale = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const done = new Map([1, 2, 3].map((id) => [id, Promise.withResolvers<void>()]));
      const input = new NodeStream.PassThrough();
      const seen = new Map<number, Headers>();
      const fiber = yield* Effect.forkChild(
        runAcpMcpStdioBridge({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer bridge-test",
          input,
          output: { write: (c) => done.get(JSON.parse(c).id)?.resolve() },
          fetchImplementation: async (_url, init) => {
            const { id } = JSON.parse(String(init?.body)) as { id: number };
            seen.set(id, new Request("http://127.0.0.1:1/mcp", init).headers);
            if (id === 2) {
              stale.resolve();
              await release.promise;
            }
            const [sid, pv] = id === 3 ? ["session-2", "2025-03-26"] : ["session-1", "2025-06-18"];
            const result = id === 4 ? { ok: true } : { protocolVersion: pv };
            return Response.json(
              { jsonrpc: "2.0", id, result },
              { headers: { "mcp-session-id": sid } },
            );
          },
        }),
      );
      const send = (id: number, method: string) =>
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method })}\n`);
      send(1, "initialize");
      yield* Effect.promise(() => done.get(1)!.promise);
      send(2, "tools/list");
      yield* Effect.promise(() => stale.promise);
      send(3, "initialize");
      yield* Effect.promise(() => done.get(3)!.promise);
      release.resolve();
      yield* Effect.promise(() => done.get(2)!.promise);
      send(4, "tools/list");
      input.end();
      yield* Fiber.join(fiber);
      expect(seen.get(4)?.get("mcp-session-id")).toBe("session-2");
      expect(seen.get(4)?.get("mcp-protocol-version")).toBe("2025-03-26");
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
});
