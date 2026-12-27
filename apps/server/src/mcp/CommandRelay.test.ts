import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CommandRelay from "./CommandRelay.ts";
import * as McpClientOAuth from "./McpClientOAuth.ts";
import * as McpGateway from "./McpGateway.ts";
import { agentTools } from "./resolveAgentTools.ts";
import { makeSharedStdioRoute, makeStdioRoute } from "./StdioMcp.ts";

const rpc = (method: string, params: object = {}) =>
  new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }));
const text = (response: HttpServerResponse.HttpServerResponse) =>
  Effect.promise(() => HttpServerResponse.toWeb(response).text());

it.live("multiplexes parallel threads and subagents until the configuration retires", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const log = path.join(cwd, "starts");
    const script = `
      require("node:fs").appendFileSync("starts", "start ");
      let calls = 0;
      require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
        const {method,id}=JSON.parse(line);
        if(id===undefined)return;
        if(method==="crash")process.exit(1);
        const result=method==="initialize"?{protocolVersion:"2025-06-18",capabilities:{tools:{}}}:
          method==="tools/list"?{tools:[{name:"count"}]}:
          {content:[{type:"text",text:"call "+ ++calls}]};
        console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
      });`;
    const command = {
      type: "stdio" as const,
      command: process.execPath,
      args: ["-e", script],
      env: [],
    };
    const relayFor = Effect.fnUntraced(function* (thread: string) {
      const relay = yield* CommandRelay.CommandRelay;
      const gateway = yield* McpGateway.McpGateway;
      const tools = agentTools(
        [
          { name: "counter", transport: command },
          { name: "watcher", transport: command, eager: true },
        ],
        [],
      );
      const session: McpProviderSessionConfig = {
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make(thread),
        providerSessionId: thread,
        providerInstanceId: ProviderInstanceId.make("codex"),
        endpoint: "http://127.0.0.1:3773/mcp",
        authorizationHeader: `Bearer ${thread}`,
        browserToolsAvailable: false,
        tools,
      };
      yield* gateway.route({ ...session, tools, enabled: true, credentialId: thread });
      const host = {
        agent: "codex",
        cwd,
        environment: {},
      };
      const relayed = yield* relay.relay(session, host);
      // Agents given their servers again, such as every turn, must see the same address.
      assert.deepEqual((yield* relay.relay(session, host)).tools, relayed.tools);
      const [counter, watcher] = relayed.tools?.servers ?? [];
      assert.deepEqual(watcher?.transport, command);
      if (counter?.transport.type !== "http") return assert.fail("not relayed");
      assert.deepEqual(
        counter.transport.headers.map(({ value }) => value),
        [`Bearer ${thread}`],
      );
      const routes = yield* gateway.stdio(session.threadId, thread);
      yield* Effect.addFinalizer(() => gateway.forgetThread(session.threadId));
      const route = routes?.get(counter.transport.url.split("/up/")[1]!);
      return route ?? assert.fail("no route");
    });
    const starts = fs.readFileString(log).pipe(Effect.map((all) => all.trim().split(" ")));

    yield* Effect.gen(function* () {
      const connect = Effect.fnUntraced(function* (
        route: Effect.Success<ReturnType<typeof relayFor>>,
      ) {
        const hello = yield* route.handle("POST", undefined, rpc("initialize"));
        const id = hello.headers["mcp-session-id"];
        const list = yield* text(yield* route.handle("POST", id, rpc("tools/list")));
        assert.include(list, "count");
        return {
          id,
          call: route.handle("POST", id, rpc("tools/call")).pipe(Effect.flatMap(text)),
        };
      });
      // Nothing is saved yet, so the first thread has to start it.
      yield* connect(yield* relayFor("first"));
      assert.deepEqual(yield* starts, ["start"]);

      const second = yield* relayFor("second");
      const parent = yield* connect(second);
      const subagent = yield* connect(second);
      assert.deepEqual(yield* starts, ["start"]);
      const replies = yield* Effect.all([parent.call, subagent.call], { concurrency: "unbounded" });
      assert.include(replies.join(" "), "call 1");
      assert.include(replies.join(" "), "call 2");
      assert.deepEqual(yield* starts, ["start"]);
      // One client leaving does not take the other's server.
      yield* second.handle("DELETE", subagent.id, undefined);
      assert.include(yield* parent.call, "call 3");

      const stopped = yield* second.handle("POST", parent.id, rpc("crash"));
      assert.include(yield* text(stopped), "stopped");
      assert.include(yield* parent.call, "call 1");
      assert.deepEqual(yield* starts, ["start", "start"]);

      // Switched off, its process stops. Its client's session still works once it is on again.
      const gateway = yield* McpGateway.McpGateway;
      yield* gateway.policyChanged(DEFAULT_SERVER_SETTINGS);
      assert.include(yield* parent.call, "call 1");
    }).pipe(
      Effect.provide(
        CommandRelay.layer.pipe(
          Layer.provideMerge(McpGateway.layer),
          Layer.provideMerge(
            ProjectionStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
          ),
          Layer.provide(McpClientOAuth.layer),
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(ServerConfig.layerTest(cwd, { prefix: "t3-command-relay-test-" })),
          Layer.provide(Layer.merge(FetchHttpClient.layer, NodeCrypto.layer)),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("stops the server of a client that left without ending its session", () =>
  Effect.gen(function* () {
    const running = new Set<number>();
    let started = 0;
    let launched = Promise.resolve();
    const server = {
      name: "browser",
      transport: { type: "stdio" as const, command: "browser-mcp", args: [], env: [] },
    };
    const route = yield* makeSharedStdioRoute(
      server,
      Effect.suspend(() => {
        const session = `client-${started}`;
        return makeStdioRoute(
          server,
          async () => {
            const id = ++started;
            running.add(id);
            await launched;
            return {
              get closed() {
                return !running.has(id);
              },
              close: () => void running.delete(id),
              send: () => {},
              initialize: async () => ({}),
              ask: async () => ({ result: { capabilities: {}, content: [] } }),
            };
          },
          undefined,
          () => session,
          Effect.void,
        );
      }),
    );
    const connect = route
      .handle("POST", undefined, rpc("initialize"))
      .pipe(Effect.map((response) => response.headers["mcp-session-id"]));
    const first = yield* connect;
    // Quiet, but it may still be there: nothing newer has replaced it.
    yield* TestClock.adjust("25 minutes");
    assert.deepEqual([...running], [1]);
    yield* connect;
    yield* TestClock.adjust("25 minutes");
    assert.deepEqual([...running], [2]);
    // It was there after all, so its call starts the server again.
    yield* route.handle("POST", first, rpc("tools/call"));
    assert.deepEqual([...running], [2, 3]);
    // Switched off while it starts, it stops too, and starts again on the next call.
    // Closing its event stream shows that a client left, so its server stops within a minute.
    const events = HttpServerResponse.toWeb(yield* route.handle("GET", first, undefined));
    const reader = events.body!.getReader();
    const reading = reader.read();
    yield* TestClock.adjust("25 minutes");
    assert.include([...running], 3);
    yield* Effect.promise(() => reader.cancel());
    yield* Effect.promise(() => reading);
    yield* TestClock.adjust("1 minute");
    assert.notInclude([...running], 3);

    yield* route.reset;
    const launching = Promise.withResolvers<void>();
    launched = launching.promise;
    const call = route.handle("POST", first, rpc("tools/call"));
    const stopped = yield* call.pipe(Effect.forkChild({ startImmediately: true }));
    assert.deepEqual([...running], [4]);
    yield* route.reset;
    launching.resolve();
    assert.include(yield* text(yield* Fiber.join(stopped)), "error");
    assert.equal(running.size, 0);
    assert.include(yield* text(yield* call), "content");
    // The same for a client's first request, which starts the server when no list is saved.
    yield* route.reset;
    const connecting = Promise.withResolvers<void>();
    launched = connecting.promise;
    const refused = yield* connect.pipe(Effect.forkChild({ startImmediately: true }));
    assert.equal(running.size, 1);
    yield* route.reset;
    connecting.resolve();
    assert.isUndefined(yield* Fiber.join(refused));
    assert.equal(running.size, 0);
    assert.isDefined(yield* connect);
    route.close();
    assert.equal(running.size, 0);
  }),
);

it.live("partitions shared stdio upstreams when MCP initialize protocol versions differ", () =>
  Effect.promise(async () => {
    const { StdioMultiplexer } = await import("./StdioMultiplexer.ts");
    const mux = new StdioMultiplexer();
    let started = 0;
    const connect = mux.share("server-key", async () => {
      started += 1;
      return {
        closed: false,
        close: () => {},
        send: () => {},
        initialize: async () => ({}),
        ask: async (message) => ({
          id: message.id!,
          result: {
            protocolVersion: message.params?.protocolVersion,
            capabilities: {},
          },
        }),
      };
    });
    const clientA = await connect(() => {});
    const clientB = await connect(() => {});
    const clientC = await connect(() => {});
    const replyA = await clientA.ask({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {} },
    });
    const replyB = await clientB.ask({
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {} },
    });
    const replyC = await clientC.ask({
      jsonrpc: "2.0",
      id: 3,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {} },
    });
    assert.equal(started, 2);
    assert.equal((replyA.result as { protocolVersion: string }).protocolVersion, "2025-11-25");
    assert.equal((replyB.result as { protocolVersion: string }).protocolVersion, "2024-11-05");
    assert.equal((replyC.result as { protocolVersion: string }).protocolVersion, "2025-11-25");
    clientA.close();
    clientB.close();
    clientC.close();
  }),
);

it.live(
  "bypasses persisted MCP catalog when a later client requests a different protocolVersion",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const { openCatalogRoute } = yield* Effect.promise(() => import("./StdioCatalog.ts"));
      const { StdioMultiplexer } = yield* Effect.promise(() => import("./StdioMultiplexer.ts"));
      const mux = new StdioMultiplexer();
      let upstreams = 0;
      const connect = mux.share("catalog-key", async () => {
        upstreams += 1;
        return {
          closed: false,
          close: () => {},
          send: () => {},
          initialize: async () => ({}),
          ask: async (message) => {
            if (message.method === "initialize") {
              return {
                id: message.id!,
                result: {
                  protocolVersion: message.params?.protocolVersion,
                  capabilities: { tools: {} },
                },
              };
            }
            return { id: message.id!, result: { tools: [{ name: "ping" }] } };
          },
        };
      });
      const server = {
        name: "demo",
        transport: { type: "stdio" as const, command: "echo", args: [], env: [] },
      };
      const session: McpProviderSessionConfig = {
        environmentId: EnvironmentId.make("env-1"),
        threadId: ThreadId.make("thread-1"),
        providerSessionId: "s1",
        providerInstanceId: ProviderInstanceId.make("codex"),
        endpoint: "http://127.0.0.1:3773/mcp",
        authorizationHeader: "Bearer tok",
        browserToolsAvailable: false,
      };

      const route1 = yield* openCatalogRoute({
        server,
        session,
        directory: dir,
        environment: {},
        key: ["codex", "proj"],
        connect,
      });
      const init1 = yield* route1.handle(
        "POST",
        undefined,
        rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {} }),
      );
      const body1 = JSON.parse(yield* text(init1)) as { result: { protocolVersion: string } };
      assert.equal(body1.result.protocolVersion, "2025-11-25");
      yield* route1.handle("POST", init1.headers["mcp-session-id"], rpc("tools/list"));
      route1.close();

      const route2 = yield* openCatalogRoute({
        server,
        session,
        directory: dir,
        environment: {},
        key: ["codex", "proj"],
        connect,
      });
      const init2 = yield* route2.handle(
        "POST",
        undefined,
        rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {} }),
      );
      const body2 = JSON.parse(yield* text(init2)) as { result: { protocolVersion: string } };
      assert.equal(body2.result.protocolVersion, "2024-11-05");
      assert.equal(upstreams, 2);
      route2.close();

      // Legacy persisted catalog without requestFingerprint must also bypass cache so clients with
      // different capabilities (e.g. { sampling: {} }) negotiate live instead of reusing cached tools.
      const files = yield* fs.readDirectory(dir);
      for (const name of files) {
        if (name.endsWith(".stale")) continue;
        const raw = JSON.parse(yield* fs.readFileString(`${dir}/${name}`)) as {
          catalog: { requestFingerprint?: string };
        };
        delete raw.catalog.requestFingerprint;
        yield* fs.writeFileString(`${dir}/${name}`, JSON.stringify(raw));
      }
      const route3 = yield* openCatalogRoute({
        server,
        session,
        directory: dir,
        environment: {},
        key: ["codex", "proj"],
        connect,
      });
      const init3 = yield* route3.handle(
        "POST",
        undefined,
        rpc("initialize", { protocolVersion: "2025-11-25", capabilities: { sampling: {} } }),
      );
      const body3 = JSON.parse(yield* text(init3)) as { result: { protocolVersion: string } };
      assert.equal(body3.result.protocolVersion, "2025-11-25");
      assert.equal(upstreams, 3);
      route3.close();
    }).pipe(Effect.provide(NodeServices.layer)),
);
