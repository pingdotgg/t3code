// oxlint-disable effecttsgo/node-builtin-import -- the upstream MCP server is a plain node:http server the gateway reaches over a real socket
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as McpSignInNotices from "./McpSignInNotices.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpClientOAuth from "./McpClientOAuth.ts";
import * as McpGateway from "./McpGateway.ts";
import * as McpGatewayHttp from "./McpGatewayHttp.ts";
import type { McpThreadInvocationScope } from "./McpInvocationContext.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import { connectStdio, makeStdioRoute } from "./StdioMcp.ts";
import { spawnNative } from "../process/launchedChild.ts";
import { agentTools } from "./resolveAgentTools.ts";

// Live clock throughout: the sign-in's expiry and the handler's refresh check must agree.

interface UpstreamHit {
  readonly path: string;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: string;
}

/**
 * An OAuth-protected MCP server: JSON for most methods, SSE for tools/call. A call to the tool
 * `slow` sends one event and holds the stream until released or the caller goes away.
 */
const mockUpstream = Effect.acquireRelease(
  Effect.promise(
    () =>
      new Promise<{
        readonly base: string;
        readonly hits: Array<UpstreamHit>;
        /** Access tokens /mcp refuses as if the upstream revoked them. */
        readonly refused: Set<string>;
        /** Resolves when a held stream's caller disconnects. */
        readonly heldClosed: Promise<void>;
        /** Resolves when a stalled call reached the upstream. */
        readonly stallArrived: Promise<void>;
        /** Optional custom responder for POST /mcp bodies. */
        setMcpResponder: (
          fn: ((body: string, response: NodeHttp.ServerResponse) => boolean) | undefined,
        ) => void;
        readonly releaseHeld: () => void;
        readonly close: () => void;
      }>((resolve) => {
        const hits: Array<UpstreamHit> = [];
        const refused = new Set<string>();
        let held: NodeHttp.ServerResponse | undefined;
        let mcpResponder:
          | ((body: string, response: NodeHttp.ServerResponse) => boolean)
          | undefined;
        let markClosed: () => void = () => undefined;
        const heldClosed = new Promise<void>((done) => (markClosed = done));
        let markStalled: () => void = () => undefined;
        const stallArrived = new Promise<void>((done) => (markStalled = done));
        const server = NodeHttp.createServer((request, response) => {
          let body = "";
          request.on("data", (chunk) => (body += chunk));
          request.on("end", () => {
            const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
            const json = (status: number, value: unknown, headers = {}) => {
              response.writeHead(status, { "content-type": "application/json", ...headers });
              response.end(JSON.stringify(value));
            };
            const path = (request.url ?? "").split("?")[0] ?? "";
            if (path.startsWith("/.well-known/oauth-protected-resource")) {
              const resource = path.slice("/.well-known/oauth-protected-resource".length) || "/mcp";
              return json(200, { resource: `${base}${resource}`, authorization_servers: [base] });
            }
            if (path === "/.well-known/oauth-authorization-server") {
              return json(200, {
                issuer: base,
                authorization_endpoint: `${base}/authorize`,
                token_endpoint: `${base}/token`,
                registration_endpoint: `${base}/register`,
              });
            }
            if (path === "/register") return json(201, { client_id: "registered" });
            if (path === "/token") {
              const form = new URLSearchParams(body);
              return form.get("grant_type") === "refresh_token"
                ? json(200, { access_token: "second", expires_in: 3600 })
                : json(200, { access_token: "first", expires_in: 3600, refresh_token: "r" });
            }
            hits.push({ path, headers: request.headers, body });
            if (path === "/moved") {
              response.writeHead(302, { location: `${base}/elsewhere` });
              return response.end();
            }
            if (path !== "/mcp") return json(404, {});
            const token = (request.headers.authorization ?? "").replace(/^Bearer /, "");
            if (refused.has(token)) {
              return json(
                401,
                { error: "invalid_token" },
                {
                  "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`,
                },
              );
            }
            if (mcpResponder?.(body, response)) return;
            const message = JSON.parse(body) as {
              id?: number;
              method: string;
              params?: { name?: string; protocolVersion?: string };
            };
            if (message.id === undefined) {
              response.writeHead(202);
              return response.end();
            }
            const event = (value: unknown) => `event: message\ndata: ${JSON.stringify(value)}\n\n`;
            if (message.method === "tools/call" && message.params?.name === "stall") {
              // Answers nothing until the caller goes away.
              held = response;
              markStalled();
              response.on("close", () => markClosed());
              return;
            }
            if (message.method === "tools/call") {
              response.writeHead(200, { "content-type": "text/event-stream" });
              response.write(
                event({
                  jsonrpc: "2.0",
                  method: "notifications/progress",
                  params: { progress: 1 },
                }),
              );
              if (message.params?.name === "slow") {
                held = response;
                response.on("close", () => markClosed());
                return;
              }
              response.end(
                event({
                  jsonrpc: "2.0",
                  id: message.id,
                  result: { content: [{ type: "text", text: "done" }] },
                }),
              );
              return;
            }
            if (message.method === "tools/list") {
              return json(200, {
                jsonrpc: "2.0",
                id: message.id,
                result: {
                  tools: [
                    {
                      name: "echo",
                      description: "Echo the given text back.",
                      inputSchema: { type: "object", properties: { text: { type: "string" } } },
                    },
                  ],
                },
              });
            }
            return json(
              200,
              {
                jsonrpc: "2.0",
                id: message.id,
                result: {
                  protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
                  capabilities: { tools: {} },
                  serverInfo: { name: "mock-logs", version: "1.0.0" },
                },
              },
              { "mcp-session-id": "upstream-session", "set-cookie": "upstream=1" },
            );
          });
        });
        server.listen(0, "127.0.0.1", () =>
          resolve({
            base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
            hits,
            refused,
            heldClosed,
            stallArrived,
            setMcpResponder: (fn) => {
              mcpResponder = fn;
            },
            releaseHeld: () => held?.end(),
            close: () => {
              held?.destroy();
              server.close();
            },
          }),
        );
      }),
  ),
  (server) => Effect.sync(server.close),
);

const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");
const threadAntigravity = ThreadId.make("thread-antigravity");
const claude = ProviderInstanceId.make("claudeAgent");
const antigravity = ProviderInstanceId.make("antigravity");

const scopeOf = (
  threadId: ThreadId,
  providerSessionId: string,
  providerInstanceId = claude,
): McpThreadInvocationScope => ({
  environmentId: EnvironmentId.make("environment:gateway-test"),
  requestNamespace: providerSessionId,
  thread: { threadId, providerSessionId, providerInstanceId },
  client: undefined,
  capabilities: new Set(),
  issuedAt: 0,
});

/** Session bearers as the registry would resolve them. */
const sessions = new Map<string, McpThreadInvocationScope>([
  ["session-a", scopeOf(threadA, "credential-a")],
  ["session-b", scopeOf(threadB, "credential-b")],
  ["session-antigravity", scopeOf(threadAntigravity, "credential-antigravity", antigravity)],
  // Still resolves, but thread A has since been given credential-a.
  ["session-a-old", scopeOf(threadA, "credential-a-old")],
]);

const registry = Layer.succeed(
  McpSessionRegistry.McpSessionRegistry,
  McpSessionRegistry.McpSessionRegistry.of({
    issue: () => Effect.die("unused"),
    resolve: (token) => Effect.succeed(sessions.get(token)),
    touch: () => Effect.void,
    revokeProviderSession: () => Effect.void,
    revokeThread: () => Effect.void,
    revokeAll: Effect.void,
  }),
);

const makeShared = () => {
  const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const layerStores = Layer.mergeAll(
    layerDatabase,
    EventStore.layer.pipe(Layer.provide(layerDatabase)),
    ProjectionStore.layer.pipe(Layer.provide(layerDatabase), Layer.provide(NodeCrypto.layer)),
  );
  const layerEventSink = EventSink.layer.pipe(Layer.provideMerge(layerStores));
  return Layer.mergeAll(
    McpGateway.layer.pipe(
      Layer.provideMerge(McpClientOAuth.layer),
      Layer.provide(ServerSecretStore.layer),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-gateway-test-" })),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
    ),
    layerEventSink,
    IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
  );
};

const seedThreads = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const projectId = ProjectId.make("project:gateway-test");
  const modelSelection = { instanceId: claude, model: "claude-test" };
  const threadCreated = (threadId: ThreadId, providerInstanceId = claude) => ({
    id: EventId.make(`event:create:${threadId}`),
    type: "thread.created" as const,
    threadId,
    occurredAt: now,
    payload: {
      id: threadId,
      projectId,
      title: threadId,
      providerInstanceId,
      modelSelection: { ...modelSelection, instanceId: providerInstanceId },
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
      branch: null,
      worktreePath: null,
      createdBy: "user" as const,
      creationSource: "web" as const,
      activeProviderThreadId: null,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  });
  yield* sink.write({
    commandId: CommandId.make("command:seed:gateway-threads"),
    events: [
      threadCreated(threadA),
      threadCreated(threadB),
      threadCreated(threadAntigravity, antigravity),
      {
        id: EventId.make("event:run:thread-a"),
        type: "run.updated",
        threadId: threadA,
        runId: RunId.make("run-a"),
        providerInstanceId: claude,
        driver: ProviderDriverKind.make("claudeAgent"),
        occurredAt: now,
        payload: {
          id: RunId.make("run-a"),
          threadId: threadA,
          ordinal: 1,
          providerInstanceId: claude,
          modelSelection,
          providerThreadId: ProviderThreadId.make("provider-thread-a"),
          userMessageId: MessageId.make("message:thread-a"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: now,
          startedAt: now,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
    ],
  });
});

/** The relay as settings currently configure it: these servers. */
const handlerFor = (
  services: Context.Context<
    | McpGateway.McpGateway
    | McpClientOAuth.McpClientOAuth
    | ProjectionStore.ProjectionStoreV2
    | EventSink.EventSinkV2
    | IdAllocator.IdAllocatorV2
  >,
  options: { readonly servers: ReadonlyArray<ResolvedMcpServer> },
) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const layerServices = Layer.succeedContext(services);
      return HttpRouter.toWebHandler(
        McpGatewayHttp.layer.pipe(
          Layer.provide(layerServices),
          Layer.provide(registry),
          Layer.provide(McpSignInNotices.layer.pipe(Layer.provide(layerServices))),
          Layer.provide(
            ServerSettings.ServerSettingsService.layerTest({
              mcpServers: Object.fromEntries(
                options.servers.map((server) => [
                  server.name,
                  { enabled: true, transport: server.transport },
                ]),
              ),
            }),
          ),
        ),
        { disableLogger: true },
      );
    }),
    ({ dispose }) => Effect.promise(dispose),
  );

const rpc = (method: string, id = 1, params: object = {}) =>
  JSON.stringify({ jsonrpc: "2.0", id, method, params });

const signIn = Effect.fn("signIn")(function* (server: ResolvedMcpServer) {
  const oauth = yield* McpClientOAuth.McpClientOAuth;
  const approved = new URL((yield* oauth.start(server)).authorizationUrl);
  const callback = new URL(approved.searchParams.get("redirect_uri")!);
  callback.searchParams.set("code", "c");
  callback.searchParams.set("state", approved.searchParams.get("state")!);
  yield* oauth.complete(server, callback.toString());
});

const setup = Effect.gen(function* () {
  const upstream = yield* mockUpstream;
  const services = yield* Layer.build(makeShared());
  yield* seedThreads.pipe(Effect.provide(services));
  const logs: ResolvedMcpServer = {
    name: "logs",
    transport: {
      type: "http",
      url: `${upstream.base}/mcp`,
      headers: [{ name: "X-Team", value: "core", sensitive: false }],
      oauth: { clientId: "registered", clientSecret: { value: "client-secret", sensitive: true } },
    },
  };
  const unsigned: ResolvedMcpServer = {
    name: "docs",
    transport: { type: "http", url: `${upstream.base}/mcp`, headers: [] },
  };
  const local: ResolvedMcpServer = {
    name: "files",
    transport: { type: "stdio", command: "files-mcp", args: [], env: [] },
  };
  yield* signIn(logs).pipe(Effect.provide(services));
  const gateway = Context.get(services, McpGateway.McpGateway);
  const servers = [unsigned, local, logs];
  const route = (enabled = true) =>
    gateway.route({
      enabled,
      providerInstanceId: claude,
      threadId: threadA,
      credentialId: "credential-a",
      endpoint: "http://127.0.0.1:3773/mcp",
      authorizationHeader: "Bearer session-a",
      tools: agentTools(servers, []),
    });
  return { upstream, services, gateway, route, logs, servers };
});

const call = (
  handler: (request: Request) => Promise<Response>,
  path: string,
  init: {
    readonly bearer?: string;
    readonly body?: string | ReadableStream<Uint8Array>;
    readonly headers?: object;
    readonly signal?: AbortSignal;
  } = {},
) =>
  Effect.promise(() =>
    handler(
      new Request(`http://t3.local${path}`, {
        method: "POST",
        body: init.body ?? rpc("initialize"),
        // A streamed body has no Content-Length, which is what the size cap must not rely on.
        ...(init.body instanceof ReadableStream ? { duplex: "half" } : {}),
        ...(init.signal === undefined ? {} : { signal: init.signal }),
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(init.bearer === undefined ? {} : { authorization: `Bearer ${init.bearer}` }),
          ...init.headers,
        },
      } as RequestInit),
    ),
  );

/** Opens a held tools/call stream and returns its reader once the first event arrived. */
const openHeldStream = Effect.fn("openHeldStream")(function* (
  handler: (request: Request) => Promise<Response>,
  signal?: AbortSignal,
) {
  const response = yield* call(handler, "/mcp/up/logs", {
    bearer: "session-a",
    body: rpc("tools/call", 3, { name: "slow" }),
    headers: { "mcp-session-id": "upstream-session" },
    ...(signal === undefined ? {} : { signal }),
  });
  const reader = response.body!.getReader();
  const first = yield* Effect.promise(() => reader.read());
  return { reader, first: new TextDecoder().decode(first.value) };
});

it.live("points every agent at the gateway while it is on", () =>
  Effect.gen(function* () {
    const { route, upstream, gateway } = yield* setup;
    {
      const tools = yield* route();
      const routed = tools.servers.find((server) => server.name === "logs");
      assert.deepStrictEqual(routed?.transport, {
        type: "http",
        url: "http://127.0.0.1:3773/mcp/up/logs",
        headers: [{ name: "Authorization", value: "Bearer session-a", sensitive: true }],
      });
      // Provider config never sees the upstream's address, token, client secret or headers.
      const config = JSON.stringify(routed);
      for (const secret of ["first", "client-secret", upstream.base, "X-Team"]) {
        assert.notInclude(config, secret);
      }
      // Servers T3 holds no sign-in for keep their own; stdio servers stay direct.
      const docs = tools.servers.find((server) => server.name === "docs")?.transport;
      assert.strictEqual(docs?.type === "http" ? docs.url : undefined, `${upstream.base}/mcp`);
      assert.strictEqual(
        tools.servers.find((server) => server.name === "files")?.transport.type,
        "stdio",
      );
    }
    // A server T3 hasn't signed in to keeps its client, but never the secret from settings.
    const unrouted = yield* gateway.route({
      enabled: true,
      providerInstanceId: claude,
      threadId: threadB,
      credentialId: "credential-b",
      endpoint: "http://127.0.0.1:3773/mcp",
      authorizationHeader: "Bearer session-b",
      tools: agentTools(
        [
          {
            name: "mail",
            transport: {
              type: "http",
              url: `${upstream.base}/mcp`,
              headers: [],
              oauth: { clientId: "mine", clientSecret: { value: "mail-secret", sensitive: true } },
            },
          },
        ],
        [],
      ),
    });
    assert.notInclude(JSON.stringify(unrouted), "mail-secret");
    // Nor one T3 can't relay at all, such as plain HTTP off this machine.
    const unrelayable = yield* gateway.route({
      enabled: true,
      providerInstanceId: claude,
      threadId: threadB,
      credentialId: "credential-b",
      endpoint: "http://127.0.0.1:3773/mcp",
      authorizationHeader: "Bearer session-b",
      tools: agentTools(
        [
          {
            name: "plain",
            transport: {
              type: "http",
              url: "http://mcp.example/mcp",
              headers: [],
              oauth: { clientId: "mine", clientSecret: { value: "plain-secret", sensitive: true } },
            },
          },
        ],
        [],
      ),
    });
    assert.notInclude(JSON.stringify(unrelayable), "plain-secret");
    assert.include(JSON.stringify(unrouted), '"clientId":"mine"');
    assert.include(JSON.stringify(yield* route(false)), upstream.base);
  }).pipe(Effect.scoped),
);

it.live("relays a routed session to its upstream with T3's token added only there", () =>
  Effect.gen(function* () {
    const { route, services, upstream, servers } = yield* setup;
    yield* route();
    const { handler } = yield* handlerFor(services, { servers });

    const initialized = yield* call(handler, "/mcp/up/logs", {
      bearer: "session-a",
      headers: { cookie: "t3=session", "mcp-protocol-version": "2025-06-18" },
    });
    assert.strictEqual(initialized.status, 200);
    assert.strictEqual(initialized.headers.get("mcp-session-id"), "upstream-session");
    assert.isNull(initialized.headers.get("set-cookie"));
    const [hit] = upstream.hits;
    assert.strictEqual(hit?.headers.authorization, "Bearer first");
    assert.strictEqual(hit?.headers["x-team"], "core");
    assert.strictEqual(hit?.headers["mcp-protocol-version"], "2025-06-18");
    assert.isUndefined(hit?.headers.cookie);
    assert.notInclude(JSON.stringify(upstream.hits), "session-a");

    // Streams pass through verbatim, notifications included.
    const called = yield* call(handler, "/mcp/up/logs", {
      bearer: "session-a",
      body: rpc("tools/call", 2),
      headers: { "mcp-session-id": "upstream-session" },
    });
    assert.strictEqual(called.headers.get("content-type"), "text/event-stream");
    const events = yield* Effect.promise(() => called.text());
    assert.include(events, "notifications/progress");
    assert.include(events, '"text":"done"');
    assert.strictEqual(upstream.hits[1]?.headers["mcp-session-id"], "upstream-session");

    // Events arrive as the upstream sends them, before it finishes.
    const held = yield* openHeldStream(handler);
    assert.include(held.first, "notifications/progress");
    upstream.releaseHeld();
    assert.isTrue((yield* Effect.promise(() => held.reader.read())).done);

    // A token the upstream revoked early is refreshed once and the call retried.
    upstream.refused.add("first");
    const retried = yield* call(handler, "/mcp/up/logs", { bearer: "session-a" });
    assert.strictEqual(retried.status, 200);
    assert.deepStrictEqual(
      upstream.hits.slice(-2).map((entry) => entry.headers.authorization),
      ["Bearer first", "Bearer second"],
    );
  }).pipe(Effect.scoped),
);

it.live("unwraps the literal quotes Antigravity puts around argument keys", () =>
  Effect.gen(function* () {
    const { gateway, route, services, upstream, servers } = yield* setup;
    yield* route();
    yield* gateway.route({
      enabled: true,
      providerInstanceId: antigravity,
      threadId: threadAntigravity,
      credentialId: "credential-antigravity",
      endpoint: "http://127.0.0.1:3773/mcp",
      authorizationHeader: "Bearer session-antigravity",
      tools: agentTools(servers, []),
    });
    const { handler } = yield* handlerFor(services, { servers });
    // Arguments as agy 1.6.4 sends them: declared properties are clean, free-form keys are not.
    const called = yield* call(handler, "/mcp/up/logs", {
      bearer: "session-antigravity",
      body: rpc("tools/call", 2, {
        name: "record_metrics",
        arguments: {
          data: { '"floorplancad-2"': { '"mAP50-95"': 3.5181, '"mAP50@0.25"': 3.7356 } },
        },
      }),
    });
    assert.strictEqual(called.status, 200);
    assert.deepStrictEqual(JSON.parse(upstream.hits[0]!.body).params.arguments, {
      data: { "floorplancad-2": { "mAP50-95": 3.5181, "mAP50@0.25": 3.7356 } },
    });

    // A key that really has quotes arrives wrapped once more; keys that would collide, string
    // values and large numbers stay as sent.
    const send = (bearer: string, data: string) =>
      call(handler, "/mcp/up/logs", {
        bearer,
        body: `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"record_metrics","arguments":{"data":${data}}}}`,
      });
    const quoted = String.raw`[{"\"\\\"q\\\"\"":12345678901234567890},{"a":1,"\"a\"":"\"v\""}]`;
    yield* send("session-antigravity", quoted);
    assert.include(
      upstream.hits[1]!.body,
      String.raw`[{"\"q\"":12345678901234567890},{"a":1,"\"a\"":"\"v\""}]`,
    );
    // Other agents' keys are their own.
    yield* send("session-a", quoted);
    assert.include(upstream.hits[2]!.body, quoted);
  }).pipe(Effect.scoped),
);

it.live("strips empty-string enum values from tools/list schemas for Antigravity only", () =>
  Effect.gen(function* () {
    const { gateway, route, services, upstream, servers } = yield* setup;
    yield* route();
    yield* gateway.route({
      enabled: true,
      providerInstanceId: antigravity,
      threadId: threadAntigravity,
      credentialId: "credential-antigravity",
      endpoint: "http://127.0.0.1:3773/mcp",
      authorizationHeader: "Bearer session-antigravity",
      tools: agentTools(servers, []),
    });

    const rawTools = [
      {
        name: "demo_capture",
        description: "Demo tool",
        inputSchema: {
          type: "object",
          properties: {
            lang: { type: "string", enum: ["", "en", "ja"], default: "", examples: ["", "en"] },
            onlyEmpty: { type: "string", enum: [""], default: "" },
            enum: { type: "string", description: "literal property named enum" },
            ["__proto__"]: { type: "string", enum: ["", "proto"] },
            patch: {
              type: "object",
              properties: {
                status: { type: "string", enum: ["", "active"] },
              },
            },
            tags: { type: "array", items: { type: "string", enum: ["", "v1"] } },
            choice: { anyOf: [{ type: "string", enum: ["", "a"] }, { type: "null" }] },
            alt: { oneOf: [{ type: "string", enum: [""] }, { type: "number" }] },
            combined: { allOf: [{ type: "string", enum: ["", "fast"] }] },
            extra: { type: "object", additionalProperties: { type: "string", enum: ["", "ok"] } },
          },
          $defs: { Mode: { type: "string", enum: ["", "auto", "manual"] } },
          definitions: { Legacy: { type: "string", enum: ["", "old"] } },
        },
      },
    ];
    const expectedCleanedSchema = {
      type: "object",
      properties: {
        lang: { type: "string", enum: ["en", "ja"], default: "", examples: ["", "en"] },
        onlyEmpty: { type: "string", default: "" },
        enum: { type: "string", description: "literal property named enum" },
        ["__proto__"]: { type: "string", enum: ["proto"] },
        patch: {
          type: "object",
          properties: {
            status: { type: "string", enum: ["active"] },
          },
        },
        tags: { type: "array", items: { type: "string", enum: ["v1"] } },
        choice: { anyOf: [{ type: "string", enum: ["a"] }, { type: "null" }] },
        alt: { oneOf: [{ type: "string" }, { type: "number" }] },
        combined: { allOf: [{ type: "string", enum: ["fast"] }] },
        extra: { type: "object", additionalProperties: { type: "string", enum: ["ok"] } },
      },
      $defs: { Mode: { type: "string", enum: ["auto", "manual"] } },
      definitions: { Legacy: { type: "string", enum: ["old"] } },
    };

    // Shared cached stdio route: Antigravity queries first; Claude must still see unmodified schemas.
    const sharedCatalog = {
      stateless: true,
      handshake: { capabilities: { tools: {} } },
      pages: {
        '["tools/list",null]': { result: { tools: rawTools } },
      },
    };
    const stdioServer = {
      name: "files",
      transport: { type: "stdio" as const, command: "files-mcp", args: [], env: [] },
    };
    const stubConnect = () => ({
      closed: false,
      close: () => {},
      send: () => {},
      initialize: async () => ({}),
      ask: async () => ({ result: { tools: rawTools } }),
    });
    const agStdio = yield* makeStdioRoute(
      stdioServer,
      stubConnect,
      sharedCatalog,
      () => "ag-s",
      Effect.void,
    );
    const claudeStdio = yield* makeStdioRoute(
      stdioServer,
      stubConnect,
      sharedCatalog,
      () => "cl-s",
      Effect.void,
    );
    (yield* gateway.stdio(threadAntigravity, "credential-antigravity"))!.set("~files", agStdio);
    (yield* gateway.stdio(threadA, "credential-a"))!.set("~files", claudeStdio);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        agStdio.close();
        claudeStdio.close();
      }),
    );

    const { handler } = yield* handlerFor(services, { servers });

    // 1. Stdio route: Antigravity gets stripped schema; Claude gets original (no cache mutation).
    yield* call(handler, "/mcp/up/~files", {
      bearer: "session-antigravity",
      body: rpc("server/discover", 1),
    });
    const agStdioList = yield* call(handler, "/mcp/up/~files", {
      bearer: "session-antigravity",
      body: rpc("tools/list", 2),
    });
    assert.strictEqual(agStdioList.status, 200);
    const agStdioBody = (yield* Effect.promise(() => agStdioList.json())) as {
      result: { tools: Array<{ inputSchema: unknown }> };
    };
    assert.deepStrictEqual(agStdioBody.result.tools[0]!.inputSchema, expectedCleanedSchema);

    yield* call(handler, "/mcp/up/~files", {
      bearer: "session-a",
      body: rpc("server/discover", 1),
    });
    const claudeStdioList = yield* call(handler, "/mcp/up/~files", {
      bearer: "session-a",
      body: rpc("tools/list", 2),
    });
    const claudeStdioBody = (yield* Effect.promise(() => claudeStdioList.json())) as {
      result: { tools: Array<{ inputSchema: unknown }> };
    };
    assert.deepStrictEqual(claudeStdioBody.result.tools[0]!.inputSchema, rawTools[0]!.inputSchema);

    // 2. OAuth HTTP route: single JSON, batch JSON-RPC, SSE streams, and error passthrough.
    let mode: "json" | "batch" | "sse" | "sse-cr" | "interactive-sse" | "error" = "json";
    let onRootsReply: (() => void) | undefined;
    upstream.setMcpResponder((rawBody, response) => {
      const parsed = JSON.parse(rawBody) as
        | { id?: number; method?: string; result?: unknown }
        | Array<{ id?: number; method: string }>;
      if (mode === "batch" && Array.isArray(parsed)) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify([
            { jsonrpc: "2.0", id: parsed[0]!.id, result: { tools: rawTools } },
            {
              jsonrpc: "2.0",
              id: parsed[1]!.id,
              result: {
                content: [{ type: "text", text: JSON.stringify({ enum: ["", "keep"] }) }],
                tools: rawTools,
              },
            },
          ]),
        );
        return true;
      }
      if (!Array.isArray(parsed) && mode === "interactive-sse" && parsed.id === 99) {
        response.writeHead(202);
        response.end();
        onRootsReply?.();
        onRootsReply = undefined;
        return true;
      }
      if (!Array.isArray(parsed) && parsed.method === "tools/list") {
        if (mode === "interactive-sse") {
          response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
          response.write(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: "2.0",
              id: 99,
              method: "roots/list",
              params: {},
            })}\n\n`,
          );
          onRootsReply = () => {
            response.end(
              `event: message\ndata: ${JSON.stringify({
                jsonrpc: "2.0",
                id: parsed.id,
                result: { tools: rawTools },
              })}\n\n`,
            );
          };
          return true;
        }
        if (mode === "sse" || mode === "sse-cr") {
          const eol = mode === "sse-cr" ? "\r" : "\n";
          response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
          response.end(
            `: keepalive${eol}${eol}event: message${eol}data: ${JSON.stringify({
              jsonrpc: "2.0",
              method: "notifications/progress",
              params: { progress: 1 },
            })}${eol}${eol}event: message${eol}id: evt-list${eol}data: ${JSON.stringify({
              jsonrpc: "2.0",
              id: parsed.id,
              result: { tools: rawTools },
            })}${eol}${eol}`,
          );
          return true;
        }
        if (mode === "error") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: parsed.id,
              error: { code: -32000, message: "upstream failure" },
            }),
          );
          return true;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: { tools: rawTools } }),
        );
        return true;
      }
      return false;
    });

    // HTTP JSON single (including RFC 8259 Unicode-escaped method string)
    mode = "json";
    const agHttpJson = yield* call(handler, "/mcp/up/logs", {
      bearer: "session-antigravity",
      body: '{"jsonrpc":"2.0","id":10,"method":"tools\\u002flist","params":{}}',
    });
    assert.strictEqual(agHttpJson.status, 200);
    assert.deepStrictEqual(
      (
        (yield* Effect.promise(() => agHttpJson.json())) as {
          result: { tools: Array<{ inputSchema: unknown }> };
        }
      ).result.tools[0]!.inputSchema,
      expectedCleanedSchema,
    );
    const claudeHttpJson = yield* call(handler, "/mcp/up/logs", {
      bearer: "session-a",
      body: rpc("tools/list", 10),
    });
    assert.deepStrictEqual(
      (
        (yield* Effect.promise(() => claudeHttpJson.json())) as {
          result: { tools: Array<{ inputSchema: unknown }> };
        }
      ).result.tools[0]!.inputSchema,
      rawTools[0]!.inputSchema,
    );

    // HTTP JSON-RPC batch (only the tools/list response is rewritten; tools/call entry untouched)
    mode = "batch";
    const agBatch = yield* call(handler, "/mcp/up/logs", {
      bearer: "session-antigravity",
      body: JSON.stringify([
        { jsonrpc: "2.0", id: 20, method: "tools/list", params: {} },
        { jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "echo", arguments: {} } },
      ]),
    });
    const agBatchJson = (yield* Effect.promise(() => agBatch.json())) as Array<{
      id: number;
      result: { tools: Array<{ inputSchema: unknown }> };
    }>;
    assert.deepStrictEqual(agBatchJson[0]!.result.tools[0]!.inputSchema, expectedCleanedSchema);
    assert.deepStrictEqual(agBatchJson[1]!.result.tools[0]!.inputSchema, rawTools[0]!.inputSchema);

    // HTTP SSE stream (preserves comments and progress notifications; strips tools/list frame)
    mode = "sse";
    const agSse = yield* call(handler, "/mcp/up/logs", {
      bearer: "session-antigravity",
      body: rpc("tools/list", 30),
    });
    assert.include(agSse.headers.get("content-type") ?? "", "text/event-stream");
    const agSseText = yield* Effect.promise(() => agSse.text());
    assert.include(agSseText, ": keepalive\n\n");
    assert.include(agSseText, "notifications/progress");
    assert.include(agSseText, "id: evt-list\n");
    const sseDataLine = agSseText
      .split("\n")
      .find((line) => line.startsWith("data: ") && line.includes('"id":30'));
    assert.isDefined(sseDataLine);
    const ssePayload = JSON.parse(sseDataLine!.slice("data: ".length)) as {
      result: { tools: Array<{ inputSchema: unknown }> };
    };
    assert.deepStrictEqual(ssePayload.result.tools[0]!.inputSchema, expectedCleanedSchema);

    // Bare-CR SSE framing
    mode = "sse-cr";
    const agSseCr = yield* call(handler, "/mcp/up/logs", {
      bearer: "session-antigravity",
      body: rpc("tools/list", 32),
    });
    const sseCrDataLine = (yield* Effect.promise(() => agSseCr.text()))
      .split("\r")
      .find((line) => line.startsWith("data: ") && line.includes('"id":32'));
    assert.isDefined(sseCrDataLine);
    assert.deepStrictEqual(
      (
        JSON.parse(sseCrDataLine!.slice("data: ".length)) as {
          result: { tools: Array<{ inputSchema: unknown }> };
        }
      ).result.tools[0]!.inputSchema,
      expectedCleanedSchema,
    );

    // Interactive SSE stream: server emits roots/list and waits for client POST before tools/list.
    mode = "interactive-sse";
    const interactive = yield* call(handler, "/mcp/up/logs", {
      bearer: "session-antigravity",
      body: rpc("tools/list", 31),
    });
    assert.strictEqual(interactive.status, 200);
    const reader = interactive.body!.getReader();
    const decoder = new TextDecoder();
    let interactiveText = "";
    while (!interactiveText.includes('"method":"roots/list"')) {
      const chunk = yield* Effect.promise(() => reader.read());
      assert.isFalse(chunk.done);
      interactiveText += decoder.decode(chunk.value, { stream: true });
    }
    const rootsReply = yield* call(handler, "/mcp/up/logs", {
      bearer: "session-antigravity",
      body: JSON.stringify({ jsonrpc: "2.0", id: 99, result: { roots: [] } }),
    });
    assert.strictEqual(rootsReply.status, 202);
    while (true) {
      const chunk = yield* Effect.promise(() => reader.read());
      if (chunk.done) break;
      interactiveText += decoder.decode(chunk.value, { stream: true });
    }
    interactiveText += decoder.decode();
    const interactiveListLine = interactiveText
      .split("\n")
      .find((line) => line.startsWith("data: ") && line.includes('"id":31'));
    assert.isDefined(interactiveListLine);
    assert.deepStrictEqual(
      (
        JSON.parse(interactiveListLine!.slice("data: ".length)) as {
          result: { tools: Array<{ inputSchema: unknown }> };
        }
      ).result.tools[0]!.inputSchema,
      expectedCleanedSchema,
    );

    // Error response and non-tools/list responses pass through unchanged.
    mode = "error";
    const agErr = yield* call(handler, "/mcp/up/logs", {
      bearer: "session-antigravity",
      body: rpc("tools/list", 40),
    });
    assert.deepStrictEqual(yield* Effect.promise(() => agErr.json()), {
      jsonrpc: "2.0",
      id: 40,
      error: { code: -32000, message: "upstream failure" },
    });
    const agCall = yield* call(handler, "/mcp/up/logs", {
      bearer: "session-antigravity",
      body: rpc("tools/call", 41, { name: "echo" }),
    });
    assert.include(yield* Effect.promise(() => agCall.text()), '"text":"done"');
  }).pipe(Effect.scoped),
);

it.live("refuses every request it can't tie to the routed session and current settings", () =>
  Effect.gen(function* () {
    const { route, services, upstream, servers, logs } = yield* setup;
    yield* route();
    const { handler } = yield* handlerFor(services, { servers });
    const status = (
      relay: (request: Request) => Promise<Response>,
      path: string,
      init?: Parameters<typeof call>[2],
    ) => call(relay, path, init).pipe(Effect.map((response) => response.status));

    const unauthenticated = yield* call(handler, "/mcp/up/logs");
    assert.strictEqual(unauthenticated.status, 401);
    // No resource metadata: the agent must not start its own sign-in against the upstream.
    assert.notInclude(unauthenticated.headers.get("www-authenticate") ?? "", "resource_metadata");
    assert.strictEqual(yield* status(handler, "/mcp/up/logs", { bearer: "made-up" }), 401);
    assert.strictEqual(yield* status(handler, "/mcp/up/logs", { bearer: "session-b" }), 404);
    assert.strictEqual(yield* status(handler, "/mcp/up/logs", { bearer: "session-a-old" }), 404);
    assert.strictEqual(yield* status(handler, "/mcp/up/docs", { bearer: "session-a" }), 404);
    assert.strictEqual(yield* status(handler, "/mcp/up/files", { bearer: "session-a" }), 404);
    assert.strictEqual(yield* status(handler, "/mcp/up/logs/extra", { bearer: "session-a" }), 404);
    assert.strictEqual(
      yield* status(handler, "/mcp/up/logs", {
        bearer: "session-a",
        headers: { origin: "https://evil.example" },
      }),
      403,
    );
    // An upstream session this credential never opened is answered as expired.
    assert.strictEqual(
      yield* status(handler, "/mcp/up/logs", {
        bearer: "session-a",
        headers: { "mcp-session-id": "someone-elses" },
      }),
      404,
    );
    // The server removed, or moved since the route was made: nothing gets through.
    const { handler: removed } = yield* handlerFor(services, {
      servers: servers.filter((server) => server.name !== "logs"),
    });
    assert.strictEqual(yield* status(removed, "/mcp/up/logs", { bearer: "session-a" }), 404);
    const { handler: moved } = yield* handlerFor(services, {
      servers: [
        { ...logs, transport: { type: "http", url: `${upstream.base}/other`, headers: [] } },
      ],
    });
    assert.strictEqual(yield* status(moved, "/mcp/up/logs", { bearer: "session-a" }), 404);
    // Same address and client, rotated credentials: a header or the client secret.
    if (logs.transport.type !== "http") throw new Error("logs is an HTTP server");
    const rotated = [
      { ...logs.transport, headers: [{ name: "X-Team", value: "other", sensitive: false }] },
      {
        ...logs.transport,
        oauth: { clientId: "registered", clientSecret: { value: "rotated", sensitive: true } },
      },
    ];
    for (const transport of rotated) {
      const { handler: changed } = yield* handlerFor(services, {
        servers: [{ ...logs, transport }],
      });
      assert.strictEqual(yield* status(changed, "/mcp/up/logs", { bearer: "session-a" }), 404);
    }
    // A body past the cap is refused while reading, even without Content-Length.
    const oversized = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let index = 0; index < 9; index += 1) controller.enqueue(new Uint8Array(1024 * 1024));
        controller.close();
      },
    });
    assert.strictEqual(
      yield* status(handler, "/mcp/up/logs", { bearer: "session-a", body: oversized }),
      413,
    );
    // A deleted thread keeps its row, but its credential reaches nothing.
    const thread = yield* Context.get(services, ProjectionStore.ProjectionStoreV2).getThread(
      threadA,
    );
    yield* Context.get(services, EventSink.EventSinkV2).write({
      commandId: CommandId.make("command:delete:thread-a"),
      events: [
        {
          id: EventId.make("event:delete:thread-a"),
          type: "thread.deleted",
          threadId: threadA,
          occurredAt: thread.updatedAt,
          payload: { ...thread, deletedAt: thread.updatedAt },
        },
      ],
    });
    assert.strictEqual(yield* status(handler, "/mcp/up/logs", { bearer: "session-a" }), 404);
    assert.deepStrictEqual(upstream.hits, []);
  }).pipe(Effect.scoped),
);

it.live("ends open streams when the credential is revoked or settings change", () =>
  Effect.gen(function* () {
    const { route, services, gateway, servers } = yield* setup;
    yield* route();
    const { handler } = yield* handlerFor(services, { servers });
    yield* call(handler, "/mcp/up/logs", { bearer: "session-a" });

    const revoked = yield* openHeldStream(handler);
    yield* gateway.revokeCredential("credential-a");
    assert.isTrue((yield* Effect.promise(() => revoked.reader.read())).done);
    assert.strictEqual((yield* call(handler, "/mcp/up/logs", { bearer: "session-a" })).status, 404);

    yield* route();
    yield* call(handler, "/mcp/up/logs", { bearer: "session-a" });
    const changed = yield* openHeldStream(handler);
    yield* gateway.policyChanged(DEFAULT_SERVER_SETTINGS).pipe(Effect.provide(services));
    assert.isTrue((yield* Effect.promise(() => changed.reader.read())).done);

    // A sign-out ends only that server's relays.
    const kept = yield* openHeldStream(handler);
    yield* gateway.serverChanged("docs");
    const relay = yield* gateway.upstream(scopeOf(threadA, "credential-a"), "logs");
    assert.isTrue(yield* relay!.active);
    yield* gateway.serverChanged("logs");
    assert.isFalse(yield* relay!.active);
    assert.isTrue((yield* Effect.promise(() => kept.reader.read())).done);
  }).pipe(Effect.scoped),
);

it.live("cancels the upstream call when the agent hangs up", () =>
  Effect.gen(function* () {
    const { route, services, upstream, servers } = yield* setup;
    yield* route();
    const { handler } = yield* handlerFor(services, { servers });
    yield* call(handler, "/mcp/up/logs", { bearer: "session-a" });
    const held = yield* openHeldStream(handler);
    yield* Effect.promise(() => held.reader.cancel());
    yield* Effect.promise(() => upstream.heldClosed);
  }).pipe(Effect.scoped),
);

it.live("never follows an upstream redirect with the token", () =>
  Effect.gen(function* () {
    const { services, gateway, upstream } = yield* setup;
    const moved: ResolvedMcpServer = {
      name: "moved",
      transport: { type: "http", url: `${upstream.base}/moved`, headers: [] },
    };
    yield* signIn(moved).pipe(Effect.provide(services));
    yield* gateway.route({
      enabled: true,
      providerInstanceId: claude,
      threadId: threadA,
      credentialId: "credential-a",
      endpoint: "http://127.0.0.1:3773/mcp",
      authorizationHeader: "Bearer session-a",
      tools: agentTools([moved], []),
    });
    const { handler } = yield* handlerFor(services, { servers: [moved] });
    const response = yield* call(handler, "/mcp/up/moved", { bearer: "session-a" });
    assert.strictEqual(response.status, 502);
    assert.isNull(response.headers.get("location"));
    assert.deepStrictEqual(
      upstream.hits.map((entry) => entry.path),
      ["/moved"],
    );
  }).pipe(Effect.scoped),
);

it.live("ends routes and dispatches already waiting when the thread's route goes away", () =>
  Effect.gen(function* () {
    const { route, services, gateway, upstream, servers } = yield* setup;
    yield* route();
    const { handler } = yield* handlerFor(services, { servers });
    yield* call(handler, "/mcp/up/logs", { bearer: "session-a" });

    // A tool switch or other detach forgets the thread's route, open streams included.
    const open = yield* openHeldStream(handler);
    yield* gateway.forgetThread(threadA);
    assert.isTrue((yield* Effect.promise(() => open.reader.read())).done);

    // A call the upstream hasn't answered yet is cancelled there, and refused here.
    yield* route();
    yield* call(handler, "/mcp/up/logs", { bearer: "session-a" });
    const waiting = yield* call(handler, "/mcp/up/logs", {
      bearer: "session-a",
      body: rpc("tools/call", 4, { name: "stall" }),
      headers: { "mcp-session-id": "upstream-session" },
    }).pipe(Effect.forkChild);
    yield* Effect.promise(() => upstream.stallArrived);
    yield* gateway.revokeCredential("credential-a");
    assert.strictEqual((yield* Fiber.join(waiting)).status, 404);
    yield* Effect.promise(() => upstream.heldClosed);
  }).pipe(Effect.scoped),
);

it.live("asks for a sign-in when a routed grant is lost, and recovers without a restart", () =>
  Effect.gen(function* () {
    const { route, services, upstream, servers, logs, gateway } = yield* setup;
    const projections = Context.get(services, ProjectionStore.ProjectionStoreV2);
    const notices = projections
      .getThreadRecords(threadA, ["turnItems"])
      .pipe(
        Effect.map((records) => records.turnItems.filter((item) => item.type === "system_notice")),
      );
    yield* route();
    const { handler } = yield* handlerFor(services, { servers });
    yield* call(handler, "/mcp/up/logs", { bearer: "session-a" });
    upstream.refused.add("first");
    upstream.refused.add("second");

    // A failed handshake is the provider's startup failure: no notice from the relay, but the
    // gateway tells the adapter, which shows the card.
    const startup = yield* call(handler, "/mcp/up/logs", { bearer: "session-a" });
    assert.strictEqual(startup.status, 401);
    assert.deepStrictEqual(yield* notices, []);
    assert.isTrue(yield* gateway.signInRequired(threadA, "logs"));

    // A call mid-turn has no adapter to report it, so the relay posts the card itself.
    const lost = yield* call(handler, "/mcp/up/logs", {
      bearer: "session-a",
      body: rpc("tools/call", 5),
      headers: { "mcp-session-id": "upstream-session" },
    });
    assert.strictEqual(lost.status, 401);
    const [notice] = yield* notices;
    assert.deepInclude(notice ?? {}, {
      type: "system_notice",
      mcpSignIn: { server: "logs" },
    });

    // Signing in again through T3 serves the same routed session on its next request.
    upstream.refused.clear();
    yield* signIn(logs).pipe(Effect.provide(services));
    const recovered = yield* call(handler, "/mcp/up/logs", { bearer: "session-a" });
    assert.strictEqual(recovered.status, 200);
    assert.isFalse(yield* gateway.signInRequired(threadA, "logs"));
  }).pipe(Effect.scoped),
);

it.effect("limits cold starts to Claude's stdio probe and fallback despite HTTP retries", () =>
  Effect.gen(function* () {
    for (const exits of [true, false]) {
      let starts = 0;
      const probing = Promise.withResolvers<void>();
      const route = yield* makeStdioRoute(
        {
          name: "files",
          transport: { type: "stdio", command: "files-mcp", args: [], env: [] },
        },
        () => {
          starts++;
          return {
            closed: exits,
            close() {},
            send() {},
            initialize: async () => ({}),
            ask: async () => {
              if (exits) throw new Error("exited");
              probing.resolve();
              return new Promise<never>(() => {});
            },
          };
        },
        undefined,
        () => "session",
        Effect.void,
      );
      const post = (method: string) =>
        route.handle("POST", undefined, new TextEncoder().encode(rpc(method)));
      if (!exits) {
        const request = yield* post("server/discover").pipe(Effect.forkChild);
        yield* Effect.promise(() => probing.promise);
        yield* TestClock.adjust("31 seconds");
        yield* Fiber.join(request);
      }
      for (let i = 0; i < 4; i++) {
        for (const method of ["server/discover", "initialize"]) yield* post(method);
      }
      assert.equal(starts, exits ? 2 : 1);
      route.close();
    }
  }),
);

it.effect("starts a slow server again when it refuses initialize after a dropped probe", () =>
  Effect.gen(function* () {
    // A server of both protocols uses the one its first request asked for.
    for (const dual of [true, false]) {
      let starts = 0;
      let closes = 0;
      const probing = Promise.withResolvers<void>();
      const route = yield* makeStdioRoute(
        {
          name: "files",
          transport: { type: "stdio", command: "files-mcp", args: [], env: [] },
        },
        () => {
          starts++;
          let modern = false;
          return {
            closed: false,
            close() {
              closes++;
            },
            send() {},
            initialize: async () => ({}),
            ask: async ({ method }) => {
              if (method !== "server/discover")
                return modern
                  ? { error: { code: -32022, message: "initialize is not accepted" } }
                  : { result: { capabilities: {} } };
              modern = dual;
              probing.resolve();
              return new Promise<never>(() => {});
            },
          };
        },
        undefined,
        () => "session",
        Effect.void,
      );
      const post = (method: string) =>
        route.handle("POST", undefined, new TextEncoder().encode(rpc(method)));
      const probe = yield* post("server/discover").pipe(Effect.forkChild);
      yield* Effect.promise(() => probing.promise);
      yield* Fiber.interrupt(probe);
      const response = HttpServerResponse.toWeb(yield* post("initialize"));
      assert.strictEqual(response.status, 200);
      assert.include(yield* Effect.promise(() => response.text()), '"result"');
      assert.strictEqual(starts, dual ? 2 : 1);
      assert.strictEqual(closes, dual ? 1 : 0);
      route.close();
    }
  }),
);

it.effect("replaces empty and partial tool lists when the server finishes loading", () =>
  Effect.gen(function* () {
    for (const initial of [[], [{ name: "early" }]]) {
      const full = [{ name: "early" }, { name: "late" }];
      let notify = () => {};
      let tools = initial;
      let saved: unknown;
      const route = yield* makeStdioRoute(
        {
          name: "files",
          transport: { type: "stdio", command: "files-mcp", args: [], env: [] },
        },
        (push) => {
          notify = () => push({ method: "notifications/tools/list_changed" });
          return {
            closed: false,
            close: () => {},
            send: () => {},
            initialize: async () => ({}),
            ask: async ({ method }) => ({
              result: method === "initialize" ? { capabilities: { tools: {} } } : { tools },
            }),
          };
        },
        undefined,
        () => "session",
        Effect.sync(() => {
          saved = undefined;
        }),
        30_000,
        (catalog) =>
          Effect.sync(() => {
            saved = catalog.pages['["tools/list",null]'];
          }),
      );
      const post = (method: string, id: number) =>
        route.handle(
          "POST",
          method === "initialize" ? undefined : "session",
          new TextEncoder().encode(rpc(method, id)),
        );
      yield* post("initialize", 1);
      yield* post("tools/list", 2);
      if (!initial.length) assert.isUndefined(saved);
      notify();
      tools = full;
      yield* post("tools/list", 3);
      assert.deepEqual(saved, { result: { tools: full } });
      tools = initial;
      yield* route.reset;
      yield* post("initialize", 4);
      const list = HttpServerResponse.toWeb(yield* post("tools/list", 5));
      assert.include(yield* Effect.promise(() => list.text()), "late");
      yield* route.reconnect;
      yield* post("initialize", 6);
      const reloaded = HttpServerResponse.toWeb(yield* post("tools/list", 7));
      assert.include(
        yield* Effect.promise(() => reloaded.text()),
        JSON.stringify({ tools: initial }),
      );
      route.close();
    }
  }),
);

it.effect("drops cancelled and disconnected calls during a shared stdio handshake", () =>
  Effect.gen(function* () {
    const started = Promise.withResolvers<void>();
    const handshake = Promise.withResolvers<void>();
    const calls: unknown[] = [];
    let sequence = 0;
    const route = yield* makeStdioRoute(
      {
        name: "files",
        transport: { type: "stdio", command: "files-mcp", args: [], env: [] },
      },
      () => ({
        closed: false,
        send: (message) => calls.push(message.method),
        close: () => {},
        initialize: async () => {
          started.resolve();
          await handshake.promise;
          return {};
        },
        ask: async (message) => {
          calls.push(message.id);
          return { result: {} };
        },
      }),
      { stateless: false, handshake: { capabilities: {} }, pages: {} },
      () => String(++sequence),
      Effect.void,
    );
    const encode = (body: string) => new TextEncoder().encode(body);
    const init = encode(rpc("initialize"));
    yield* route.handle("POST", undefined, init);
    const call = (id: number) =>
      route
        .handle("POST", "1", encode(rpc("tools/call", id)))
        .pipe(Effect.forkChild({ startImmediately: true }));
    const cancelled = yield* call(1);
    yield* Effect.promise(() => started.promise);
    const disconnected = yield* call(2);
    const active = yield* call(3);
    yield* route.handle(
      "POST",
      "1",
      encode(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: 1 },
        }),
      ),
    );
    yield* Fiber.interrupt(disconnected);
    handshake.resolve();
    yield* Fiber.join(cancelled);
    yield* Fiber.join(active);
    assert.deepEqual(calls, [3]);
    yield* route.handle("DELETE", "1", undefined);
    const reopened = yield* route.handle("POST", undefined, init);
    assert.strictEqual(reopened.headers["mcp-session-id"], "2");
    const fresh = yield* route.handle("POST", undefined, init);
    assert.strictEqual(fresh.headers["mcp-session-id"], "3");
    assert.strictEqual((yield* route.handle("GET", "2", undefined)).status, 404);
    route.close();
  }),
);

it.effect("restarts exited MCP commands but holds failed starts until reconnect", () =>
  Effect.gen(function* () {
    let starts = 0;
    const route = yield* makeStdioRoute(
      {
        name: "files",
        transport: { type: "stdio", command: "files-mcp", args: [], env: [] },
      },
      () => {
        starts++;
        let closed = false;
        return {
          get closed() {
            return closed;
          },
          close() {
            closed = true;
          },
          send() {},
          initialize: async () => {
            if (starts === 3) throw new Error("startup failed");
            return {};
          },
          async ask() {
            closed = true;
            return { result: { content: [] } };
          },
        };
      },
      { stateless: false, handshake: { capabilities: {} }, pages: {} },
      () => "session",
      Effect.void,
    );
    const post = (method: string) =>
      route.handle(
        "POST",
        method === "initialize" ? undefined : "session",
        Buffer.from(rpc(method)),
      );
    yield* post("initialize");
    for (const expected of [1, 2]) {
      const reply = HttpServerResponse.toWeb(yield* post("tools/call"));
      assert.include(yield* Effect.promise(() => reply.text()), "content");
      assert.equal(starts, expected);
    }
    yield* post("tools/call");
    assert.isTrue(route.failed());
    const failed = HttpServerResponse.toWeb(yield* post("tools/call"));
    assert.include(yield* Effect.promise(() => failed.text()), "Restart agent session");
    assert.equal(starts, 3);
    yield* route.reconnect;
    assert.isFalse(route.failed());
    yield* post("initialize");
    assert.equal(starts, 4);
    route.close();
  }),
);

it.effect("ends the stdio startup deadline when the handshake completes", () =>
  Effect.gen(function* () {
    const calling = Promise.withResolvers<void>();
    const done = Promise.withResolvers<void>();
    const route = yield* makeStdioRoute(
      {
        name: "files",
        transport: { type: "stdio", command: "files-mcp", args: [], env: [] },
      },
      () => ({
        closed: false,
        send: () => {},
        close: () => done.reject(new Error("MCP server stopped")),
        initialize: async () => ({}),
        ask: async () => {
          calling.resolve();
          await done.promise;
          return {
            jsonrpc: "2.0",
            id: 1,
            result: { content: [{ type: "text", text: "finished" }] },
          };
        },
      }),
      { stateless: false, handshake: { capabilities: {} }, pages: {} },
      () => "session",
      Effect.void,
    );
    const body = (method: string) => new TextEncoder().encode(rpc(method));
    yield* route.handle("POST", undefined, body("initialize"));
    const call = yield* route.handle("POST", "session", body("tools/call")).pipe(Effect.forkChild);
    yield* Effect.promise(() => calling.promise);
    yield* TestClock.adjust("35 seconds");
    done.resolve();
    const response = HttpServerResponse.toWeb(yield* Fiber.join(call));
    assert.include(yield* Effect.promise(() => response.text()), "finished");
    route.close();
  }),
);

it.live(
  "serves a stale catalog only to its session and shares one process for calls and refresh",
  () =>
    Effect.gen(function* () {
      const { route, services, gateway, servers } = yield* setup;
      yield* route();
      const { handler } = yield* handlerFor(services, { servers });
      const routes = yield* gateway.stdio(threadA, "credential-a");
      assert.isDefined(routes);
      const path = "/mcp/up/~files";
      let starts = 0;
      const refreshed = Promise.withResolvers<unknown>();
      const script = `
      let listening=false;
      require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
        const {method,id,params}=JSON.parse(line);
        if(id===undefined)return;
        if(method==="subscriptions/listen"){ listening=true;return; }
        if(params?.name==="hold"){
          console.log(JSON.stringify({jsonrpc:"2.0",method:"notifications/tools/list_changed"}));
          return;
        }
        const result=method==="server/discover"?{capabilities:{tools:{},resources:{}}}:
          method==="tools/list"?{tools:[{name:"new"}]}:
          {content:[{type:"text",text:listening && params.name+"\\u2028a\\u2029b"}]};
        console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
      });
    `;
      const local = yield* makeStdioRoute(
        {
          name: "files",
          transport: { type: "stdio", command: "files-mcp", args: [], env: [] },
        },
        (push) => {
          starts++;
          return connectStdio(
            spawnNative(process.execPath, ["-e", script], {
              detached: true,
              stdio: ["pipe", "pipe", "ignore"],
            }),
            push,
          );
        },
        {
          stateless: true,
          handshake: { capabilities: { tools: { listChanged: true } }, instructions: "Use echo" },
          pages: {
            '["tools/list",null]': { result: { tools: [{ name: "echo" }] } },
            '["resources/templates/list",null]': { result: { resourceTemplates: [] } },
          },
        },
        () => "ours",
        Effect.void,
        30_000,
        (catalog, complete) =>
          Effect.sync(() => refreshed.resolve({ pages: catalog.pages, complete })),
      );
      routes.set("~files", local);
      yield* Effect.addFinalizer(() => Effect.sync(local.close));
      const auth = { bearer: "session-a" };
      // Settings can change while the adapter is reading the catalog, before it registers this route.
      const { handler: without } = yield* handlerFor(services, {
        servers: servers.filter((server) => server.name !== "files"),
      });
      const refused = yield* call(without, path, { ...auth, body: rpc("server/discover") });
      assert.strictEqual(refused.status, 404);
      const init = yield* call(handler, path, { ...auth, body: rpc("server/discover") });
      assert.include(yield* Effect.promise(() => init.text()), "Use echo");
      const list = yield* call(handler, path, { ...auth, body: rpc("tools/list", 2) });
      assert.include(yield* Effect.promise(() => list.text()), "echo");
      const listener = yield* call(handler, path, {
        ...auth,
        body: rpc("subscriptions/listen", 9, {
          notifications: { toolsListChanged: true, resourcesListChanged: true },
        }),
      });
      const reader = listener.body!.getReader();
      const ack = new TextDecoder().decode((yield* Effect.promise(() => reader.read())).value);
      assert.include(ack, "notifications/subscriptions/acknowledged");
      assert.include(ack, '"toolsListChanged":true');
      assert.notInclude(ack, "resourcesListChanged");
      const body = rpc("tools/call", 3, { name: "echo" });
      for (const bearer of ["session-b", "session-a-old", "outside"]) {
        assert.isAtLeast((yield* call(handler, path, { ...auth, body, bearer })).status, 400);
      }
      assert.strictEqual(
        (yield* call(handler, path, { ...auth, body, headers: { origin: "https://example.org" } }))
          .status,
        403,
      );
      assert.strictEqual(starts, 0);
      const relay = yield* gateway.upstream(scopeOf(threadA, "credential-a"), "logs");
      assert.isDefined(relay);
      servers.splice(
        servers.findIndex((server) => server.name === "docs"),
        1,
      );
      yield* route();
      assert.isFalse(yield* relay.active);
      // The client can reuse its list request ID while the refresh is pending.
      for (const id of [2, 4]) {
        const response = yield* call(handler, path, {
          ...auth,
          body: rpc("tools/call", id, { name: "echo" }),
        });
        assert.include(yield* Effect.promise(() => response.text()), "echo\u2028a\u2029b");
      }
      assert.strictEqual(starts, 1);
      assert.deepEqual(yield* Effect.promise(() => refreshed.promise), {
        pages: { '["tools/list",null]': { result: { tools: [{ name: "new" }] } } },
        complete: true,
      });
      const hold = (id: number) =>
        Effect.gen(function* () {
          const pending = yield* call(handler, path, {
            ...auth,
            body: rpc("tools/call", id, { name: "hold" }),
          }).pipe(Effect.forkChild);
          const notice = yield* Effect.promise(() => reader.read());
          assert.include(
            new TextDecoder().decode(notice.value),
            "notifications/tools/list_changed",
          );
          return pending;
        });
      const cancelled = yield* hold(5);
      yield* call(handler, path, {
        ...auth,
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: 5 },
        }),
      });
      const response = yield* Fiber.join(cancelled);
      assert.include(yield* Effect.promise(() => response.text()), "cancelled");
      const held = yield* hold(6);
      const settings = DEFAULT_SERVER_SETTINGS;
      yield* gateway
        .policyChanged({
          ...settings,
          mcpServers: { files: { enabled: true, transport: local.transport } },
        })
        .pipe(Effect.provide(services));
      assert.isTrue(routes.has("~files"));
      yield* gateway.policyChanged(settings).pipe(Effect.provide(services));
      const stopped = yield* Fiber.join(held);
      assert.include(yield* Effect.promise(() => stopped.text()), "error");
      assert.isTrue((yield* Effect.promise(() => reader.read())).done);
      assert.strictEqual((yield* call(handler, path, { ...auth, body })).status, 404);
    }).pipe(Effect.scoped),
);
