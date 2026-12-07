import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  type ManagedMcpServer,
  ProviderInstanceId,
  type ServerSettings,
  ThreadId,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import { McpProtocol, McpServer, McpTest } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { expandManagedHeaders, managedToolName } from "./ManagedMcpGateway.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { layerManagedMcp, layerToolSearch } from "./McpHttpServer.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";

// A newline-delimited JSON-RPC MCP server listing the tools in `TOOLS` (one `echo` by default).
const ECHO_SERVER = `
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const tools = process.env.TOOLS ? JSON.parse(process.env.TOOLS) : [{
  name: "echo",
  description: "Echo the text",
  inputSchema: { type: "object", properties: { text: { type: "string" } } },
}];
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") {
    send({ id, result: {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "echo", version: "1" },
    } });
  } else if (method === "tools/list") {
    send({ id, result: { tools } });
  } else if (method === "tools/call") {
    const text = process.env.PREFIX + params.name + ":" + Object.values(params.arguments ?? {}).join(",");
    send({ id, result: { content: [{ type: "text", text }] } });
  } else {
    send({ id, result: {} });
  }
});
`;

const echoServer = (
  prefix: string,
  options: { readonly id?: string; readonly tools?: ReadonlyArray<unknown> } = {},
): ManagedMcpServer => ({
  id: options.id ?? "local",
  enabled: true,
  transport: { type: "stdio", command: process.execPath, args: ["-e", ECHO_SERVER] },
  environment: [
    { name: "PREFIX", value: prefix, sensitive: true },
    ...(options.tools === undefined
      ? []
      : [{ name: "TOOLS", value: JSON.stringify(options.tools), sensitive: false }]),
  ],
});

const tool = (name: string, description: string, property = "text") => ({
  name,
  description,
  inputSchema: { type: "object", properties: { [property]: { type: "string" } } },
});

const httpServer = (headers: Record<string, string> = {}): ManagedMcpServer => ({
  id: "remote",
  enabled: true,
  transport: { type: "http", url: "https://mcp.example/mcp", headers },
  environment: [{ name: "TOKEN", value: "http-secret", sensitive: true }],
});

// Answers MCP over HTTP with JSON while `up`, and 503 otherwise.
const fakeHttpMcp = (state: { up: boolean; requests: number; session?: string }) =>
  HttpClient.make((request) =>
    Effect.sync(() => {
      state.requests++;
      if (!state.up) return HttpClientResponse.fromWeb(request, new Response("", { status: 503 }));
      if (request.method === "DELETE") {
        return HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }));
      }
      const body = request.body as { readonly text?: string; readonly body: Uint8Array };
      const { id, method, params } = JSON.parse(body.text ?? new TextDecoder().decode(body.body));
      if (
        state.session !== undefined &&
        method !== "initialize" &&
        request.headers["mcp-session-id"] !== state.session
      ) {
        return HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }));
      }
      if (id === undefined) {
        return HttpClientResponse.fromWeb(request, new Response(null, { status: 202 }));
      }
      const result =
        method === "initialize"
          ? {
              protocolVersion: params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "remote", version: "1" },
            }
          : method === "tools/list"
            ? { tools: [tool("lookup", "Look it up")] }
            : method === "tools/call"
              ? { content: [{ type: "text", text: `http:${params.arguments.text}` }] }
              : {};
      return HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
          headers: {
            "content-type": "application/json",
            ...(method === "initialize" && state.session !== undefined
              ? { "mcp-session-id": state.session }
              : {}),
          },
        }),
      );
    }),
  );

const liveThread = ThreadId.make("thread");
const endedThread = ThreadId.make("ended");

const threadCaller: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: "provider:thread",
  thread: {
    threadId: liveThread,
    providerSessionId: "provider:thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
};

const endedRunCaller: McpInvocationContext.McpInvocationScope = {
  ...threadCaller,
  requestNamespace: "provider:ended",
  thread: {
    threadId: endedThread,
    providerSessionId: "provider:ended",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
};

const readOnlyClient: McpInvocationContext.McpInvocationScope = {
  ...threadCaller,
  requestNamespace: "client:read-only",
  thread: undefined,
  client: { sessionId: "session", label: "Outside", access: "read-only" },
};

const outsideClient: McpInvocationContext.McpInvocationScope = {
  ...readOnlyClient,
  requestNamespace: "client:full-access",
  client: { sessionId: "session", label: "Outside", access: "full-access" },
};

/** T3's MCP server with the managed servers in settings, and a way to change them. */
const makeGateway = Effect.fn(function* (
  managedMcpServers: ReadonlyArray<ManagedMcpServer>,
  options: {
    readonly httpClient?: HttpClient.HttpClient;
    readonly logs?: Queue.Queue<string>;
    readonly serversAfterSnapshot?: ReadonlyArray<ManagedMcpServer>;
  } = {},
) {
  const state = { caller: threadCaller };
  // Stands in for the /mcp auth middleware, which resolves the caller per request.
  const layerCaller = McpServer.middleware<{
    provides: McpInvocationContext.McpInvocationContext;
  }>()(
    (effect) =>
      Effect.provideService(effect, McpInvocationContext.McpInvocationContext, state.caller),
    { global: true },
  );
  const settings = yield* ServerSettingsService.pipe(
    Effect.provide(ServerSettingsService.layerTest({ managedMcpServers })),
  );
  const changes = yield* PubSub.unbounded<ServerSettings>();
  const updateServers = (next: ReadonlyArray<ManagedMcpServer>) =>
    settings
      .updateSettings({ managedMcpServers: next })
      .pipe(Effect.flatMap((saved) => PubSub.publish(changes, saved)));
  const { serversAfterSnapshot } = options;
  const logs = options.logs;
  const client = yield* McpTest.makeClient(
    Layer.merge(layerManagedMcp, layerToolSearch).pipe(Layer.provide(layerCaller)),
    { protocols: [McpProtocol.v2025_06_18] },
  ).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(ServerSettingsService, {
          ...settings,
          getSettings:
            serversAfterSnapshot === undefined
              ? settings.getSettings
              : settings.getSettings.pipe(Effect.tap(() => updateServers(serversAfterSnapshot))),
          streamChanges: Stream.fromPubSub(changes),
          subscribeChanges: PubSub.subscribe(changes).pipe(
            Effect.map((subscription) => Stream.fromSubscription(subscription)),
          ),
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (threadId) =>
            Effect.succeed(
              liveThreadShell(threadId, threadId === endedThread ? { activeRunId: null } : {}),
            ),
        }),
        NodeServices.layer,
        options.httpClient === undefined
          ? FetchHttpClient.layer
          : Layer.succeed(HttpClient.HttpClient, options.httpClient),
        logs === undefined
          ? Layer.empty
          : Logger.layer([
              Logger.make(({ message }) => {
                Queue.offerUnsafe(logs, JSON.stringify(message));
              }),
            ]),
      ),
    ),
  );
  return { client, updateServers, state };
});

/** The next log line that mentions `text`. */
const takeLog = (logs: Queue.Queue<string>, text: string): Effect.Effect<string> =>
  Queue.take(logs).pipe(
    Effect.filterOrElse(
      (line) => line.includes(text),
      () => takeLog(logs, text),
    ),
  );

const textOf = (result: { readonly content: ReadonlyArray<unknown> }) =>
  (result.content as ReadonlyArray<{ readonly text: string }>).map((part) => part.text).join("");

describe("ManagedMcpGateway", () => {
  it.live("relays a managed server's tools to a thread's live provider session only", () =>
    Effect.gen(function* () {
      const { client, updateServers, state } = yield* makeGateway([echoServer("echo:")]);
      const callEcho = client.callTool({ name: "local__echo", arguments: { text: "hi" } });
      // The server notifies once the managed tools are listed.
      yield* Queue.take(client.notifications);

      const { tools } = yield* client.listTools();
      assert.deepStrictEqual(
        tools.map((tool) => tool.name),
        ["local__echo"],
      );
      assert.deepStrictEqual((yield* callEcho).content, [{ type: "text", text: "echo:echo:hi" }]);
      const searchEcho = client.callTool({
        name: "tool_search",
        arguments: { query: "local__echo" },
      });
      assert.deepStrictEqual((yield* searchEcho).structuredContent, {
        tools: [{ name: "local__echo", description: "Echo the text" }],
      });
      yield* Queue.take(client.notifications);

      for (const refusedCaller of [readOnlyClient, outsideClient, endedRunCaller]) {
        state.caller = refusedCaller;
        assert.isTrue((yield* callEcho).isError, refusedCaller.requestNamespace);
      }
      state.caller = threadCaller;

      // A changed server reconnects: one notice for the removal, one once it lists again.
      yield* updateServers([echoServer("again:")]);
      yield* Queue.take(client.notifications);
      yield* Queue.take(client.notifications);
      assert.deepStrictEqual((yield* callEcho).content, [{ type: "text", text: "again:echo:hi" }]);

      yield* updateServers([{ ...echoServer("again:"), enabled: false }]);
      yield* Queue.take(client.notifications);
      assert.deepStrictEqual((yield* client.listTools()).tools, []);
      assert.deepStrictEqual((yield* searchEcho).structuredContent, { tools: [] });
      assert.deepStrictEqual((yield* callEcho).content, [
        { type: "text", text: "MCP server local is not connected." },
      ]);
    }).pipe(Effect.scoped),
  );

  it.live("keeps a listed name with the tool that took it first", () =>
    Effect.gen(function* () {
      const long = "x".repeat(70);
      // `a__b` + `c` and `a` + `b__c` both list as `a__b__c`; truncation joins the long two.
      const first = echoServer("first:", {
        id: "a",
        tools: [
          tool("b__c", "first tool"),
          tool(`${long}1`, "first long"),
          tool(`${long}2`, "second long", "other"),
        ],
      });
      const second = (marker: string) =>
        echoServer("second:", {
          id: "a__b",
          tools: [tool("c", "second tool"), tool(marker, "Connection marker")],
        });
      const { client, updateServers } = yield* makeGateway([first]);
      const waitForTool = (name: string) =>
        Stream.fromQueue(client.notifications).pipe(
          Stream.mapEffect(() => client.listTools()),
          Stream.filter(({ tools }) => tools.some((entry) => entry.name === name)),
          Stream.runHead,
        );
      const longName = managedToolName("a", `${long}1`);
      yield* waitForTool(longName);
      yield* updateServers([first, second("connected")]);
      yield* waitForTool("a__b__connected");

      const listed = (yield* client.listTools()).tools;
      assert.deepStrictEqual(
        listed.map((entry) => [entry.name, entry.description]),
        [
          ["a__b__c", "first tool"],
          [longName, "first long"],
          ["a__b__connected", "Connection marker"],
        ],
      );
      assert.deepStrictEqual<unknown>(listed[1]?.inputSchema, tool("", "").inputSchema);
      const call = client.callTool({ name: "a__b__c", arguments: { text: "hi" } });
      assert.strictEqual(textOf(yield* call), "first:b__c:hi");
      const longCall = yield* client.callTool({ name: longName, arguments: { text: "hi" } });
      assert.strictEqual(textOf(longCall), `first:${long}1:hi`);

      // Reconnecting the other server does not transfer a name a client already saw.
      yield* updateServers([second("reconnected")]);
      yield* waitForTool("a__b__reconnected");
      assert.isTrue((yield* call).isError);
      assert.notInclude(
        (yield* client.listTools()).tools.map((entry) => entry.name),
        "a__b__c",
      );
    }).pipe(Effect.scoped),
  );

  it.live("lists and calls a reconnected tool by its current definition", () =>
    Effect.gen(function* () {
      const { client, updateServers } = yield* makeGateway([
        echoServer("old:", { tools: [tool("echo", "Echo the text")] }),
      ]);
      yield* Queue.take(client.notifications);

      yield* updateServers([echoServer("new:", { tools: [tool("echo", "Echo it", "message")] })]);
      yield* Queue.take(client.notifications);
      yield* Queue.take(client.notifications);

      const [listed] = (yield* client.listTools()).tools;
      assert.strictEqual(listed?.description, "Echo it");
      assert.deepStrictEqual<unknown>(listed?.inputSchema, tool("echo", "", "message").inputSchema);
      const searched = yield* client.callTool({
        name: "tool_search",
        arguments: { query: "local__echo" },
      });
      assert.deepStrictEqual(searched.structuredContent, {
        tools: [{ name: "local__echo", description: "Echo it" }],
      });
      const called = yield* client.callTool({
        name: "local__echo",
        arguments: { message: "hi" },
      });
      assert.strictEqual(textOf(called), "new:echo:hi");
    }).pipe(Effect.scoped),
  );

  it.effect("does not connect while a header reads an unset variable", () =>
    Effect.gen(function* () {
      const http = { up: true, requests: 0 };
      const logs = yield* Queue.unbounded<string>();
      const { client } = yield* makeGateway(
        [httpServer({ Authorization: "Bearer ${TOKEN}", "X-Team": "${TEAM}-${REGION}" })],
        { httpClient: fakeHttpMcp(http), logs },
      );

      const warning = yield* takeLog(logs, "unset variables");
      assert.include(warning, '["TEAM","REGION"]');
      assert.notInclude(warning, "http-secret");
      assert.strictEqual(http.requests, 0);
      assert.deepStrictEqual((yield* client.listTools()).tools, []);
    }).pipe(Effect.scoped),
  );

  it.effect("retries a server that is down and stops when its config changes", () =>
    Effect.gen(function* () {
      const http = { up: false, requests: 0 };
      const logs = yield* Queue.unbounded<string>();
      const server = httpServer({ Authorization: "Bearer ${TOKEN}" });
      const { client, updateServers } = yield* makeGateway([server], {
        httpClient: fakeHttpMcp(http),
        logs,
      });

      yield* takeLog(logs, "retrying");
      http.up = true;
      yield* TestClock.adjust("1 second");
      yield* Queue.take(client.notifications);
      assert.deepStrictEqual(
        (yield* client.listTools()).tools.map((entry) => entry.name),
        ["remote__lookup"],
      );
      const called = yield* client.callTool({
        name: "remote__lookup",
        arguments: { text: "hi" },
      });
      assert.strictEqual(textOf(called), "http:hi");

      // Down again under a new config, then disabled: the pending retry ends with it.
      http.up = false;
      yield* updateServers([httpServer()]);
      yield* Queue.take(client.notifications);
      yield* takeLog(logs, "retrying");
      yield* updateServers([{ ...server, enabled: false }]);
      yield* Queue.take(client.notifications);
      const requests = http.requests;
      http.up = true;
      yield* TestClock.adjust("1 hour");
      assert.strictEqual(http.requests, requests);
      assert.deepStrictEqual((yield* client.listTools()).tools, []);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps settings changes published as the initial snapshot is read", () =>
    Effect.gen(function* () {
      const http = { up: true, requests: 0 };
      const { client } = yield* makeGateway([], {
        httpClient: fakeHttpMcp(http),
        serversAfterSnapshot: [httpServer()],
      });

      yield* TestClock.adjust("0 millis");
      assert.deepStrictEqual(
        (yield* client.listTools()).tools.map((entry) => entry.name),
        ["remote__lookup"],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("hides a disconnected server and restores it without a settings edit", () =>
    Effect.gen(function* () {
      const http = { up: true, requests: 0, session: "first" };
      const { client } = yield* makeGateway([httpServer()], { httpClient: fakeHttpMcp(http) });
      yield* TestClock.adjust("0 millis");
      const call = client.callTool({ name: "remote__lookup", arguments: { text: "hi" } });
      const search = client.callTool({
        name: "tool_search",
        arguments: { query: "remote__lookup" },
      });
      assert.strictEqual(textOf(yield* call), "http:hi");

      http.session = "second";
      yield* TestClock.adjust("30 seconds");
      assert.deepStrictEqual((yield* client.listTools()).tools, []);
      assert.deepStrictEqual((yield* search).structuredContent, { tools: [] });

      yield* TestClock.adjust("1 second");
      assert.strictEqual(textOf(yield* call), "http:hi");

      // A call encountering an expired HTTP session also removes the tools promptly.
      http.session = "third";
      assert.isTrue((yield* call).isError);
      yield* TestClock.adjust("0 millis");
      assert.deepStrictEqual((yield* client.listTools()).tools, []);
      yield* TestClock.adjust("1 second");
      assert.strictEqual(textOf(yield* call), "http:hi");
    }).pipe(Effect.scoped),
  );

  it("names tools by server and keeps them within the provider limit", () => {
    assert.strictEqual(managedToolName("github", "search"), "github__search");
    assert.strictEqual(managedToolName("s", "x".repeat(80)).length, 64);
  });

  it("reads header placeholders from the server environment and names unset ones", () => {
    assert.deepStrictEqual(
      expandManagedHeaders(
        { Authorization: "Bearer ${TOKEN}", "X-Missing": "${NOPE}${EMPTY}" },
        new Map([
          ["TOKEN", "secret"],
          ["EMPTY", ""],
        ]),
      ),
      {
        headers: { Authorization: "Bearer secret", "X-Missing": "" },
        unset: ["NOPE", "EMPTY"],
      },
    );
  });
});
