import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import { makeAcpMcpOverAcpBridge } from "./mcpOverAcpBridge.ts";

describe("AcpMcpOverAcpBridge", () => {
  it.effect("routes a request-scoped tool call without opening a legacy MCP session", () =>
    Effect.gen(function* () {
      const request = {
        serverId: "t3-code",
        requestId: "call-1",
        method: "tools/call",
        params: {
          name: "probe",
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
            progressToken: "progress-1",
          },
        },
      };
      const progress = { progressToken: "progress-1", progress: 1 };
      const result = { content: [{ type: "text", text: "ok" }] };
      const frames = [
        { jsonrpc: "2.0", method: "notifications/progress", params: progress },
        { jsonrpc: "2.0", id: "call-1", result },
      ];
      let closed = false;
      const bridge = yield* makeAcpMcpOverAcpBridge({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        toolExposure: "deferred-proxy",
        allocateConnectionId: Effect.die("Request-scoped MCP must not allocate a connection"),
        fetchImplementation: (_url, init) => {
          expect(init?.method).toBe("POST");
          const headers = new Headers(init?.headers);
          expect(headers.get("authorization")).toBe("Bearer bridge-test");
          expect(headers.get("t3-tool-exposure")).toBe("deferred-proxy");
          expect(headers.get("mcp-session-id")).toBeNull();
          expect(headers.get("mcp-protocol-version")).toBe("2026-07-28");
          expect(headers.get("mcp-method")).toBe("tools/call");
          expect(headers.get("mcp-name")).toBe("probe");
          expect(JSON.parse(String(init?.body))).toEqual({
            jsonrpc: "2.0",
            id: request.requestId,
            method: request.method,
            params: request.params,
          });
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""),
                ),
              );
            },
            cancel() {
              closed = true;
            },
          });
          return Promise.resolve(
            new Response(stream, { headers: { "content-type": "text/event-stream" } }),
          );
        },
      });
      const notifications: unknown[] = [];
      expect(
        yield* bridge.message(request, (notification) =>
          Effect.sync(() => {
            notifications.push(notification);
          }),
        ),
      ).toEqual({ result });
      expect(notifications).toEqual([
        {
          serverId: "t3-code",
          requestId: "call-1",
          method: "notifications/progress",
          params: progress,
        },
      ]);
      expect(closed).toBe(true);
      yield* bridge.dispose;
    }),
  );

  it.effect("advertises only the MCP version supported by the request-scoped binding", () =>
    Effect.gen(function* () {
      const result = {
        supportedVersions: ["2025-06-18", "2026-07-28"],
        capabilities: { tools: {} },
        _meta: { fixture: true },
      };
      const bridge = yield* makeAcpMcpOverAcpBridge({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        allocateConnectionId: Effect.die("Unexpected connection allocation"),
        fetchImplementation: () =>
          Promise.resolve(Response.json({ jsonrpc: "2.0", id: "discover-1", result })),
      });
      expect(
        yield* bridge.message({
          serverId: "t3-code",
          requestId: "discover-1",
          method: "server/discover",
        }),
      ).toEqual({ result: { ...result, supportedVersions: ["2026-07-28"] } });
    }),
  );

  it.effect("preserves MCP errors but keeps invalid response bodies out of ACP errors", () =>
    Effect.gen(function* () {
      const error = { code: -32602, message: "Unknown tool", data: { name: "missing" } };
      const request = { serverId: "t3-code", requestId: "call-1", method: "tools/call" };
      let response = Response.json(
        { jsonrpc: "2.0", id: request.requestId, error },
        { status: 400 },
      );
      const bridge = yield* makeAcpMcpOverAcpBridge({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        allocateConnectionId: Effect.die("Unexpected connection allocation"),
        fetchImplementation: () => Promise.resolve(response),
      });
      expect(yield* bridge.message(request)).toEqual({ error });
      response = new Response("<html>proxy details</html>", { status: 502 });
      const failure = yield* bridge.message(request).pipe(Effect.flip);
      expect(failure.cause).toBeInstanceOf(SyntaxError);
      expect(failure.message).toBe("MCP transport failed.");
    }),
  );

  it.effect.each(["stopCalls", "dispose"] as const)(
    "cancels a request-scoped call on %s",
    (action) =>
      Effect.gen(function* () {
        const started = Promise.withResolvers<AbortSignal>();
        let requests = 0;
        const bridge = yield* makeAcpMcpOverAcpBridge({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer bridge-test",
          allocateConnectionId: Effect.die("Unexpected connection allocation"),
          fetchImplementation: (_url, init) => {
            if (!init?.signal) throw new Error("Missing cancellation signal");
            if (++requests > 1) {
              return Promise.resolve(
                Response.json({ jsonrpc: "2.0", id: "list-1", result: { tools: [] } }),
              );
            }
            started.resolve(init.signal);
            return new Promise<Response>(() => {});
          },
        });
        const request = { serverId: "t3-code", requestId: "list-1", method: "tools/list" };
        const running = yield* bridge.message(request).pipe(Effect.flip, Effect.forkChild);
        const signal = yield* Effect.promise(() => started.promise);
        expect(yield* bridge.message(request).pipe(Effect.flip)).toMatchObject({ code: -32602 });
        yield* bridge[action];
        const failure = yield* Fiber.join(running);
        expect(failure.code).toBe(action === "stopCalls" ? -32800 : -32002);
        expect(signal.aborted).toBe(true);
        if (action === "stopCalls") {
          expect(yield* bridge.message(request)).toEqual({ result: { tools: [] } });
        } else {
          expect(yield* bridge.message(request).pipe(Effect.flip)).toMatchObject({ code: -32002 });
          expect(requests).toBe(1);
        }
      }),
  );

  it.effect("forwards authenticated MCP requests and closes the negotiated session", () =>
    Effect.gen(function* () {
      const initializeStarted = Promise.withResolvers<void>();
      const initializeResponse = Promise.withResolvers<void>();
      const listQueued = Promise.withResolvers<void>();
      const deleteStarted = Promise.withResolvers<void>();
      const deleteResponse = Promise.withResolvers<void>();
      const requests: Array<{
        readonly method: string;
        readonly headers: Headers;
        readonly body: unknown;
      }> = [];
      let deletes = 0;
      let initializes = 0;
      const bridge = yield* makeAcpMcpOverAcpBridge({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        toolExposure: "deferred-proxy",
        allocateConnectionId: Effect.succeed("connection-1"),
        fetchImplementation: async (_url, init) => {
          const method = init?.method ?? "GET";
          const headers = new Headers(init?.headers);
          const body = init?.body === undefined ? null : JSON.parse(String(init.body));
          requests.push({ method, headers, body });
          if (method === "DELETE") {
            if (++deletes > 1) return new Response(null, { status: 204 });
            deleteStarted.resolve();
            await deleteResponse.promise;
            return new Response(null, { status: 503 });
          }
          if (body === null || typeof body !== "object") return new Response(null, { status: 202 });
          const request = body as { readonly id?: unknown; readonly method?: unknown };
          if (request.method === "initialize") {
            initializes += 1;
            initializeStarted.resolve();
            await initializeResponse.promise;
          }
          if (request.method === "notifications/initialized") {
            return new Response(null, { status: 202 });
          }
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: request.id,
              result:
                request.method === "initialize"
                  ? {
                      protocolVersion: initializes === 1 ? "2025-06-18" : "2025-03-26",
                      capabilities: {},
                      serverInfo: {},
                    }
                  : { tools: [] },
            }),
            {
              headers: {
                "content-type": "application/json",
                "mcp-session-id": `session-${41 + initializes}`,
              },
            },
          );
        },
      });

      const connected = yield* bridge.connect({ serverId: "t3-code" });
      expect(connected).toEqual({ connectionId: "connection-1" });
      const initialize = yield* bridge
        .message({ connectionId: connected.connectionId, method: "initialize" })
        .pipe(Effect.forkChild);
      yield* Effect.promise(() => initializeStarted.promise);
      const list = yield* Effect.gen(function* () {
        listQueued.resolve();
        return yield* bridge.message({
          connectionId: connected.connectionId,
          method: "tools/list",
        });
      }).pipe(Effect.forkChild);
      yield* Effect.promise(() => listQueued.promise);
      initializeResponse.resolve();
      expect(yield* Fiber.join(initialize)).toMatchObject({ protocolVersion: "2025-06-18" });
      expect(yield* Fiber.join(list)).toEqual({ tools: [] });
      yield* bridge.notification({
        connectionId: connected.connectionId,
        method: "notifications/initialized",
      });
      // Re-initializing on the same connection starts a new MCP session.
      yield* bridge.message({ connectionId: connected.connectionId, method: "initialize" });
      // Calls during a close are refused; a rejected close restores the connection for a retry.
      const rejected = yield* bridge
        .disconnect({ connectionId: connected.connectionId })
        .pipe(Effect.flip, Effect.forkChild);
      yield* Effect.promise(() => deleteStarted.promise);
      const closing = yield* bridge
        .message({ connectionId: connected.connectionId, method: "tools/list" })
        .pipe(Effect.flip);
      expect(closing.message).toContain("Unknown MCP-over-ACP connection");
      deleteResponse.resolve();
      expect((yield* Fiber.join(rejected)).message).toContain("HTTP 503");
      yield* bridge.disconnect({ connectionId: connected.connectionId });
      expect(deletes).toBe(2);

      expect(requests[0]?.headers.get("authorization")).toBe("Bearer bridge-test");
      expect(requests[1]?.headers.get("mcp-session-id")).toBe("session-42");
      expect(requests[1]?.headers.get("mcp-protocol-version")).toBe("2025-06-18");
      expect(requests[1]?.headers.get("t3-tool-exposure")).toBe("deferred-proxy");
      const reinitialize = requests.filter(
        (request) => (request.body as { method?: unknown } | null)?.method === "initialize",
      )[1];
      expect(reinitialize?.headers.has("mcp-session-id")).toBe(false);
      expect(reinitialize?.headers.has("mcp-protocol-version")).toBe(false);
      expect(requests.at(-1)?.method).toBe("DELETE");
      expect(requests.at(-1)?.headers.get("mcp-session-id")).toBe("session-43");
      expect(requests.at(-1)?.headers.get("mcp-protocol-version")).toBe("2025-03-26");
    }),
  );

  it.effect("aborts an in-flight HTTP request when the ACP call is interrupted", () =>
    Effect.gen(function* () {
      const started = Promise.withResolvers<AbortSignal>();
      const bridge = yield* makeAcpMcpOverAcpBridge({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        allocateConnectionId: Effect.succeed("connection-1"),
        fetchImplementation: (_url, init) => {
          if (!init?.signal) throw new Error("Missing cancellation signal");
          started.resolve(init.signal);
          return new Promise<Response>(() => {});
        },
      });
      const connected = yield* bridge.connect({ serverId: "t3-code" });
      const request = yield* bridge
        .message({ connectionId: connected.connectionId, method: "tools/list" })
        .pipe(Effect.forkChild);
      const signal = yield* Effect.promise(() => started.promise);
      yield* Fiber.interrupt(request);
      expect(signal.aborted).toBe(true);
    }),
  );

  it.effect("answers a call while a long call on the same connection is pending", () =>
    Effect.gen(function* () {
      const waitStarted = Promise.withResolvers<void>();
      const waitResponse = Promise.withResolvers<Response>();
      const reply = (id: unknown, result: unknown) =>
        new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
          headers: { "content-type": "application/json", "mcp-session-id": "session-42" },
        });
      const bridge = yield* makeAcpMcpOverAcpBridge({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        allocateConnectionId: Effect.succeed("connection-1"),
        fetchImplementation: (_url, init) => {
          const request = JSON.parse(String(init?.body)) as {
            readonly id?: unknown;
            readonly method?: unknown;
          };
          if (request.method === "initialize") {
            return Promise.resolve(reply(request.id, { protocolVersion: "2025-06-18" }));
          }
          if (request.method === "tools/call") {
            waitStarted.resolve();
            return waitResponse.promise;
          }
          return Promise.resolve(reply(request.id, { tools: [] }));
        },
      });
      const { connectionId } = yield* bridge.connect({ serverId: "t3-code" });
      yield* bridge.message({ connectionId, method: "initialize" });

      const wait = yield* bridge
        .message({ connectionId, method: "tools/call", params: { name: "t3_thread_wait" } })
        .pipe(Effect.forkChild);
      yield* Effect.promise(() => waitStarted.promise);
      expect(yield* bridge.message({ connectionId, method: "tools/list" })).toEqual({ tools: [] });

      waitResponse.resolve(reply(2, { content: [] }));
      expect(yield* Fiber.join(wait)).toEqual({ content: [] });
    }),
  );
});
