// oxlint-disable effecttsgo/node-builtin-import -- Loopback HTTP fixture servers bind ephemeral local ports for transport tests.
import * as NodeHttp from "node:http";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { McpServerName, type ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import {
  EnvironmentId,
  EventId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import { parseMcpToolAddress } from "@t3tools/shared/t3McpToolPresentation";
import * as Deferred from "effect/Deferred";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as McpSchema from "effect/ai/McpSchema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as NetAddress from "effect/net/NetAddress";
import * as TestClock from "effect/testing/TestClock";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpClientOAuth from "./McpClientOAuth.ts";
import * as McpGateway from "./McpGateway.ts";
import * as McpGatewayHttp from "./McpGatewayHttp.ts";
import type { McpThreadInvocationScope } from "./McpInvocationContext.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as McpSignInNotices from "./McpSignInNotices.ts";
import * as UserMcpProxy from "./UserMcpProxy.ts";
import { agentTools } from "./resolveAgentTools.ts";

const environmentId = EnvironmentId.make("environment-user-mcp");
const threadId = ThreadId.make("thread-user-mcp");
const providerInstanceId = ProviderInstanceId.make("antigravity");

interface Hit {
  readonly method: string;
  readonly path: string;
  readonly protocol: string | undefined;
  readonly rpc: string | undefined;
  readonly authorization: string | undefined;
}

const makeGate = () => {
  let open: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
};

const httpServer = Effect.acquireRelease(
  Effect.promise(
    () =>
      new Promise<{
        readonly base: string;
        readonly hits: Array<Hit>;
        readonly slowArrived: Promise<void>;
        readonly splitInitArrived: Promise<void>;
        readonly releaseSplitInit: () => void;
        readonly splitListArrived: Promise<void>;
        readonly releaseSplitList: () => void;
        readonly hangListArrived: Promise<void>;
        readonly hangNextList: { value: boolean };
        readonly gatedCallArrived: Promise<void>;
        readonly releaseGatedCall: () => void;
        readonly requireAuth: { token: string | undefined };
        readonly ended: (path: string) => Promise<void>;
        readonly close: () => void;
      }>((resolve) => {
        const hits: Array<Hit> = [];
        const slow = makeGate();
        const splitInitArrived = makeGate();
        const splitInitRelease = makeGate();
        const splitListArrived = makeGate();
        const splitListRelease = makeGate();
        const hangList = makeGate();
        const hangNextList = { value: false };
        const gatedCallArrived = makeGate();
        const gatedCallRelease = makeGate();
        const requireAuth: { token: string | undefined } = { token: undefined };
        const endings = new Map<string, ReturnType<typeof makeGate>>();
        const ending = (path: string) => {
          const known = endings.get(path);
          if (known !== undefined) return known;
          const created = makeGate();
          endings.set(path, created);
          return created;
        };
        const server = NodeHttp.createServer((request, response) => {
          let body = "";
          request.on("data", (chunk) => (body += chunk));
          request.on("end", () => {
            const path = request.url ?? "";
            const protocol = request.headers["mcp-protocol-version"];
            const authorization = request.headers["authorization"];
            const message =
              body.length === 0
                ? undefined
                : (JSON.parse(body) as { id?: number; method: string; params?: { name?: string } });
            hits.push({
              method: request.method ?? "",
              path,
              protocol: typeof protocol === "string" ? protocol : undefined,
              rpc: message?.method,
              authorization: typeof authorization === "string" ? authorization : undefined,
            });
            const json = (status: number, value: unknown, headers = {}) => {
              response.writeHead(status, { "content-type": "application/json", ...headers });
              response.end(JSON.stringify(value));
            };
            if (path === "/signed-out") return json(401, { error: "invalid_token" });
            if (path === "/redirect") {
              response.writeHead(302, { location: `${baseUrl}/redirect-target` });
              return response.end();
            }
            if (path === "/redirect-target") return json(200, { leaked: true });
            if (path === "/slow") return slow.open();
            if (request.method === "DELETE") {
              ending(path).open();
              response.writeHead(200);
              return response.end();
            }
            if (path === "/oauth-upstream" && requireAuth.token !== undefined) {
              if (authorization !== `Bearer ${requireAuth.token}`) {
                return json(401, { error: "invalid_token" });
              }
            }
            if (message === undefined) return json(400, {});
            const expectedProtocol =
              path === "/legacy"
                ? "2025-03-26"
                : path === "/split-slow" ||
                    path === "/hang-list" ||
                    path === "/gated-call" ||
                    path === "/oauth-upstream"
                  ? "2025-11-25"
                  : "2025-06-18";
            if (protocol !== expectedProtocol) {
              return json(400, {
                jsonrpc: "2.0",
                id: null,
                error: { code: -32600, message: "Unsupported protocol version" },
              });
            }
            if (message.id === undefined) {
              response.writeHead(202);
              return response.end();
            }
            const result = (value: unknown, headers = {}) =>
              json(200, { jsonrpc: "2.0", id: message.id, result: value }, headers);
            if (message.method === "initialize") {
              const replyInit = () =>
                result(
                  {
                    protocolVersion: expectedProtocol,
                    capabilities: { tools: {} },
                    serverInfo: { name: "docs", version: "1.0.0" },
                    instructions: "Search the docs before you answer from memory.",
                  },
                  { "mcp-session-id": `session${path}` },
                );
              if (path === "/split-slow") {
                splitInitArrived.open();
                void splitInitRelease.promise.then(replyInit);
                return;
              }
              return replyInit();
            }
            if (message.method === "tools/list") {
              const replyList = () =>
                result({
                  tools: [
                    {
                      name: "screenshot",
                      description: "Captures a page of the docs.",
                      inputSchema: { type: "object", properties: { page: { type: "string" } } },
                    },
                    {
                      name: "fail",
                      description: "Always reports an error.",
                      inputSchema: { type: "object", properties: {} },
                    },
                    {
                      name: "bad_args",
                      description: "Rejects invalid params.",
                      inputSchema: {
                        type: "object",
                        properties: { id: { type: "number" } },
                        required: ["id"],
                      },
                    },
                    {
                      name: "vanished",
                      description: "Disappears on call.",
                      inputSchema: { type: "object", properties: {} },
                    },
                    {
                      name: "boom",
                      description: "Fails internally.",
                      inputSchema: { type: "object", properties: {} },
                    },
                    {
                      name: "slow_op",
                      description: "Waits on a gate.",
                      inputSchema: { type: "object", properties: {} },
                    },
                  ],
                });
              if (path === "/split-slow") {
                splitListArrived.open();
                void splitListRelease.promise.then(replyList);
                return;
              }
              if (path === "/hang-list" || hangNextList.value) {
                hangList.open();
                return;
              }
              return replyList();
            }
            if (message.method === "tools/call" && message.params?.name === "screenshot") {
              return result({
                content: [
                  { type: "text", text: "captured" },
                  { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
                ],
                structuredContent: { pages: 1 },
              });
            }
            if (message.method === "tools/call" && message.params?.name === "bad_args") {
              return json(200, {
                jsonrpc: "2.0",
                id: message.id,
                error: { code: -32602, message: "Missing required field: id" },
              });
            }
            if (message.method === "tools/call" && message.params?.name === "vanished") {
              return json(200, {
                jsonrpc: "2.0",
                id: message.id,
                error: { code: -32601, message: "Tool removed" },
              });
            }
            if (message.method === "tools/call" && message.params?.name === "boom") {
              return json(200, {
                jsonrpc: "2.0",
                id: message.id,
                error: { code: -32603, message: "Upstream database unavailable" },
              });
            }
            if (message.method === "tools/call" && message.params?.name === "slow_op") {
              gatedCallArrived.open();
              void gatedCallRelease.promise.then(() =>
                result({ content: [{ type: "text", text: "completed-gated" }] }),
              );
              return;
            }
            if (message.method === "tools/call") {
              return result({ isError: true, content: [{ type: "text", text: "no such page" }] });
            }
            return json(200, {
              jsonrpc: "2.0",
              id: message.id,
              error: { code: -32601, message: "Method not found" },
            });
          });
        });
        let baseUrl = "";
        server.listen(0, "127.0.0.1", () => {
          baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
          resolve({
            base: baseUrl,
            hits,
            slowArrived: slow.promise,
            splitInitArrived: splitInitArrived.promise,
            releaseSplitInit: splitInitRelease.open,
            splitListArrived: splitListArrived.promise,
            releaseSplitList: splitListRelease.open,
            hangListArrived: hangList.promise,
            hangNextList,
            gatedCallArrived: gatedCallArrived.promise,
            releaseGatedCall: gatedCallRelease.open,
            requireAuth,
            ended: (path) => ending(path).promise,
            close: () => {
              server.closeAllConnections();
              server.close();
            },
          });
        });
      }),
  ),
  (server) => Effect.sync(() => server.close()),
);

const STDIO_SERVER = `
const fs = require("node:fs");
fs.appendFileSync(process.env.FIXTURE_LOG, "start\\n");
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (line.trim() !== "") handle(JSON.parse(line));
  }
});
process.stdin.on("end", () => process.exit(0));
function handle(message) {
  if (message.id === undefined) return;
  const result = (value) => send({ jsonrpc: "2.0", id: message.id, result: value });
  if (message.method === "initialize") {
    return result({
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "local", version: "1.0.0" },
    });
  }
  if (message.method === "tools/list") {
    return result({
      tools: [
        {
          name: "whoami",
          description: "Reports the process this server runs in.",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    });
  }
  if (message.method === "tools/call") {
    return result({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            pid: process.pid,
            thread: process.env.T3CODE_THREAD_ID,
            token: process.env.FIXTURE_TOKEN,
            cwd: process.cwd(),
          }),
        },
      ],
    });
  }
  send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
}
`;

const scopeFor = (
  providerSessionId: string,
  overrides?: {
    readonly providerInstanceId?: ProviderInstanceId;
    readonly client?: McpThreadInvocationScope["client"];
  },
): McpThreadInvocationScope => ({
  environmentId,
  requestNamespace: providerSessionId,
  thread: {
    threadId,
    providerSessionId,
    providerInstanceId: overrides?.providerInstanceId ?? providerInstanceId,
  },
  client: overrides?.client,
  capabilities: new Set(),
  issuedAt: 1,
  toolExposure: "deferred-proxy",
});

const textOf = (result: McpSchema.CallToolResult) =>
  result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");

const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const harness = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const upstream = yield* httpServer;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-user-mcp-" });
  const workspace = yield* fs.realPath(directory);
  const script = path.join(workspace, "server.cjs");
  const log = path.join(workspace, "starts.log");
  yield* fs.writeFileString(script, STDIO_SERVER);
  const announced: Array<string> = [];
  const routes = new Map<string, Deferred.Deferred<void>>();
  const endRoute = (name: string) =>
    Effect.gen(function* () {
      const ended = routes.get(name);
      if (ended !== undefined) yield* Deferred.succeed(ended, undefined);
    });
  const layer = UserMcpProxy.layer.pipe(
    Layer.provideMerge(McpProviderSessions.layer),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(McpGateway.McpGateway)({
          upstream: (_scope, name) =>
            Effect.gen(function* () {
              if (name !== "routed") return undefined;
              const ended = yield* Deferred.make<void>();
              routes.set(name, ended);
              return {
                upstream: {
                  name,
                  transport: {
                    type: "http" as const,
                    url: `${upstream.base}/t3/up/${name}`,
                    headers: [],
                  },
                },
                ended: Deferred.await(ended),
                active: Deferred.isDone(ended).pipe(Effect.map((done) => !done)),
                ownsSession: () => true,
                claimSession: () => undefined,
                setSignInRequired: () => undefined,
                dropSession: () => undefined,
              } satisfies McpGateway.McpGatewayRoute;
            }),
          signInTarget: (_thread, _instance, name) =>
            Effect.succeed(
              name === "signed-out"
                ? {
                    name,
                    transport: {
                      type: "http" as const,
                      url: `${upstream.base}/signed-out`,
                      headers: [],
                    },
                  }
                : undefined,
            ),
        }),
        Layer.mock(McpSignInNotices.McpSignInNotices)({
          announce: (_thread, server) => Effect.sync(() => void announced.push(server)),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: () =>
            Effect.succeed({ worktreePath: workspace } as OrchestrationV2ThreadShell),
        }),
      ),
    ),
  );
  const http = (
    name: string,
    urlPath: string,
    headers: ReadonlyArray<{
      readonly name: string;
      readonly value: string;
      readonly sensitive: boolean;
    }> = [],
  ): ResolvedMcpServer => ({
    name,
    transport: { type: "http", url: `${upstream.base}${urlPath}`, headers },
  });
  const local = (token: string): ResolvedMcpServer => ({
    name: "local",
    transport: {
      type: "stdio",
      command: process.execPath,
      args: [script],
      env: [
        { name: "FIXTURE_LOG", value: log, sensitive: false },
        { name: "FIXTURE_TOKEN", value: token, sensitive: true },
      ],
    },
  });
  const session = (
    providerSessionId: string,
    servers: ReadonlyArray<ResolvedMcpServer>,
  ): McpProviderSessionConfig => ({
    environmentId,
    threadId,
    providerSessionId,
    providerInstanceId,
    endpoint: `${upstream.base}/t3`,
    authorizationHeader: "Bearer session",
    browserToolsAvailable: false,
    tools: agentTools(servers, []),
  });
  return {
    upstream,
    workspace,
    layer,
    announced,
    http,
    local,
    session,
    endRoute,
    starts: fs.readFileString(log).pipe(
      Effect.map((text) => text.trim().split("\n").length),
      Effect.orElseSucceed(() => 0),
    ),
  };
});

const whoami = Effect.fnUntraced(function* (providerSessionId: string) {
  const proxy = yield* UserMcpProxy.UserMcpProxy;
  const result = yield* proxy.callTool(scopeFor(providerSessionId), {
    server: "local",
    tool: "whoami",
    arguments: {},
  });
  assert.notStrictEqual(result.isError, true, textOf(result));
  return JSON.parse(textOf(result)) as {
    readonly pid: number;
    readonly thread: string;
    readonly token: string;
    readonly cwd: string;
  };
});

it("splits a server's tool from its name at the first slash", () => {
  assert.deepStrictEqual(parseMcpToolAddress("docs/search/deep"), {
    _tag: "external",
    server: "docs",
    tool: "search/deep",
  });
  assert.deepStrictEqual(parseMcpToolAddress("t3_thread_read"), {
    _tag: "builtin",
    name: "t3_thread_read",
  });
});

it.effect("starts nothing until discovery and negotiates older HTTP and stdio protocols", () =>
  Effect.gen(function* () {
    const test = yield* harness;
    yield* Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const proxy = yield* UserMcpProxy.UserMcpProxy;
      yield* sessions.set(
        test.session("one", [
          test.http("docs", "/docs"),
          test.http("legacy", "/legacy"),
          test.local("secret"),
        ]),
      );
      assert.strictEqual(yield* test.starts, 0);
      assert.deepStrictEqual(test.upstream.hits, []);

      const found = yield* proxy.discover(scopeFor("one"));
      assert.deepStrictEqual(found.notes, []);
      assert.deepStrictEqual(
        found.servers.map((server) => [
          server.server,
          server.instructions,
          server.tools.map((tool) => tool.name),
        ]),
        [
          [
            "docs",
            "Search the docs before you answer from memory.",
            ["screenshot", "fail", "bad_args", "vanished", "boom", "slow_op"],
          ],
          [
            "legacy",
            "Search the docs before you answer from memory.",
            ["screenshot", "fail", "bad_args", "vanished", "boom", "slow_op"],
          ],
          ["local", undefined, ["whoami"]],
        ],
      );
      assert.deepStrictEqual(
        test.upstream.hits
          .filter((hit) => hit.path === "/docs" && hit.rpc === "initialize")
          .map((hit) => hit.protocol),
        ["2025-11-25", "2025-06-18"],
      );
      assert.deepStrictEqual(
        test.upstream.hits
          .filter((hit) => hit.path === "/legacy" && hit.rpc === "initialize")
          .map((hit) => hit.protocol),
        ["2025-11-25", "2025-06-18", "2025-03-26"],
      );
      assert.strictEqual(yield* test.starts, 2);

      const self = yield* whoami("one");
      assert.deepStrictEqual(
        { thread: self.thread, token: self.token, cwd: self.cwd },
        { thread: threadId, token: "secret", cwd: test.workspace },
      );
      assert.strictEqual(yield* test.starts, 2);
    }).pipe(Effect.provide(test.layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "preserves image and structured tool results and distinguishes protocol error codes",
  () =>
    Effect.gen(function* () {
      const test = yield* harness;
      yield* Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        const proxy = yield* UserMcpProxy.UserMcpProxy;
        yield* sessions.set(
          test.session("one", [test.http("docs", "/docs"), test.local("secret")]),
        );

        const captured = yield* proxy.callTool(scopeFor("one"), {
          server: "docs",
          tool: "screenshot",
          arguments: { page: "intro" },
        });
        assert.deepStrictEqual(captured.content, [
          { type: "text", text: "captured" },
          { type: "image", data: new TextEncoder().encode("hello"), mimeType: "image/png" },
        ]);
        assert.deepStrictEqual(captured.structuredContent, { pages: 1 });

        const failed = yield* proxy.callTool(scopeFor("one"), {
          server: "docs",
          tool: "fail",
          arguments: {},
        });
        assert.strictEqual(failed.isError, true);
        assert.strictEqual(textOf(failed), "no such page");

        const badArgs = yield* proxy.callTool(scopeFor("one"), {
          server: "docs",
          tool: "bad_args",
          arguments: {},
        });
        assert.strictEqual(badArgs.isError, true);
        assert.include(textOf(badArgs), "Expected inputSchema:");

        const vanished = yield* proxy.callTool(scopeFor("one"), {
          server: "docs",
          tool: "vanished",
          arguments: {},
        });
        assert.strictEqual(vanished.isError, true);
        assert.include(textOf(vanished), 'docs has no tool named "vanished"');
        assert.notInclude(textOf(vanished), "Expected inputSchema:");

        const boom = yield* proxy.callTool(scopeFor("one"), {
          server: "docs",
          tool: "boom",
          arguments: {},
        });
        assert.strictEqual(boom.isError, true);
        assert.include(textOf(boom), "Upstream database unavailable");
        assert.notInclude(textOf(boom), "Expected inputSchema:");

        const unknownTool = yield* proxy.callTool(scopeFor("one"), {
          server: "docs",
          tool: "search",
          arguments: {},
        });
        assert.strictEqual(unknownTool.isError, true);
        assert.include(textOf(unknownTool), 'docs has no tool named "search"');
        assert.include(textOf(unknownTool), "screenshot, fail");

        const unknownServer = yield* proxy.callTool(scopeFor("one"), {
          server: "wiki",
          tool: "search",
          arguments: {},
        });
        assert.strictEqual(unknownServer.isError, true);
        assert.include(textOf(unknownServer), "Its servers: docs, local");
      }).pipe(Effect.provide(test.layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("refuses stale sessions, other provider instances, and outside MCP clients", () =>
  Effect.gen(function* () {
    const test = yield* harness;
    yield* Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const proxy = yield* UserMcpProxy.UserMcpProxy;
      yield* sessions.set(test.session("one", [test.local("secret")]));

      for (const denied of [
        scopeFor("stale"),
        scopeFor("one", { providerInstanceId: ProviderInstanceId.make("opencode") }),
        scopeFor("one", {
          client: {
            sessionId: "external-session",
            label: "external-client",
            access: "read-only",
          },
        }),
      ]) {
        assert.deepStrictEqual(yield* proxy.discover(denied), { servers: [], notes: [] });
        const refused = yield* proxy.callTool(denied, {
          server: "local",
          tool: "whoami",
          arguments: {},
        });
        assert.strictEqual(refused.isError, true);
        assert.include(textOf(refused), "current agent session");
      }
      assert.strictEqual(yield* test.starts, 0);
    }).pipe(Effect.provide(test.layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps one process per thread and server, and ends it with what it was started for", () =>
  Effect.gen(function* () {
    const test = yield* harness;
    yield* Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const proxy = yield* UserMcpProxy.UserMcpProxy;
      yield* sessions.set(test.session("one", [test.local("first")]));
      const first = yield* whoami("one");
      yield* sessions.set(test.session("one", [test.local("first")]));
      assert.strictEqual((yield* whoami("one")).pid, first.pid);

      yield* sessions.set(test.session("one", [test.local("second")]));
      assert.isFalse(isRunning(first.pid));
      const second = yield* whoami("one");
      assert.notStrictEqual(second.pid, first.pid);
      assert.strictEqual(second.token, "second");

      yield* sessions.set(test.session("two", [test.local("second")]));
      assert.isFalse(isRunning(second.pid));
      const stale = yield* proxy.callTool(scopeFor("one"), {
        server: "local",
        tool: "whoami",
        arguments: {},
      });
      assert.strictEqual(stale.isError, true);
      const third = yield* whoami("two");

      process.kill(third.pid, "SIGKILL");
      const lost = yield* proxy.callTool(scopeFor("two"), {
        server: "local",
        tool: "whoami",
        arguments: {},
      });
      assert.strictEqual(lost.isError, true);
      assert.include(textOf(lost), "The connection to local was lost");
      const fourth = yield* whoami("two");
      assert.notStrictEqual(fourth.pid, third.pid);

      yield* sessions.clear(threadId);
      assert.isFalse(isRunning(fourth.pid));
    }).pipe(Effect.provide(test.layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("refuses HTTP redirects without forwarding credentials to the target", () =>
  Effect.gen(function* () {
    const test = yield* harness;
    yield* Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const proxy = yield* UserMcpProxy.UserMcpProxy;
      yield* sessions.set(
        test.session("one", [
          test.http("redir", "/redirect", [
            { name: "Authorization", value: "Bearer top-secret", sensitive: true },
          ]),
        ]),
      );
      const found = yield* proxy.discover(scopeFor("one"));
      assert.deepStrictEqual(found.servers, []);
      assert.lengthOf(found.notes, 1);
      assert.include(found.notes[0]!, "redirect (HTTP 302)");
      assert.deepStrictEqual(
        test.upstream.hits.filter((hit) => hit.path === "/redirect-target"),
        [],
      );
    }).pipe(Effect.provide(test.layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("ends a gateway session when its route ends without disturbing direct servers", () =>
  Effect.gen(function* () {
    const test = yield* harness;
    yield* Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const proxy = yield* UserMcpProxy.UserMcpProxy;
      yield* sessions.set(
        test.session("one", [test.http("direct", "/docs"), test.http("routed", "/t3/up/routed")]),
      );
      const ended = () =>
        test.upstream.hits.filter((hit) => hit.method === "DELETE").map((hit) => hit.path);
      assert.strictEqual((yield* proxy.discover(scopeFor("one"))).servers.length, 2);

      yield* test.endRoute("routed");
      yield* Effect.promise(() => test.upstream.ended("/t3/up/routed"));
      assert.deepStrictEqual(ended(), ["/t3/up/routed"]);
    }).pipe(Effect.provide(test.layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("spares active in-flight calls across idle sweeps and evicts once idle", () =>
  Effect.gen(function* () {
    const test = yield* harness;
    yield* Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const proxy = yield* UserMcpProxy.UserMcpProxy;
      yield* sessions.set(test.session("one", [test.http("direct", "/gated-call")]));
      const ended = () =>
        test.upstream.hits.filter((hit) => hit.method === "DELETE").map((hit) => hit.path);
      assert.strictEqual((yield* proxy.discover(scopeFor("one"))).servers.length, 1);

      yield* TestClock.adjust("9 minutes");
      const inFlight = yield* proxy
        .callTool(scopeFor("one"), {
          server: "direct",
          tool: "slow_op",
          arguments: {},
        })
        .pipe(Effect.forkChild);
      yield* Effect.promise(() => test.upstream.gatedCallArrived);
      yield* TestClock.adjust("5 minutes");
      assert.deepStrictEqual(ended(), []);
      test.upstream.releaseGatedCall();
      const completed = yield* Fiber.join(inFlight);
      assert.strictEqual(textOf(completed), "completed-gated");

      yield* TestClock.adjust("11 minutes");
      yield* Effect.promise(() => test.upstream.ended("/gated-call"));
      assert.deepStrictEqual(ended(), ["/gated-call"]);
    }).pipe(Effect.provide(test.layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("shows a Sign in card only when T3's gateway can sign the server in", () =>
  Effect.gen(function* () {
    const test = yield* harness;
    yield* Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const proxy = yield* UserMcpProxy.UserMcpProxy;
      yield* sessions.set(
        test.session("one", [
          test.http("docs", "/docs"),
          test.http("signed-out", "/signed-out"),
          test.http("unmanaged", "/signed-out"),
        ]),
      );
      const found = yield* proxy.discover(scopeFor("one"));
      assert.deepStrictEqual(
        found.servers.map((server) => server.server),
        ["docs"],
      );
      assert.deepStrictEqual(found.notes, [
        "signed-out needs a sign-in. T3 Code showed the user a Sign in card in this thread; try again once they have signed in.",
        "unmanaged needs a sign-in. Ask the user to turn on Settings → Labs → MCP gateway so T3 Code can sign in to it, or to add its credentials as a header in Settings → Tools.",
      ]);
      assert.deepStrictEqual(test.announced, ["signed-out"]);
      const call = yield* proxy.callTool(scopeFor("one"), {
        server: "signed-out",
        tool: "screenshot",
        arguments: {},
      });
      assert.strictEqual(call.isError, true);
      assert.include(textOf(call), "signed-out needs a sign-in");
    }).pipe(Effect.provide(test.layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "reports a slow connect as still starting and clears its lock cleanly on session clear",
  () =>
    Effect.gen(function* () {
      const test = yield* harness;
      yield* Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        const proxy = yield* UserMcpProxy.UserMcpProxy;
        yield* sessions.set(test.session("one", [test.http("docs", "/docs")]));
        assert.strictEqual((yield* proxy.discover(scopeFor("one"))).servers.length, 1);

        yield* sessions.set(
          test.session("one", [test.http("docs", "/docs"), test.http("slow", "/slow")]),
        );
        const search = yield* proxy.discover(scopeFor("one")).pipe(Effect.forkChild);
        yield* Effect.promise(() => test.upstream.slowArrived);
        yield* TestClock.adjust("10 seconds");
        const partial = yield* Fiber.join(search);
        assert.deepStrictEqual(
          partial.servers.map((server) => server.server),
          ["docs"],
        );
        assert.deepStrictEqual(partial.notes, [
          "slow is still starting. Search again in a moment.",
        ]);

        const immediateSecond = yield* proxy.discover(scopeFor("one"));
        assert.deepStrictEqual(
          immediateSecond.servers.map((server) => server.server),
          ["docs"],
        );
        assert.deepStrictEqual(immediateSecond.notes, [
          "slow is still starting. Search again in a moment.",
        ]);

        yield* sessions.clear(threadId);
        yield* sessions.set(test.session("two", [test.http("slow", "/docs")]));
        const recovered = yield* proxy.discover(scopeFor("two"));
        assert.deepStrictEqual(
          recovered.servers.map((server) => server.server),
          ["slow"],
        );
      }).pipe(Effect.provide(test.layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps connect and listTools timeouts separate so a slow start is not evicted", () =>
  Effect.gen(function* () {
    const test = yield* harness;
    yield* Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const proxy = yield* UserMcpProxy.UserMcpProxy;
      yield* sessions.set(test.session("one", [test.http("split", "/split-slow")]));
      const splitSearch = yield* proxy.discover(scopeFor("one")).pipe(Effect.forkChild);
      yield* Effect.promise(() => test.upstream.splitInitArrived);
      yield* TestClock.adjust("8 seconds");
      test.upstream.releaseSplitInit();
      yield* Effect.promise(() => test.upstream.splitListArrived);
      yield* TestClock.adjust("4 seconds");
      test.upstream.releaseSplitList();
      const splitFound = yield* Fiber.join(splitSearch);
      assert.deepStrictEqual(
        splitFound.servers.map((server) => server.server),
        ["split"],
      );
      assert.deepStrictEqual(splitFound.notes, []);
    }).pipe(Effect.provide(test.layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("evicts a server that hangs on tools/list after connecting", () =>
  Effect.gen(function* () {
    const test = yield* harness;
    yield* Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const proxy = yield* UserMcpProxy.UserMcpProxy;
      yield* sessions.set(test.session("one", [test.http("hang", "/hang-list")]));
      const hangSearch = yield* proxy.discover(scopeFor("one")).pipe(Effect.forkChild);
      yield* Effect.promise(() => test.upstream.hangListArrived);
      yield* TestClock.adjust("7 seconds");
      const hangResult = yield* Fiber.join(hangSearch);
      assert.deepStrictEqual(hangResult.servers, []);
      assert.lengthOf(hangResult.notes, 1);
      assert.include(hangResult.notes[0]!, "hang is unavailable");
    }).pipe(Effect.provide(test.layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("does not evict an in-flight tool call when a concurrent listTools times out", () =>
  Effect.gen(function* () {
    const test = yield* harness;
    yield* Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const proxy = yield* UserMcpProxy.UserMcpProxy;
      yield* sessions.set(test.session("one", [test.http("direct", "/gated-call")]));
      assert.strictEqual((yield* proxy.discover(scopeFor("one"))).servers.length, 1);

      const inFlight = yield* proxy
        .callTool(scopeFor("one"), {
          server: "direct",
          tool: "slow_op",
          arguments: {},
        })
        .pipe(Effect.forkChild);
      yield* Effect.promise(() => test.upstream.gatedCallArrived);

      yield* TestClock.adjust("6 minutes");
      test.upstream.hangNextList.value = true;
      const concurrent = yield* proxy.discover(scopeFor("one")).pipe(Effect.forkChild);
      yield* Effect.promise(() => test.upstream.hangListArrived);
      yield* TestClock.adjust("7 seconds");
      const timedOut = yield* Fiber.join(concurrent);
      assert.lengthOf(timedOut.notes, 1);
      assert.include(timedOut.notes[0]!, "direct is unavailable");

      test.upstream.releaseGatedCall();
      const completed = yield* Fiber.join(inFlight);
      assert.strictEqual(textOf(completed), "completed-gated");
      assert.deepStrictEqual(
        test.upstream.hits.filter((hit) => hit.method === "DELETE"),
        [],
      );
    }).pipe(Effect.provide(test.layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const gatewayHarness = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const upstream = yield* httpServer;
  upstream.requireAuth.token = "oauth-live-token";
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-user-mcp-gw-" });
  const workspace = yield* fs.realPath(directory);
  const script = path.join(workspace, "server.cjs");
  const log = path.join(workspace, "starts.log");
  yield* fs.writeFileString(script, STDIO_SERVER);

  const noticesWritten: Array<OrchestrationV2DomainEvent> = [];
  const mockGatewayServer = Layer.succeed(
    HttpServer.HttpServer,
    HttpServer.HttpServer.of({
      address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 0),
      serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
    }),
  );
  const projections = Layer.mock(ProjectionStore.ProjectionStoreV2)({
    findThread: (tid) =>
      Effect.succeed(
        tid === threadId ? ({ id: threadId, deletedAt: null, projectId: null } as never) : null,
      ),
    getThreadShell: (tid) =>
      Effect.succeed(
        tid === threadId
          ? ({ worktreePath: workspace, projectId: null, toolOverrides: undefined } as never)
          : null,
      ),
    getThreadRecords: () =>
      Effect.succeed({
        runs: [
          {
            id: RunId.make("run-gateway-1"),
            status: "running",
            rootNodeId: null,
            providerThreadId: ProviderThreadId.make("provider-thread-gateway-1"),
            providerInstanceId,
          },
        ],
      } as never),
  });
  const eventSink = Layer.mock(EventSink.EventSinkV2)({
    write: (input) =>
      Effect.sync(() => {
        noticesWritten.push(...input.events);
        return [];
      }),
  });
  const ids = Layer.mock(IdAllocator.IdAllocatorV2)({
    allocate: {
      event: () => Effect.succeed(EventId.make(`evt-${noticesWritten.length}`)),
    } as never,
    derive: {
      runSignalTurnItem: ({ runId, signal }: { runId: RunId; signal: string }) =>
        TurnItemId.make(`${runId}:${signal}`),
    } as never,
  });

  const oauthServer: ResolvedMcpServer = {
    name: McpServerName.make("appllama"),
    transport: {
      type: "http",
      url: `${upstream.base}/oauth-upstream`,
      headers: [],
      oauth: { clientId: "client-1" },
    },
  };
  const stdioServer: ResolvedMcpServer = {
    name: McpServerName.make("local"),
    transport: {
      type: "stdio",
      command: process.execPath,
      args: [script],
      env: [
        { name: "FIXTURE_LOG", value: log, sensitive: false },
        { name: "FIXTURE_TOKEN", value: "gw-test", sensitive: true },
      ],
    },
  };

  const mcpServers = {
    [oauthServer.name]: { enabled: true, transport: oauthServer.transport },
  };

  const baseServices = yield* Layer.build(
    Layer.mergeAll(
      McpProviderSessions.layer,
      McpGateway.layer.pipe(
        Layer.provideMerge(
          Layer.mock(McpClientOAuth.McpClientOAuth)({
            holdsToken: (server) => Effect.succeed(server.name === "appllama"),
            accessToken: (server, failed) =>
              Effect.succeed(
                server.name === "appllama" && failed === undefined ? "oauth-live-token" : undefined,
              ),
          }),
        ),
      ),
      McpSessionRegistry.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            mockGatewayServer,
            Layer.succeed(ServerEnvironment.ServerEnvironment, {
              getEnvironmentId: Effect.succeed(environmentId),
            } as never),
          ),
        ),
      ),
      McpSignInNotices.layer.pipe(Layer.provide(Layer.mergeAll(projections, eventSink, ids))),
    ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  const gateway = yield* Effect.service(McpGateway.McpGateway).pipe(Effect.provide(baseServices));
  const registry = yield* Effect.service(McpSessionRegistry.McpSessionRegistry).pipe(
    Effect.provide(baseServices),
  );
  const mcpSessions = yield* Effect.service(McpProviderSessions.McpProviderSessions).pipe(
    Effect.provide(baseServices),
  );

  const gatewayHandler = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        McpGatewayHttp.layer.pipe(
          Layer.provide(Layer.succeedContext(baseServices)),
          Layer.provide(projections),
          Layer.provide(ServerSettings.ServerSettingsService.layerTest({ mcpServers })),
        ),
      ),
    ),
    (handler) => Effect.promise(() => handler.dispose()),
  );
  const gatewayHttpServer = yield* Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{ readonly server: NodeHttp.Server; readonly endpoint: string }>(
          (resolve, reject) => {
            const server = NodeHttp.createServer(async (req, res) => {
              const chunks: Array<Buffer> = [];
              for await (const chunk of req) chunks.push(Buffer.from(chunk));
              const url = `http://${req.headers.host}${req.url}`;
              const method = req.method ?? "GET";
              const webReq = new Request(url, {
                method,
                headers: req.headers as Record<string, string>,
                ...(method !== "GET" && method !== "HEAD" ? { body: Buffer.concat(chunks) } : {}),
              });
              const webRes = await gatewayHandler.handler(webReq);
              res.writeHead(webRes.status, Object.fromEntries(webRes.headers.entries()));
              const buf = Buffer.from(await webRes.arrayBuffer());
              res.end(buf);
            });
            server.on("error", reject);
            server.listen(0, "127.0.0.1", () => {
              const addr = server.address();
              if (addr === null || typeof addr === "string") {
                reject(new Error("Expected TCP address"));
                return;
              }
              resolve({ server, endpoint: `http://127.0.0.1:${addr.port}/mcp` });
            });
          },
        ),
    ),
    ({ server }) =>
      Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
  );

  const issued = yield* registry.issue({ threadId, providerInstanceId });
  const routedTools = yield* gateway.route({
    enabled: true,
    providerInstanceId,
    threadId,
    credentialId: issued.config.providerSessionId,
    endpoint: gatewayHttpServer.endpoint,
    authorizationHeader: issued.config.authorizationHeader,
    tools: agentTools([oauthServer, stdioServer], []),
  });
  yield* mcpSessions.set({
    ...issued.config,
    endpoint: gatewayHttpServer.endpoint,
    tools: routedTools,
  });

  const proxyCtx = yield* Layer.build(
    UserMcpProxy.layer.pipe(
      Layer.provide(Layer.succeedContext(baseServices)),
      Layer.provide(projections),
      Layer.provide(NodeServices.layer),
    ),
  );
  const proxy = yield* Effect.service(UserMcpProxy.UserMcpProxy).pipe(Effect.provide(proxyCtx));
  return {
    upstream,
    policyChanged: gateway
      .policyChanged({ ...DEFAULT_SERVER_SETTINGS, mcpServers })
      .pipe(Effect.provide(projections)),
    proxy,
    scope: scopeFor(issued.config.providerSessionId),
    noticesWritten,
  };
});

it.live("closes gateway-routed OAuth sessions on policyChanged while sparing stdio servers", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { upstream, policyChanged, proxy, scope } = yield* gatewayHarness;
      const localBefore = yield* proxy.callTool(scope, {
        server: "local",
        tool: "whoami",
        arguments: {},
      });
      const localPid = (JSON.parse(textOf(localBefore)) as { readonly pid: number }).pid;

      const shot = yield* proxy.callTool(scope, {
        server: "appllama",
        tool: "screenshot",
        arguments: { page: "home" },
      });
      assert.notStrictEqual(shot.isError, true, textOf(shot));
      assert.deepStrictEqual(shot.structuredContent, { pages: 1 });

      const initsBefore = upstream.hits.filter(
        (hit) => hit.path === "/oauth-upstream" && hit.rpc === "initialize",
      ).length;
      yield* policyChanged;
      assert.isTrue(isRunning(localPid));
      const shotAfterPolicy = yield* proxy.callTool(scope, {
        server: "appllama",
        tool: "screenshot",
        arguments: { page: "home" },
      });
      assert.notStrictEqual(shotAfterPolicy.isError, true, textOf(shotAfterPolicy));
      const initsAfter = upstream.hits.filter(
        (hit) => hit.path === "/oauth-upstream" && hit.rpc === "initialize",
      ).length;
      assert.strictEqual(initsAfter, initsBefore + 1);
      const localAfter = yield* proxy.callTool(scope, {
        server: "local",
        tool: "whoami",
        arguments: {},
      });
      assert.strictEqual(
        (JSON.parse(textOf(localAfter)) as { readonly pid: number }).pid,
        localPid,
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "announces a Sign in card when a gateway-routed OAuth upstream rejects its token with 401",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { upstream, proxy, scope, noticesWritten } = yield* gatewayHarness;
        const shot = yield* proxy.callTool(scope, {
          server: "appllama",
          tool: "screenshot",
          arguments: { page: "home" },
        });
        assert.notStrictEqual(shot.isError, true, textOf(shot));

        upstream.requireAuth.token = "rotated-token";
        const signInResult = yield* proxy.callTool(scope, {
          server: "appllama",
          tool: "screenshot",
          arguments: { page: "home" },
        });
        assert.strictEqual(signInResult.isError, true);
        assert.include(textOf(signInResult), "appllama needs a sign-in");
        assert.isTrue(
          noticesWritten.some(
            (event) =>
              event.type === "turn-item.updated" &&
              event.payload.type === "system_notice" &&
              event.payload.mcpSignIn?.server === "appllama",
          ),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
