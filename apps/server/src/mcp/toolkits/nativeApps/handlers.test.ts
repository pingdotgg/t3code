import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as ServerConfig from "../../../config.ts";
import * as NativeApps from "../../../nativeApps/NativeApps.ts";
import { encodeGrant, filename } from "../../../nativeApps/grants.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpSessionRegistry from "../../McpSessionRegistry.ts";
import { liveThreadsLayer, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as Handlers from "./handlers.ts";
import { NativeAppsToolkit } from "./tools.ts";

const services = Layer.merge(
  ServerConfig.layerTest(process.cwd(), { prefix: "native-access-" }).pipe(
    Layer.provideMerge(NodeServices.layer),
  ),
  NodeHttpServer.layerTest,
);

it.live(
  "advertises native actions only to an enabled project's local agents and drops them after revocation",
  () =>
    Effect.gen(function* () {
      const shell = liveThreadShell(ThreadId.make("native-agent"));
      const server = McpHttpServer.layerMcpTransport(
        McpHttpServer.toolkitRegistration(NativeAppsToolkit, Handlers.layer),
      ).pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSettings.layerTest(),
            liveThreadsLayer,
            Layer.mock(NativeApps.NativeApps)({}),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: () => Effect.succeed(shell),
            }),
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: () =>
                Effect.succeed({
                  environmentId: EnvironmentId.make("host"),
                  requestNamespace: "test",
                  thread: {
                    threadId: shell.id,
                    providerSessionId: "agent",
                    providerInstanceId: ProviderInstanceId.make("codex"),
                  },
                  capabilities: new Set(["orchestration"] as const),
                  issuedAt: 1,
                  client: undefined,
                }),
            }),
          ),
        ),
      );
      yield* HttpRouter.serve(server, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const client = (yield* HttpClient.HttpClient).pipe(
        HttpClient.mapRequest(HttpClientRequest.bearerToken("native-test")),
      );
      const list = client
        .post("/mcp", {
          headers: {
            accept: "application/json, text/event-stream",
            "mcp-method": "tools/list",
            "mcp-protocol-version": "2026-07-28",
          },
          body: HttpBody.text(
            '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{},"io.modelcontextprotocol/clientInfo":{"name":"native-test","version":"1.0"}}}}',
            "application/json",
          ),
        })
        .pipe(Effect.flatMap((response) => response.json));
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = path.join((yield* ServerConfig.ServerConfig).stateDir, "native-apps");
      yield* fs.makeDirectory(directory, { recursive: true });
      const allow = Effect.fn("Test.allow")(function* (projectId: string) {
        const file = path.join(directory, filename(projectId, "calculator"));
        yield* fs.writeFileString(
          file,
          yield* encodeGrant({ id: "test", projectId, title: "Test", action: "calculator" }),
        );
        return file;
      });
      yield* allow("unrelated");
      expect(yield* list).toMatchObject({ result: { tools: [] } });
      const granted = yield* allow(shell.projectId);
      expect(yield* list).toMatchObject({ result: { tools: [{ name: "t4_native_app" }] } });
      yield* fs.remove(granted);
      expect(yield* list).toMatchObject({ result: { tools: [] } });
    }).pipe(Effect.provide(services)),
);
