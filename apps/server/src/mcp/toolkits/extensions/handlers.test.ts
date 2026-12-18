import { expect, it } from "@effect/vitest";
import { EnvironmentId, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { McpSchema, McpServer } from "effect/ai";
import * as ExtensionService from "../../../extensions/ExtensionService.ts";
import * as ServerConfig from "../../../config.ts";
import * as ServerRuntimeStartup from "../../../serverRuntimeStartup.ts";
import * as OrchestrationEventStore from "../../../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { liveThreadsLayer } from "../../McpToolAccess.testkit.ts";
import { ExtensionsToolkit } from "./tools.ts";
import * as Handlers from "./handlers.ts";

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(OrchestratorMcpFailure));

const layerExtensions = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const platform = yield* HostProcess.Platform;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.join(config.stateDir, "extensions");
    yield* fs.makeDirectory(directory, { recursive: true });
    yield* fs.writeFileString(
      path.join(directory, "registry.json"),
      JSON.stringify([
        {
          manifest: {
            id: "test.credentials",
            name: "Credentials",
            version: "1.0.0",
            apiVersion: 1,
            main: "extension.mjs",
            description: "Fixture",
            commands: [{ id: "read", title: "Read", description: "Read a value" }],
          },
          source: directory,
          directory,
          sourceType: "local",
          enabled: false,
          settings: { apiKey: "fixture-secret" },
        },
      ]),
    );
    return ExtensionService.layer({
      platform,
      launch: async () => {
        throw new Error("The disabled registration must not launch.");
      },
      hostCall: async () => {
        throw new Error("The disabled registration must not call the host.");
      },
    });
  }),
).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-extension-mcp-" }),
      OrchestrationEventStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
      Layer.succeed(ServerRuntimeStartup.ServerRuntimeStartup, {
        awaitCommandReady: Effect.void,
        markHttpListening: Effect.void,
        enqueueCommand: (effect) => effect,
      }),
    ).pipe(Layer.provideMerge(NodeServices.layer)),
  ),
);

it.effect("returns extension reasons and bounded diagnostics through the MCP tools", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const caller = yield* McpInvocationContext.McpInvocationContext;
    const readOnly = yield* server.callTool({ name: "extensions_list", arguments: {} }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        ...caller,
        client: { sessionId: "reader", label: "Read-only fixture", access: "read-only" },
      }),
    );
    expect(readOnly.isError).toBe(true);
    expect(JSON.stringify(readOnly.content)).not.toContain("fixture-secret");
    const listing = yield* server.callTool({ name: "extensions_list", arguments: {} });
    expect(listing.isError).not.toBe(true);
    expect(JSON.stringify(listing.content)).toContain("fixture-secret");
    const failureFor = (name: string, args: Record<string, unknown>) =>
      Effect.gen(function* () {
        const result = yield* server.callTool({ name, arguments: args });
        expect(result.isError).toBe(true);
        return yield* decode(
          result.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
        );
      });
    for (const [name, args, reason] of [
      [
        "extensions_invoke",
        { id: "test.credentials", kind: "command", name: "read", input: {} },
        "not-running",
      ],
      ["extensions_install", { source: "invalid/npm/source", sourceType: "npm" }, "invalid-input"],
      ["extensions_manage", { id: "test.missing", action: "reload" }, "not-found"],
      [
        "extensions_settings",
        { id: "test.credentials", settings: { unknown: true } },
        "invalid-input",
      ],
    ] as const) {
      const failure = yield* failureFor(name, args);
      expect(failure.message).toContain(reason);
    }
    const oversized = yield* failureFor("extensions_manage", {
      id: "x".repeat(9000),
      action: "reload",
    });
    expect(oversized.message).toHaveLength(8192);
  }).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("environment:extensions"),
      requestNamespace: "client:extensions",
      thread: undefined,
      client: { sessionId: "extensions", label: "Extension test", access: "full-access" },
      capabilities: new Set(["orchestration"] as const),
      issuedAt: 0,
    }),
    Effect.provideService(
      McpSchema.McpServerClient,
      McpSchema.McpServerClient.of({
        clientId: 1,
        protocolVersion: "2025-06-18",
        clientCapabilities: {},
        clientInfo: { name: "extensions", version: "1" },
        initializePayload: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "extensions", version: "1" },
        },
        getClient: Effect.die("unused"),
      }),
    ),
    Effect.provide(
      McpHttpServer.toolkitRegistration(ExtensionsToolkit, Handlers.layer).pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provideMerge(liveThreadsLayer),
        Layer.provide(layerExtensions),
      ),
    ),
  ),
);
