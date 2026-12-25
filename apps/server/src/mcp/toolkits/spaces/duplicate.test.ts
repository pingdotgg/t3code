import * as WorkspacePreviewRevisions from "../../../assets/WorkspacePreviewRevisions.ts";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t2code/contracts/baseSchemas";
import * as C from "@t2code/contracts/spaces";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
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

const fixture = Effect.fn("SpacesDuplicateMcpTest.fixture")(function* <A, E, R>(
  use: Effect.Effect<A, E, R | SpacesService.SpacesService | McpServer.McpServer>,
) {
  const lifetime = yield* Effect.scope;
  const clock = yield* Clock.Clock;
  const configContext = yield* Layer.buildWithScope(
    Config.ServerConfig.layerTest(process.cwd(), { prefix: "spaces-duplicate-mcp-" }),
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
      getThreadShell: () => Effect.succeed(liveThreadShell(ThreadId.make("duplicate-caller"), {})),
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

const decodeSaved = Schema.decodeUnknownSync(C.SpacePageDuplicateResult);

const call = Effect.fn("SpacesDuplicateMcpTest.call")(function* (
  name: string,
  args: unknown,
  invocation = external,
) {
  const server = yield* McpServer.McpServer;
  return yield* server
    .callTool({ name, arguments: JSON.parse(JSON.stringify(args)) })
    .pipe(
      Effect.provideService(Invocation.McpInvocationContext, invocation),
      Effect.provideService(McpSchema.McpServerClient, client),
    );
});
const json = (result: McpSchema.CallToolResult) => {
  const content = result.content[0];
  if (content?.type !== "text") throw Error("Expected JSON text");
  return JSON.parse(content.text);
};

const seedPage = Effect.fn("SpacesDuplicateMcpTest.seed")(function* () {
  const service = yield* SpacesService.SpacesService;
  const library = yield* service.listSpaces({ environmentId });
  const common = { environmentId, receiptEpoch: library.mutationAdmission.epoch };
  const page = yield* service.createPage({
    ...common,
    mutationId: "page",
    spaceId: library.defaultSpaceId,
    baseRootOrderRevision: 0,
    title: "Onboarding",
  });
  if (page.status !== "saved") return yield* Effect.die("Expected saved page");
  return { service, common, page: page.page };
});

it.layer(NodeServices.layer)("Spaces duplicate MCP tool", (it) => {
  it.effect("copies a page for a write-capable caller and refuses the rest", () =>
    fixture(
      Effect.gen(function* () {
        const { service, common, page } = yield* seedPage();
        const input = {
          ...common,
          mutationId: "copy",
          pageId: page.id,
          includeSubpages: false,
          title: "Onboarding (copy)",
        };
        const readOnly = {
          ...external,
          client: { ...external.client!, access: "read-only" as const },
        };
        for (const invocation of [readOnly, { ...external, capabilities: new Set<string>() }]) {
          const refused = yield* call("t2_spaces_pages_duplicate", input, invocation);
          assert.equal(refused.isError, true);
        }
        assert.lengthOf(
          (yield* service.listPages({ environmentId, spaceId: page.spaceId })).items,
          1,
        );
        const saved = decodeSaved(json(yield* call("t2_spaces_pages_duplicate", input)));
        assert.equal(saved.status, "saved");
        const roots = yield* service.listPages({ environmentId, spaceId: page.spaceId });
        assert.deepEqual(
          roots.items.map((row) => row.title),
          ["Onboarding", "Onboarding (copy)"],
        );
      }),
    ),
  );

  it.effect("advertises the duplicate tool and keeps starter blocks off page creation", () =>
    fixture(
      Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const schema = (name: string) =>
          JSON.parse(
            JSON.stringify(
              server.tools.find((entry) => entry.tool.name === name)?.tool.inputSchema,
            ),
          );
        const duplicate = server.tools.find(
          (entry) => entry.tool.name === "t2_spaces_pages_duplicate",
        );
        assert.isDefined(duplicate);
        assert.include(duplicate?.tool.description ?? "", "includeSubpages");
        assert.include(
          Object.keys(schema("t2_spaces_pages_duplicate").properties),
          "includeSubpages",
        );
        assert.notInclude(Object.keys(schema("t2_spaces_pages_create").properties), "blocks");
      }),
    ),
  );
});
