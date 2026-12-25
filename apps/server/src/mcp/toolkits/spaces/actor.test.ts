import * as WorkspacePreviewRevisions from "../../../assets/WorkspacePreviewRevisions.ts";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t2code/contracts/baseSchemas";
import { ProviderInstanceId } from "@t2code/contracts/providerInstance";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as AssetSigner from "../../../assets/AssetSigner.ts";
import * as NativeIcons from "../../../assets/NativeAppIconResolver.ts";
import * as Secrets from "../../../auth/ServerSecretStore.ts";
import * as Config from "../../../config.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Favicon from "../../../project/ProjectFaviconResolver.ts";
import * as ProjectLoader from "../../../project/T2ProjectFileLoader.ts";
import * as RepositoryIdentityResolver from "../../../project/RepositoryIdentityResolver.ts";
import * as Settings from "../../../serverSettings.ts";
import * as BuiltInDrivers from "../../../sourceControl/builtInDrivers.ts";
import * as SpacesService from "../../../spaces/SpacesService.ts";
import * as WorkspacePaths from "../../../workspace/WorkspacePaths.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as Invocation from "../../McpInvocationContext.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";

const environmentId = EnvironmentId.make("spaces-mcp");
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "spaces-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "spaces-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});
const external: Invocation.McpInvocationScope = {
  environmentId,
  requestNamespace: "spaces-test",
  thread: undefined,
  client: { sessionId: "external", label: "external", access: "auto" },
  capabilities: new Set(["spaces"]),
  issuedAt: 0,
};

const fixture = Effect.fn("SpacesActorMcpTest.fixture")(function* <A, E, R>(
  use: Effect.Effect<A, E, R | SpacesService.SpacesService | McpServer.McpServer>,
) {
  const lifetime = yield* Effect.scope;
  const clock = yield* Clock.Clock;
  const configContext = yield* Layer.buildWithScope(
    Config.ServerConfig.layerTest(process.cwd(), { prefix: "spaces-actor-mcp-" }),
    lifetime,
  );
  const config = Context.get(configContext, Config.ServerConfig);
  const configLayer = Layer.succeedContext(configContext);
  const settings = Settings.layerTest({ spacesEnabled: true });
  const layerService = SpacesService.layerFromPath(config.spacesDbPath, {
    assetsDir: config.spacesAssetsDir,
    stagingDir: config.spacesStagingDir,
  }).pipe(
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    ),
    Layer.provide(settings),
  );
  const platform = Layer.mergeAll(
    configLayer,
    layerService,
    settings,
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: () => Effect.succeed(liveThreadShell(ThreadId.make("actor-caller"), {})),
    }),
    Secrets.layer.pipe(Layer.provide(configLayer)),
    AssetSigner.layer.pipe(
      Layer.provideMerge(Secrets.layer.pipe(Layer.provide(configLayer))),
      Layer.provide(NodePlatformCrypto.layerMac),
    ),
    RepositoryIdentityResolver.layer,
    WorkspacePaths.layer,
    WorkspacePreviewRevisions.layer,
    Favicon.layer.pipe(Layer.provide(WorkspacePaths.layer), Layer.provide(ProjectLoader.layer)),
    NativeIcons.layer.pipe(Layer.provide(configLayer)),
    NodeHttpPlatform.layer,
    Layer.mock(Orchestrator.OrchestratorV2)({}),
    Layer.succeed(BuiltInDrivers.SourceControlDrivers, BuiltInDrivers.fromInstances([])),
    Layer.succeed(Clock.Clock, clock),
  ).pipe(Layer.provideMerge(NodeServices.layer), Layer.provideMerge(NodePlatformCrypto.layer));
  const context = yield* Layer.buildWithScope(
    McpHttpServer.layerSpacesToolkit.pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provideMerge(platform),
    ),
    lifetime,
  );
  return yield* use.pipe(Effect.provide(context));
});

const call = Effect.fn("SpacesActorMcpTest.call")(function* (
  name: string,
  args: unknown,
  invocation: Invocation.McpInvocationScope,
) {
  const server = yield* McpServer.McpServer;
  return yield* server
    .callTool({ name, arguments: JSON.parse(JSON.stringify(args)) })
    .pipe(
      Effect.provideService(Invocation.McpInvocationContext, invocation),
      Effect.provideService(McpSchema.McpServerClient, client),
    );
});

const threadCaller: Invocation.McpInvocationScope = {
  ...external,
  client: undefined,
  thread: {
    threadId: ThreadId.make("actor-caller"),
    providerSessionId: "provider",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
};

const paragraph = (text: string) => ({
  id: "paragraph",
  parentId: null,
  order: "00000000000000000000000000000001",
  type: "paragraph",
  version: 1,
  content: { runs: [{ text, marks: [] }] },
});

it.layer(NodeServices.layer)("Spaces MCP revision actors", (it) => {
  it.effect("records the calling thread, or the outside client's cleaned label", () =>
    fixture(
      Effect.gen(function* () {
        const service = yield* SpacesService.SpacesService;
        const library = yield* service.listSpaces({ environmentId });
        const common = { environmentId, receiptEpoch: library.mutationAdmission.epoch };
        const page = yield* service.createPage({
          ...common,
          mutationId: "page",
          spaceId: library.defaultSpaceId,
          baseRootOrderRevision: 0,
          title: "Notes",
        });
        if (page.status !== "saved") return yield* Effect.die("Expected saved page");
        const apply = (
          mutationId: string,
          baseRevision: number,
          text: string,
          caller: typeof external,
        ) =>
          call(
            "t2_spaces_blocks_apply",
            {
              ...common,
              mutationId,
              pageId: page.page.id,
              baseRevision,
              generation: 0,
              mutations: [
                baseRevision === 0
                  ? { kind: "insert", block: paragraph(text) }
                  : { kind: "replace", block: paragraph(text) },
              ],
            },
            caller,
          );
        assert.notEqual((yield* apply("by-thread", 0, "one", threadCaller)).isError, true);
        const dirty = `${"x".repeat(10)}\u0007\u001b[31m${"y".repeat(100)}`;
        const outside = { ...external, client: { ...external.client!, label: dirty } };
        assert.notEqual((yield* apply("by-client", 1, "two", outside)).isError, true);
        const emoji = {
          ...external,
          client: { ...external.client!, label: `${"z".repeat(63)}😀tail` },
        };
        assert.notEqual((yield* apply("by-emoji", 2, "three", emoji)).isError, true);
        const listed = yield* service.listPageRevisions({ environmentId, pageId: page.page.id });
        assert.deepEqual(
          listed.entries.slice(0, 3).map((entry) => entry.actor),
          [
            { kind: "agent", label: "z".repeat(63) },
            { kind: "agent", label: `${"x".repeat(10)}[31m${"y".repeat(100)}`.slice(0, 64) },
            { kind: "agent", threadId: ThreadId.make("actor-caller") },
          ],
        );
        assert.deepEqual(listed.entries[3]?.actor, { kind: "user" });
      }),
    ),
  );
});
