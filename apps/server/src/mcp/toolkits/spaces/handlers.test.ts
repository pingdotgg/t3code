// oxlint-disable effecttsgo/node-builtin-import -- The Spaces MCP fixture seeds sqlite through Node crypto and node:sqlite.
import * as WorkspacePreviewRevisions from "../../../assets/WorkspacePreviewRevisions.ts";
import {
  ListToolsResultSchema,
  CallToolResultSchema,
  ToolSchema,
  type Tool as SdkTool,
} from "@modelcontextprotocol/sdk/types.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as Context from "effect/Context";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Config from "../../../config.ts";
import * as Secrets from "../../../auth/ServerSecretStore.ts";
import * as ServerHttp from "../../../http.ts";
import * as WorkspacePaths from "../../../workspace/WorkspacePaths.ts";
import * as Favicon from "../../../project/ProjectFaviconResolver.ts";
import * as ProjectLoader from "../../../project/T2ProjectFileLoader.ts";
import * as NativeIcons from "../../../assets/NativeAppIconResolver.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as BuiltInDrivers from "../../../sourceControl/builtInDrivers.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "node:crypto";
import * as NodeSqlite from "node:sqlite";
import * as AssetSigner from "../../../assets/AssetSigner.ts";
import * as RepositoryIdentityResolver from "../../../project/RepositoryIdentityResolver.ts";
import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t2code/contracts/baseSchemas";
import { ProviderInstanceId } from "@t2code/contracts/providerInstance";
import { SpaceContextCaptureResult } from "@t2code/contracts/composerContext";
import * as C from "@t2code/contracts/spaces";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as McpProtocol from "effect/ai/McpProtocol";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as Settings from "../../../serverSettings.ts";
import * as SpacesService from "../../../spaces/SpacesService.ts";
import { canonical } from "../../../spaces/CorePolicy.ts";
import { serializeSpaceContextSnapshotForHash } from "@t2code/shared/composerContextReferences";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as Invocation from "../../McpInvocationContext.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";

const pdf = new TextEncoder().encode("%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n");

const environmentId = EnvironmentId.make("spaces-mcp");
const env = { environmentId };
const threadId = ThreadId.make("spaces-caller");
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
const scope: Invocation.McpInvocationScope = {
  environmentId,
  requestNamespace: "spaces-test",
  thread: undefined,
  client: { sessionId: "external", label: "external", access: "auto" },
  capabilities: new Set(["spaces"]),
  issuedAt: 0,
};
type AssetHttpRequest = (relative: string, init?: RequestInit) => Promise<Response>;
const decodeAssetGrant = Schema.decodeUnknownSync(C.SpaceAssetUploadCreateResult);
const decodeAssetStatus = Schema.decodeUnknownSync(C.SpaceAssetUploadStatus);
const decodeAssetMetadata = Schema.decodeUnknownSync(C.SpaceAssetMetadata);
const decodeSignedUrl = Schema.decodeUnknownSync(Schema.Struct({ relativeUrl: Schema.String }));

const decodeList = Schema.decodeUnknownSync(C.SpaceListResult);
const decodeCreated = Schema.decodeUnknownSync(C.SpacePageCreateResult);
const decodeApplied = Schema.decodeUnknownSync(C.SpaceApplyBlockBatchResult);
const decodeWindow = Schema.decodeUnknownSync(C.SpaceReadBlocksResult);
const decodeCapture = Schema.decodeUnknownSync(SpaceContextCaptureResult);
const decodeLookup = Schema.decodeUnknownSync(C.SpaceReceiptLookupResult);
function value(result: McpSchema.CallToolResult) {
  assert.notEqual(result.isError, true);
  const content = result.content[0];
  if (content?.type !== "text") throw Error("Expected JSON text");
  const json = JSON.parse(content.text);
  assert.deepEqual(result.structuredContent, json);
  return json;
}
function failure(result: McpSchema.CallToolResult) {
  assert.equal(result.isError, true);
  const content = result.content[0];
  if (content?.type !== "text") throw Error("Expected failure JSON");
  assert.isBelow(Buffer.byteLength(JSON.stringify(result)), 2048);
  return JSON.parse(content.text);
}
const fixture = Effect.fn("SpacesMcpTest.fixture")(function* <A, E>(
  use: (
    dbPath: string,
    stopCaller: Effect.Effect<void>,
    request: (relative: string, init?: RequestInit) => Effect.Effect<Response>,
    withSdk: <A>(
      use: (client: Client, request: AssetHttpRequest) => Promise<A>,
    ) => Effect.Effect<A>,
  ) => Effect.Effect<
    A,
    E,
    | SpacesService.SpacesService
    | Settings.ServerSettingsService
    | McpServer.McpServer
    | import("effect/Scope").Scope
    | ThreadManagement.ThreadManagementService
    | SecureRandom.SecureRandom
    | FileSystem.FileSystem
  >,
  enabled = true,
) {
  const lifetime = yield* Effect.scope;
  const clock = yield* Clock.Clock;
  const configContext = yield* Layer.buildWithScope(
    Config.ServerConfig.layerTest(process.cwd(), { prefix: "spaces-mcp-" }),
    lifetime,
  );
  const config = Context.get(configContext, Config.ServerConfig);
  const configLayer = Layer.succeedContext(configContext);
  const dbPath = config.spacesDbPath;
  const settings = Settings.layerTest({ spacesEnabled: enabled });
  const layerService = SpacesService.layerFromPath(dbPath, {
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
  const caller = yield* Ref.make(liveThreadShell(threadId, { runtimeMode: "approval-required" }));
  const threads = Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: () => Ref.get(caller),
  });
  const platform = Layer.mergeAll(
    configLayer,
    layerService,
    settings,
    threads,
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
    // Non-Spaces signed-resource branches are outside this fixture.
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
  const { handler, dispose } = HttpRouter.toWebHandler(
    Layer.mergeAll(
      ServerHttp.layerSpacesUploadRoute,
      ServerHttp.layerAssetRoute,
      ServerHttp.layerHttpCompression,
    ).pipe(Layer.provideMerge(Layer.succeedContext(context))),
    { disableLogger: true },
  );
  yield* Effect.addFinalizer(() => Effect.promise(dispose));
  const requestAsync: AssetHttpRequest = (relative, init) =>
    handler(new Request(`http://assets.test${relative}`, init));
  const request = (relative: string, init?: RequestInit) =>
    Effect.promise(() => requestAsync(relative, init));
  const withSdk = <A>(use: (client: Client, request: AssetHttpRequest) => Promise<A>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const middleware = McpServer.middleware<{
          provides: Invocation.McpInvocationContext;
        }>()((effect) => Effect.provideService(effect, Invocation.McpInvocationContext, scope));
        const { handler, dispose } = HttpRouter.toWebHandler(
          McpHttpServer.layerSpacesToolkit.pipe(
            Layer.provideMerge(middleware.layerGlobal),
            Layer.provideMerge(
              McpServer.layerHttp({
                name: "Spaces test",
                version: "1",
                path: "/mcp",
                protocols: [McpProtocol.v2025_06_18],
              }),
            ),
            Layer.provideMerge(Layer.succeedContext(context)),
          ),
          { disableLogger: true },
        );
        const sdk = new Client({ name: "spaces-sdk-test", version: "1" });
        const transport = new StreamableHTTPClientTransport(new URL("http://assets.test/mcp"), {
          fetch: (input, init) => handler(new Request(input, init)),
          reconnectionOptions: {
            maxRetries: 0,
            maxReconnectionDelay: 1,
            initialReconnectionDelay: 1,
            reconnectionDelayGrowFactor: 1,
          },
        });
        // SDK's optional sessionId interface excludes the transport getter's undefined with exact optional types.
        const bridge: Transport = {
          start: () => transport.start(),
          send: (message, options) => transport.send(message, options),
          close: () => transport.close(),
          setProtocolVersion: (version) => transport.setProtocolVersion(version),
        };
        transport.onmessage = (message) => bridge.onmessage?.(message);
        transport.onerror = (error) => bridge.onerror?.(error);
        transport.onclose = () => bridge.onclose?.();
        return { sdk, transport: bridge, dispose };
      }),
      ({ sdk, transport }) =>
        Effect.promise(async () => {
          await sdk.connect(transport);
          return use(sdk, requestAsync);
        }),
      ({ sdk, dispose }) =>
        Effect.promise(async () => {
          try {
            await sdk.close();
          } finally {
            await dispose();
          }
        }),
    );
  return yield* use(
    dbPath,
    Ref.update(caller, (shell) => ({ ...shell, activeRunId: null })),
    request,
    withSdk,
  ).pipe(Effect.provide(context));
});
function outputValidator(schema: NonNullable<SdkTool["outputSchema"]>) {
  const { properties, required, ...rest } = schema;
  return new AjvJsonSchemaValidator().getValidator({
    ...rest,
    ...(properties === undefined ? {} : { properties }),
    ...(required === undefined ? {} : { required }),
  });
}
const call = Effect.fn("SpacesMcpTest.call")(function* (
  name: string,
  args: unknown,
  invocation = scope,
) {
  const server = yield* McpServer.McpServer;
  // JSON round trips exercise the registered advertised parameter codec and actual result encoding.
  const result = yield* server
    .callTool({ name, arguments: JSON.parse(JSON.stringify(args)) })
    .pipe(
      Effect.provideService(Invocation.McpInvocationContext, invocation),
      Effect.provideService(McpSchema.McpServerClient, client),
    );
  const wire = CallToolResultSchema.parse(JSON.parse(JSON.stringify(result)));
  if (!wire.isError) {
    const descriptor = server.tools.find((entry) => entry.tool.name === name)?.tool;
    const tool = ToolSchema.parse(JSON.parse(JSON.stringify(descriptor)));
    assert.isDefined(tool.outputSchema);
    const checked = outputValidator(tool.outputSchema!)(wire.structuredContent);
    assert.isTrue(checked.valid, checked.errorMessage);
  }
  return result;
});
// Drives every database tool over MCP against the real service: schema ids in, typed cells, filtered windows out.
const exerciseDatabaseTools = Effect.fn("SpacesMcpTest.databases")(function* <E, R>(
  send: (name: string, args: unknown) => Effect.Effect<McpSchema.CallToolResult, E, R>,
  admission: { readonly environmentId: EnvironmentId; readonly receiptEpoch: number },
  spaceId: string,
  pageId: string,
) {
  const write = (name: string, label: string, args: object) =>
    send(name, { ...admission, mutationId: `db-${label}`, ...args }).pipe(Effect.map(value));
  const created = yield* write("t2_spaces_databases_create", "create", {
    spaceId,
    title: "Tasks",
    appendToPageId: pageId,
    properties: [
      { name: "Status", type: "select", options: [{ name: "Todo" }, { name: "Done" }] },
      { name: "Due", type: "date" },
    ],
  });
  const [statusId, dueId] = created.propertyIds as [string, string];
  const read = yield* send("t2_spaces_databases_get", {
    ...env,
    databaseId: created.databaseId,
  }).pipe(Effect.map(value));
  const source = read.dataSources[0];
  assert.equal(source.id, created.dataSourceId);
  assert.equal(source.properties[statusId].name, "Status");
  const options = source.properties[statusId].config.options as { id: string; name: string }[];
  const done = options.find((option) => option.name === "Done")!.id;
  const todo = options.find((option) => option.name === "Todo")!.id;
  const rows = yield* write("t2_spaces_databases_rows_create", "rows", {
    dataSourceId: created.dataSourceId,
    beforeRowId: null,
    rows: [
      { title: "Ship", cells: { [statusId]: done, [dueId]: { start: "2026-11-01" } } },
      { title: "Plan", cells: { [statusId]: todo, [dueId]: { start: "2027-02-01" } } },
    ],
  });
  const query = (extra: object) =>
    send("t2_spaces_databases_query", {
      ...env,
      dataSourceId: created.dataSourceId,
      mode: "rows",
      timeZone: "UTC",
      ...extra,
    }).pipe(Effect.map(value));
  const titles = (result: { rows: { page: { title: string } }[] }) =>
    result.rows.map((row) => row.page.title);
  assert.deepEqual(
    titles(yield* query({ filter: { property: statusId, operator: "equals", value: done } })),
    ["Ship"],
  );
  assert.deepEqual(
    titles(
      yield* query({
        filter: { property: dueId, operator: "on_or_after", value: "2027-01-01" },
      }),
    ),
    ["Plan"],
  );
  assert.deepEqual(titles(yield* query({ viewId: created.viewId })), ["Ship", "Plan"]);
  const planId = rows.rows[1].pageId;
  yield* write("t2_spaces_databases_rows_update", "update", {
    dataSourceId: created.dataSourceId,
    rows: [{ pageId: planId, cells: { [statusId]: done, [dueId]: null } }],
  });
  const row = yield* send("t2_spaces_databases_rows_get", { ...env, pageId: planId }).pipe(
    Effect.map(value),
  );
  assert.equal(row.row.cells[statusId], done);
  assert.notProperty(row.row.cells, dueId);
  yield* write("t2_spaces_databases_rows_move", "move", {
    dataSourceId: created.dataSourceId,
    pageIds: [planId],
    beforeRowId: rows.rows[0].pageId,
  });
  assert.deepEqual(titles(yield* query({})), ["Plan", "Ship"]);
  const schema = yield* write("t2_spaces_databases_schema_update", "schema", {
    dataSourceId: created.dataSourceId,
    operations: [{ op: "updateProperty", propertyId: statusId, name: "Severity" }],
  });
  assert.equal(schema.clearedCells, 0);
  const view = yield* write("t2_spaces_databases_views_create", "view", {
    dataSourceId: created.dataSourceId,
    name: "Done",
    type: "table",
    beforeViewId: null,
  });
  yield* write("t2_spaces_databases_views_update", "view-update", {
    viewId: view.viewId,
    name: "Finished",
  });
  yield* write("t2_spaces_databases_views_delete", "view-delete", { viewId: view.viewId });
  yield* write("t2_spaces_databases_update", "db-update", {
    databaseId: created.databaseId,
    title: "Work",
  });
  const second = yield* write("t2_spaces_databases_data_sources_create", "source", {
    databaseId: created.databaseId,
    name: "Archive",
  });
  yield* write("t2_spaces_databases_data_sources_update", "source-update", {
    dataSourceId: second.dataSourceId,
    name: "Old",
  });
  const listed = yield* send("t2_spaces_databases_list", { ...env, spaceId }).pipe(
    Effect.map(value),
  );
  assert.deepEqual(
    listed.items[0].dataSources.map((entry: { name: string }) => entry.name),
    ["Tasks", "Old"],
  );
  assert.equal(listed.items[0].database.title, "Work");
});
it.layer(Layer.merge(NodeServices.layer, NodePlatformCrypto.layer))(
  "registered Spaces MCP",
  (it) => {
    it.effect("SDK accepts every registered descriptor and preserves union validation", () =>
      fixture(() =>
        Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          const list = ListToolsResultSchema.parse(
            JSON.parse(JSON.stringify({ tools: server.tools.map((entry) => entry.tool) })),
          );
          for (const tool of list.tools) {
            assert.isDefined(tool.outputSchema);
            outputValidator(tool.outputSchema!);
          }
          for (const name of [
            "t2_spaces_pages_create",
            "t2_spaces_references_resolve",
            "t2_spaces_context_capture",
          ]) {
            const schema = list.tools.find((tool) => tool.name === name)?.outputSchema;
            assert.isDefined(schema);
            const validate = outputValidator(schema!);
            for (const invalid of [null, [], {}, { status: "bogus" }, { status: "saved" }])
              assert.isFalse(validate(invalid).valid);
          }
        }),
      ),
    );
    it.effect("SDK accepts capability object envelopes across disabled and enabled states", () =>
      fixture(
        () =>
          Effect.gen(function* () {
            assert.deepEqual(value(yield* call("t2_spaces_capability", env)), { capability: null });
            const settings = yield* Settings.ServerSettingsService;
            yield* settings.updateSettings({ spacesEnabled: true });
            const current = value(yield* call("t2_spaces_capability", env));
            assert.equal(current.capability.version, 2);
            assert.equal(current.capability.features.contextCapture, true);
            yield* settings.updateSettings({ spacesEnabled: false });
            assert.deepEqual(value(yield* call("t2_spaces_capability", env)), { capability: null });
          }),
        false,
      ),
    );
    it.effect("SDK validates encoded outputs from every registered Spaces operation", () =>
      fixture((_dbPath, _stopCaller, request) =>
        Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          const called = new Set<string>();
          const send = Effect.fnUntraced(function* (name: string, args: unknown) {
            const result = yield* call(name, args);
            called.add(name);
            return result;
          });
          const library = value(yield* send("t2_spaces_list", env));
          const uploadInput = {
            ...env,
            requestId: "sdk-asset",
            expectedBytes: pdf.length,
            mimeType: "application/pdf",
            mediaKind: "pdf",
            name: "report.pdf",
          };
          const grant = value(yield* send("t2_spaces_assets_upload_create", uploadInput));
          assert.deepEqual(
            value(yield* send("t2_spaces_assets_upload_create", uploadInput)),
            grant,
          );
          assert.equal(
            value(yield* send("t2_spaces_assets_upload_get", { ...env, uploadId: grant.uploadId }))
              .state,
            "reserved",
          );
          assert.equal(
            (yield* request(grant.relativeUrl, {
              method: "POST",
              headers: { "content-length": String(pdf.length) },
              body: new Uint8Array(pdf),
            })).status,
            204,
          );
          const metadata = value(
            yield* send("t2_spaces_assets_upload_finalize", { ...env, uploadId: grant.uploadId }),
          );
          assert.deepEqual(
            value(
              yield* send("t2_spaces_assets_upload_finalize", { ...env, uploadId: grant.uploadId }),
            ),
            metadata,
          );
          assert.deepEqual(
            value(yield* send("t2_spaces_assets_get", { ...env, assetId: grant.assetId })),
            metadata,
          );
          const signed = value(
            yield* send("t2_spaces_assets_read_url", {
              ...env,
              assetId: grant.assetId,
              disposition: "attachment",
            }),
          );
          const response = yield* request(signed.relativeUrl);
          assert.equal(response.status, 200);
          assert.include(response.headers.get("content-disposition")!, "attachment");
          assert.deepEqual(
            new Uint8Array(yield* Effect.promise(() => response.arrayBuffer())),
            pdf,
          );
          const range = yield* request(signed.relativeUrl, { headers: { range: "bytes=0-4" } });
          assert.equal(range.status, 206);
          assert.equal(range.headers.get("content-range"), `bytes 0-4/${pdf.length}`);
          assert.deepEqual(
            new Uint8Array(yield* Effect.promise(() => range.arrayBuffer())),
            pdf.subarray(0, 5),
          );
          const admission = { ...env, receiptEpoch: library.mutationAdmission.epoch };
          assert.equal(value(yield* send("t2_spaces_capability", env)).capability.version, 2);
          const createdSpace = value(
            yield* send("t2_spaces_create", {
              ...admission,
              mutationId: "sdk-space",
              title: "SDK",
            }),
          );
          const renamed = value(
            yield* send("t2_spaces_rename", {
              ...admission,
              mutationId: "sdk-rename",
              spaceId: createdSpace.space.id,
              baseRevision: createdSpace.space.revision,
              title: "SDK space",
            }),
          );
          value(
            yield* send("t2_spaces_set_default", {
              ...admission,
              mutationId: "sdk-default",
              spaceId: renamed.space.id,
              baseRevision: renamed.space.revision,
              defaultSpaceId: library.defaultSpaceId,
              baseDefaultRevision: library.items.find(
                (item: { id: string }) => item.id === library.defaultSpaceId,
              ).revision,
            }),
          );
          const createInput = {
            ...admission,
            mutationId: "sdk-page",
            spaceId: renamed.space.id,
            baseRootOrderRevision: 0,
            title: "SDK page",
          };
          const page = value(yield* send("t2_spaces_pages_create", createInput)).page;
          value(yield* send("t2_spaces_pages_list", { ...env, spaceId: page.spaceId }));
          value(yield* send("t2_spaces_pages_get", { ...env, pageId: page.id }));
          const updated = value(
            yield* send("t2_spaces_pages_update", {
              ...admission,
              mutationId: "sdk-title",
              pageId: page.id,
              baseRevision: page.revision,
              title: "SDK updated",
            }),
          );
          const applied = value(
            yield* send("t2_spaces_blocks_apply", {
              ...admission,
              mutationId: "sdk-block",
              pageId: page.id,
              baseRevision: updated.page.revision,
              generation: 0,
              mutations: [
                {
                  kind: "insert",
                  block: {
                    id: "sdk-block",
                    type: "paragraph",
                    version: 1,
                    parentId: null,
                    order: "00000000000000000000000000000001",
                    content: { runs: [{ text: "needle", marks: [] }] },
                  },
                },
              ],
            }),
          );
          value(
            yield* send("t2_spaces_blocks_read", {
              ...env,
              pageId: page.id,
              revision: applied.revision,
            }),
          );
          const placement = { pageId: page.id, parentId: null, beforeBlockId: null };
          const inspect = value(
            yield* send("t2_spaces_structure_inspect", {
              ...env,
              target: { kind: "blocks", pageId: page.id, blockIds: [] },
              destination: { kind: "child", placement },
            }),
          );
          const child = value(
            yield* send("t2_spaces_pages_create_child", {
              ...admission,
              mutationId: "sdk-child",
              title: "SDK child",
              placement,
              guards: inspect.guards,
            }),
          );
          value(
            yield* send("t2_spaces_pages_duplicate", {
              ...admission,
              mutationId: "sdk-duplicate",
              pageId: page.id,
              includeSubpages: true,
            }),
          );
          const destination = { kind: "root", spaceId: page.spaceId, beforePageId: null };
          const moving = value(
            yield* send("t2_spaces_structure_inspect", {
              ...env,
              target: { kind: "page", pageId: child.page.id },
              destination,
            }),
          );
          value(
            yield* send("t2_spaces_pages_move", {
              ...admission,
              mutationId: "sdk-move-page",
              pageId: child.page.id,
              destination,
              guards: moving.guards,
            }),
          );
          const blockPlacement = { pageId: child.page.id, parentId: null, beforeBlockId: null };
          const movingBlock = value(
            yield* send("t2_spaces_structure_inspect", {
              ...env,
              target: { kind: "blocks", pageId: page.id, blockIds: ["sdk-block"] },
              destination: { kind: "child", placement: blockPlacement },
            }),
          );
          value(
            yield* send("t2_spaces_blocks_move", {
              ...admission,
              mutationId: "sdk-move-block",
              sourcePageId: page.id,
              blockIds: ["sdk-block"],
              destination: blockPlacement,
              guards: movingBlock.guards,
            }),
          );
          const resolved = value(
            yield* send("t2_spaces_references_resolve", {
              ...env,
              target: { kind: "block", blockId: "sdk-block" },
            }),
          );
          assert.equal(resolved.page.id, child.page.id);
          const captured = value(
            yield* send("t2_spaces_context_capture", {
              ...env,
              contextId: "sdk-context",
              target: { kind: "block", blockId: "sdk-block" },
            }),
          );
          assert.equal(captured.record.snapshot.text, "needle");
          let searched = yield* send("t2_spaces_search", { ...env, query: "needle" });
          if (searched.isError) {
            assert.equal(failure(searched).reason, "building");
            searched = yield* send("t2_spaces_search", { ...env, query: "needle" });
          }
          assert.isNotEmpty(value(searched).items);
          const recover = Effect.fnUntraced(function* (
            operation: C.SpaceRecoveryOperation,
            name: string,
            mutationId: string,
          ) {
            const inspected = value(
              yield* send("t2_spaces_structure_inspect", {
                ...env,
                target: { kind: "page", pageId: child.page.id },
                recovery: operation,
              }),
            );
            return value(
              yield* send(name, {
                ...admission,
                mutationId,
                pageId: child.page.id,
                guards: inspected.guards,
              }),
            );
          });
          yield* recover("trash", "t2_spaces_pages_trash", "sdk-trash");
          assert.isNotEmpty(value(yield* send("t2_spaces_trash_list", env)).items);
          assert.equal(
            value(
              yield* send("t2_spaces_references_resolve", {
                ...env,
                target: { kind: "block", blockId: "sdk-block" },
              }),
            ).status,
            "trashed",
          );
          assert.equal(
            value(
              yield* send("t2_spaces_context_capture", {
                ...env,
                contextId: "sdk-unavailable",
                target: { kind: "block", blockId: "sdk-block" },
              }),
            ).status,
            "unavailable",
          );
          yield* recover("restore", "t2_spaces_pages_restore", "sdk-restore");
          yield* recover("trash", "t2_spaces_pages_trash", "sdk-trash-again");
          yield* recover("permanentlyDelete", "t2_spaces_pages_permanently_delete", "sdk-purge");
          assert.equal(
            value(
              yield* send("t2_spaces_references_resolve", {
                ...env,
                target: { kind: "page", pageId: child.page.id },
              }),
            ).status,
            "deleted",
          );
          assert.equal(
            value(
              yield* send("t2_spaces_context_capture", {
                ...env,
                contextId: "sdk-deleted",
                target: { kind: "block", blockId: "sdk-block" },
              }),
            ).status,
            "deleted",
          );
          assert.equal(
            value(
              yield* send("t2_spaces_receipts_get", {
                request: { operation: "createPage", input: createInput },
              }),
            ).receipt.result.page.id,
            page.id,
          );
          yield* exerciseDatabaseTools(send, admission, renamed.space.id, page.id);
          value(yield* send("t2_spaces_comments", { action: "list", ...env, pageId: page.id }));
          assert.sameMembers(
            [...called],
            server.tools.map((entry) => entry.tool.name),
          );
        }),
      ),
    );
    it.effect(
      "lets a read-only client read the singleton but refuses writes without a database commit",
      () =>
        fixture((dbPath) =>
          Effect.gen(function* () {
            const readOnly = {
              ...scope,
              client: { ...scope.client!, access: "read-only" as const },
            };
            const library = decodeList(value(yield* call("t2_spaces_list", env, readOnly)));
            const service = yield* SpacesService.SpacesService;
            assert.equal((yield* service.listSpaces(env)).defaultSpaceId, library.defaultSpaceId);
            const observer = yield* Effect.acquireRelease(
              Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath, { readOnly: true })),
              (db) => Effect.sync(() => db.close()),
            );
            const version = observer.prepare("PRAGMA data_version").get();
            const input = {
              ...env,
              receiptEpoch: library.mutationAdmission.epoch,
              mutationId: "denied",
              spaceId: library.defaultSpaceId,
              baseRootOrderRevision: 0,
              title: "Denied",
            };
            assert.equal(
              failure(yield* call("t2_spaces_pages_create", input, readOnly)).code,
              "capability_denied",
            );
            assert.deepEqual(observer.prepare("PRAGMA data_version").get(), version);
            assert.deepEqual(
              (yield* service.listPages({ ...env, spaceId: library.defaultSpaceId })).items,
              [],
            );
          }),
        ),
    );
    it.effect("preserves real saved/conflict/receipt/epoch results without refreshing guards", () =>
      fixture(() =>
        Effect.gen(function* () {
          const library = decodeList(value(yield* call("t2_spaces_list", env)));
          const input = {
            ...env,
            receiptEpoch: library.mutationAdmission.epoch,
            mutationId: "create",
            spaceId: library.defaultSpaceId,
            baseRootOrderRevision: 0,
            title: "Original",
          };
          const created = decodeCreated(value(yield* call("t2_spaces_pages_create", input)));
          assert.equal(created.status, "saved");
          if (created.status !== "saved") return;
          assert.deepEqual(value(yield* call("t2_spaces_pages_create", input)), created);
          const update = {
            ...env,
            receiptEpoch: input.receiptEpoch,
            mutationId: "update",
            pageId: created.page.id,
            baseRevision: 0,
            title: "Current",
          };
          assert.equal(value(yield* call("t2_spaces_pages_update", update)).page.revision, 1);
          const conflict = value(
            yield* call("t2_spaces_pages_update", {
              ...update,
              mutationId: "stale",
              title: "Stale",
              baseRevision: 99,
            }),
          );
          assert.equal(conflict.status, "conflict");
          assert.equal(conflict.current.pages[0].title, "Current");
          assert.deepEqual(
            decodeLookup(
              value(
                yield* call("t2_spaces_receipts_get", {
                  request: { operation: "createPage", input },
                }),
              ),
            ),
            { status: "found", receipt: { operation: "createPage", result: created } },
          );
          yield* TestClock.setTime(Date.parse(library.mutationAdmission.acceptsUntil) + 1);
          assert.deepEqual(value(yield* call("t2_spaces_pages_create", input)), created);
          assert.equal(
            failure(
              yield* call("t2_spaces_pages_update", {
                ...update,
                mutationId: "expired",
                baseRevision: 1,
                receiptEpoch: input.receiptEpoch,
              }),
            )._tag,
            "SpaceMutationAdmissionError",
          );
          assert.equal(
            (yield* (yield* SpacesService.SpacesService).getPage({
              ...env,
              pageId: created.page.id,
            })).page.title,
            "Current",
          );
        }),
      ),
    );
    it.effect(
      "refuses missing capability and invocation environment mismatches for external and provider callers and honors disable",
      () =>
        fixture(() =>
          Effect.gen(function* () {
            for (const invocation of [
              scope,
              {
                ...scope,
                client: undefined,
                thread: {
                  threadId,
                  providerSessionId: "provider",
                  providerInstanceId: ProviderInstanceId.make("codex"),
                },
              },
            ]) {
              assert.equal(
                failure(
                  yield* call("t2_spaces_list", env, { ...invocation, capabilities: new Set() }),
                )._tag,
                "McpCapabilityUnavailableError",
              );
              assert.equal(
                failure(
                  yield* call("t2_spaces_list", env, {
                    ...invocation,
                    environmentId: EnvironmentId.make("foreign"),
                  }),
                )._tag,
                "SpaceEnvironmentMismatchError",
              );
              assert.equal(
                failure(yield* call("t2_spaces_list", { environmentId: "foreign" }, invocation))
                  ._tag,
                "SpaceEnvironmentMismatchError",
              );
            }
            const oversizedForeign = "PRIVATE".repeat(100000);
            const bounded = failure(
              yield* call("t2_spaces_list", { environmentId: oversizedForeign }),
            );
            assert.equal(bounded._tag, "SpaceEnvironmentMismatchError");
            assert.notInclude(JSON.stringify(bounded), "PRIVATE");
            const settings = yield* Settings.ServerSettingsService;
            yield* settings.updateSettings({ spacesEnabled: false });
            assert.equal(failure(yield* call("t2_spaces_list", env))._tag, "SpacesDisabledError");
            yield* settings.updateSettings({ spacesEnabled: true });
            assert.isDefined(decodeList(value(yield* call("t2_spaces_list", env))).defaultSpaceId);
          }),
        ),
    );
    it.effect(
      "allows document writes from a live approval-required provider and refuses the ended caller before a DB commit",
      () =>
        fixture((dbPath, stopCaller) =>
          Effect.gen(function* () {
            const provider = {
              ...scope,
              client: undefined,
              thread: {
                threadId,
                providerSessionId: "provider",
                providerInstanceId: ProviderInstanceId.make("codex"),
              },
            };
            const library = decodeList(value(yield* call("t2_spaces_list", env, provider)));
            const input = {
              ...env,
              mutationId: "provider",
              receiptEpoch: library.mutationAdmission.epoch,
              title: "Provider",
            };
            assert.equal(value(yield* call("t2_spaces_create", input, provider)).status, "saved");
            const observer = yield* Effect.acquireRelease(
              Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath, { readOnly: true })),
              (db) => Effect.sync(() => db.close()),
            );
            const before = observer.prepare("PRAGMA data_version").get();
            yield* stopCaller;
            assert.equal(
              failure(yield* call("t2_spaces_create", { ...input, mutationId: "ended" }, provider))
                .code,
              "parent_not_active",
            );
            assert.deepEqual(observer.prepare("PRAGMA data_version").get(), before);
          }),
        ),
    );
    it.effect("refuses database writes for read-only clients and foreign environments", () =>
      fixture(() =>
        Effect.gen(function* () {
          const readOnly = {
            ...scope,
            client: { ...scope.client!, access: "read-only" as const },
          };
          const library = decodeList(value(yield* call("t2_spaces_list", env)));
          const input = {
            ...env,
            receiptEpoch: library.mutationAdmission.epoch,
            mutationId: "db-denied",
            spaceId: library.defaultSpaceId,
            title: "Denied",
          };
          assert.equal(
            failure(yield* call("t2_spaces_databases_create", input, readOnly)).code,
            "capability_denied",
          );
          assert.equal(
            failure(
              yield* call("t2_spaces_databases_create", {
                ...input,
                environmentId: EnvironmentId.make("other"),
              }),
            )._tag,
            "SpaceEnvironmentMismatchError",
          );
          assert.equal(
            failure(
              yield* call("t2_spaces_databases_list", {
                environmentId: EnvironmentId.make("other"),
              }),
            )._tag,
            "SpaceEnvironmentMismatchError",
          );
          const service = yield* SpacesService.SpacesService;
          assert.deepEqual((yield* service.listDatabases(env)).items, []);
        }),
      ),
    );
    it.effect("uses the disabled-by-default service gate even with a granted capability", () =>
      fixture(
        () =>
          Effect.gen(function* () {
            assert.equal(failure(yield* call("t2_spaces_list", env))._tag, "SpacesDisabledError");
          }),
        false,
      ),
    );
    it.effect(
      "rejects original excess keys and exact-over protocol envelopes with bounded errors before writes",
      () =>
        fixture(() =>
          Effect.gen(function* () {
            const library = decodeList(value(yield* call("t2_spaces_list", env)));
            const input = {
              ...env,
              receiptEpoch: library.mutationAdmission.epoch,
              mutationId: "raw",
              title: "",
            };
            const title = "x".repeat(
              1_048_576 - Buffer.byteLength(canonical({ operation: "createSpace", input })),
            );
            const exact = { ...input, title };
            assert.equal(
              Buffer.byteLength(canonical({ operation: "createSpace", input: exact })),
              1_048_576,
            );
            assert.deepEqual(failure(yield* call("t2_spaces_create", exact)), {
              _tag: "SpaceLimitExceededError",
              limit: "maxMutationBytes",
              actual: 1_048_576,
              maximum: 262144,
            });
            for (const args of [
              { ...input, title: "Safe", hidden: "DO_NOT_ECHO" },
              { ...exact, title: title + "x" },
              { ...input, title: "Safe", ["__proto__"]: { hidden: "DO_NOT_ECHO" } },
            ]) {
              const rejected = yield* call("t2_spaces_create", args).pipe(Effect.flip);
              const encoded = JSON.stringify(rejected);
              assert.isBelow(Buffer.byteLength(encoded), 2048);
              assert.notInclude(encoded, "DO_NOT_ECHO");
            }
            assert.equal(
              (yield* (yield* SpacesService.SpacesService).listSpaces(env)).items.length,
              1,
            );
          }),
        ),
    );
    it.effect("keeps strict decoding behind the compact advertised database schemas", () =>
      fixture(() =>
        Effect.gen(function* () {
          const library = decodeList(value(yield* call("t2_spaces_list", env)));
          const base = { ...env, receiptEpoch: library.mutationAdmission.epoch };
          const messages = [];
          for (const [name, args] of [
            [
              "t2_spaces_databases_views_create",
              {
                ...base,
                mutationId: "bad-view",
                dataSourceId: "ds",
                name: "V",
                type: "table",
                filter: { and: [{ property: "p", operator: 5 }] },
              },
            ],
            [
              "t2_spaces_databases_query",
              {
                ...env,
                dataSourceId: "ds",
                mode: "rows",
                timeZone: "UTC",
                sorts: [{ property: "p" }],
              },
            ],
            [
              "t2_spaces_receipts_get",
              {
                request: { operation: "createRows", input: { ...base, mutationId: "m", rows: 1 } },
              },
            ],
          ] as const) {
            const rejected = yield* call(name, args).pipe(Effect.flip);
            assert.isBelow(Buffer.byteLength(JSON.stringify(rejected)), 2048);
            messages.push(JSON.stringify(rejected));
          }
          assert.include(messages[0], "filter.and[0].operator");
          assert.include(messages[1], "sorts[0]");
          assert.include(messages[2], "request.input");
        }),
      ),
    );
    it.effect(
      "defines relation, rollup and formula properties, reports formula errors by position and creates rows from a template",
      () =>
        fixture(() =>
          Effect.gen(function* () {
            const service = yield* SpacesService.SpacesService;
            const library = decodeList(value(yield* call("t2_spaces_list", env)));
            const base = { ...env, receiptEpoch: library.mutationAdmission.epoch };
            const ok = (result: McpSchema.CallToolResult) => {
              if (result.isError) throw Error(JSON.stringify(result.content));
              return value(result);
            };
            const home = yield* service.createPage({
              ...base,
              mutationId: "home",
              spaceId: library.defaultSpaceId,
              baseRootOrderRevision: 0,
              title: "Home",
            });
            if (home.status !== "saved") return yield* Effect.die("Expected home page");
            let step = 0;
            const write = (name: string, args: object) =>
              call(name, { ...base, mutationId: `agent-${++step}`, ...args });
            const made = (title: string) =>
              write("t2_spaces_databases_create", {
                spaceId: library.defaultSpaceId,
                title,
                appendToPageId: home.page.id,
              }).pipe(Effect.map(ok));
            const projects = yield* made("Projects");
            const tasks = yield* made("Tasks");
            const schema = (dataSourceId: string, operations: ReadonlyArray<object>) =>
              write("t2_spaces_databases_schema_update", { dataSourceId, operations });
            ok(
              yield* schema(tasks.dataSourceId, [
                { op: "addProperty", property: { id: "est001", name: "Estimate", type: "number" } },
                {
                  op: "addProperty",
                  property: {
                    id: "prj001",
                    name: "Project",
                    type: "relation",
                    config: {
                      dataSourceId: projects.dataSourceId,
                      limit: "many",
                      twoWay: { propertyId: "tsk001" },
                    },
                  },
                },
              ]),
            );
            ok(
              yield* schema(projects.dataSourceId, [
                {
                  op: "addProperty",
                  property: {
                    id: "tot001",
                    name: "Total",
                    type: "rollup",
                    config: {
                      relationPropertyId: "tsk001",
                      targetPropertyId: "est001",
                      function: "sum",
                    },
                  },
                },
              ]),
            );
            const rejected = failure(
              yield* schema(tasks.dataSourceId, [
                {
                  op: "addProperty",
                  property: {
                    id: "bad001",
                    name: "Bad",
                    type: "formula",
                    config: { expression: 'prop("Estimate") +' },
                  },
                },
              ]),
            );
            assert.equal(rejected._tag, "SpaceDatabaseError", JSON.stringify(rejected));
            assert.match(rejected.detail, /^\d+:\d+ /);
            ok(
              yield* schema(tasks.dataSourceId, [
                {
                  op: "addProperty",
                  property: {
                    id: "dbl001",
                    name: "Double",
                    type: "formula",
                    config: { expression: 'prop("Estimate") * 2' },
                  },
                },
              ]),
            );
            const [project] = ok(
              yield* write("t2_spaces_databases_rows_create", {
                dataSourceId: projects.dataSourceId,
                rows: [{ title: "P1" }],
              }),
            ).rows;
            const template = ok(
              yield* write("t2_spaces_databases_rows_create", {
                dataSourceId: tasks.dataSourceId,
                rows: [{ asTemplate: true, title: "Template", cells: { est001: 5, prj001: [] } }],
              }),
            ).rows[0];
            ok(
              yield* write("t2_spaces_databases_rows_create", {
                dataSourceId: tasks.dataSourceId,
                rows: [
                  { title: "From template", templateId: template.pageId },
                  { title: "Explicit", cells: { est001: 3, prj001: [project.pageId] } },
                ],
              }),
            );
            yield* service.drainComputed;
            const read = ok(
              yield* call("t2_spaces_databases_query", {
                ...env,
                dataSourceId: tasks.dataSourceId,
                mode: "rows",
                timeZone: "UTC",
                filter: { property: "dbl001", operator: "greater_than", value: 7 },
              }),
            );
            assert.deepEqual(
              read.rows.map((row: { cells: Record<string, unknown> }) => row.cells),
              [{ title: "From template", est001: 5, dbl001: { type: "number", value: 10 } }],
            );
            const rolled = ok(
              yield* call("t2_spaces_databases_query", {
                ...env,
                dataSourceId: projects.dataSourceId,
                mode: "rows",
                timeZone: "UTC",
              }),
            );
            assert.deepEqual(rolled.rows[0].cells.tot001, { type: "number", value: 3 });
          }),
        ),
    );
    it.effect(
      "preserves dangerous own opaque JSON through MCP decode, storage, reads and receipt fingerprints",
      () =>
        fixture(() =>
          Effect.gen(function* () {
            const service = yield* SpacesService.SpacesService;
            const library = yield* service.listSpaces(env);
            const created = yield* service.createPage({
              ...env,
              receiptEpoch: library.mutationAdmission.epoch,
              mutationId: "seed",
              spaceId: library.defaultSpaceId,
              baseRootOrderRevision: 0,
              title: "Opaque",
            });
            if (created.status !== "saved") return yield* Effect.die("Expected seed");
            const opaque = JSON.parse(
              '{"__proto__":{"own":"json"},"constructor":{"nested":["界",null,false]},"toString":"opaque"}',
            );
            const block = {
              ...opaque,
              id: "future",
              parentId: null,
              order: "00000000000000000000000000000001",
              type: "paragraph",
              version: 1,
              content: {
                ...opaque,
                runs: [
                  {
                    ...opaque,
                    text: "Preserved",
                    marks: [{ ...opaque, type: "bold", version: 1 }],
                  },
                ],
              },
            };
            const input = {
              ...env,
              receiptEpoch: library.mutationAdmission.epoch,
              mutationId: "opaque",
              pageId: created.page.id,
              baseRevision: 0,
              generation: 0,
              mutations: [{ kind: "insert", block }],
            };
            const applied = decodeApplied(value(yield* call("t2_spaces_blocks_apply", input)));
            assert.equal(applied.status, "saved");
            const window = decodeWindow(
              value(
                yield* call("t2_spaces_blocks_read", {
                  ...env,
                  pageId: created.page.id,
                  revision: 1,
                }),
              ),
            );
            assert.equal(canonical(window.blocks[0]), canonical(block));
            assert.equal(Object.hasOwn(window.blocks[0]!, "__proto__"), true);
            const captured = decodeCapture(
              value(
                yield* call(
                  "t2_spaces_context_capture",
                  {
                    ...env,
                    contextId: "mcp-snapshot",
                    target: { kind: "block", blockId: "future" },
                  },
                  { ...scope, client: { ...scope.client!, access: "read-only" } },
                ),
              ),
            );
            if (captured.status !== "captured")
              return yield* Effect.die("Expected current capture");
            assert.equal(captured.record.snapshot.text, "Preserved");
            assert.deepEqual(captured.record.snapshot.sources, [
              {
                environmentId,
                spaceId: created.page.spaceId,
                pageId: created.page.id,
                revision: 1,
                blockIds: [C.SpaceBlockId.make("future")],
              },
            ]);
            const digest = NodeCrypto.createHash("sha256")
              .update(serializeSpaceContextSnapshotForHash(captured.record))
              .digest("hex");
            assert.equal(captured.record.snapshot.contentHash, `sha256:${digest}`);

            assert.deepEqual(value(yield* call("t2_spaces_blocks_apply", input)), applied);
            assert.equal(
              failure(
                yield* call("t2_spaces_blocks_apply", {
                  ...input,
                  mutations: [{ kind: "insert", block: { ...block, toString: "changed" } }],
                }),
              )._tag,
              "SpaceMutationIdMismatchError",
            );
          }),
        ),
    );
  },
);

it.layer(Layer.merge(NodeServices.layer, NodePlatformCrypto.layer))(
  "Spaces MCP asset authority",
  (it) => {
    it.effect(
      "retains credential ownership and refuses read-only asset writes before catalog changes",
      () =>
        fixture((dbPath, stopCaller, request) =>
          Effect.gen(function* () {
            const input = {
              ...env,
              requestId: "owned",
              expectedBytes: pdf.length,
              mimeType: "application/pdf",
              mediaKind: "pdf",
              name: "report.pdf",
            };
            const grant = value(yield* call("t2_spaces_assets_upload_create", input));
            const upload = { ...env, uploadId: grant.uploadId };
            const other = {
              ...scope,
              requestNamespace: "another-credential",
              client: { ...scope.client!, sessionId: "other" },
            };
            for (const name of ["t2_spaces_assets_upload_get", "t2_spaces_assets_upload_finalize"])
              assert.equal(failure(yield* call(name, upload, other)).reason, "caller_mismatch");
            assert.equal(
              (yield* request(grant.relativeUrl, {
                method: "POST",
                headers: { "content-length": String(pdf.length) },
                body: new Uint8Array(pdf),
              })).status,
              204,
            );
            const reader = { ...scope, client: { ...scope.client!, access: "read-only" as const } };
            assert.equal(
              value(yield* call("t2_spaces_assets_upload_get", upload, reader)).state,
              "ready",
            );
            const asset = { ...env, assetId: grant.assetId };
            assert.equal(
              value(yield* call("t2_spaces_assets_get", asset, reader)).byteSize,
              pdf.length,
            );
            assert.equal(
              value(yield* call("t2_spaces_assets_read_url", asset, reader)).assetId,
              grant.assetId,
            );
            const observer = yield* Effect.acquireRelease(
              Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath, { readOnly: true })),
              (db) => Effect.sync(() => db.close()),
            );
            const before = observer.prepare("PRAGMA data_version").get();
            for (const [name, args] of [
              ["t2_spaces_assets_upload_create", { ...input, requestId: "denied" }],
              ["t2_spaces_assets_upload_finalize", upload],
            ] as const)
              assert.equal(failure(yield* call(name, args, reader)).code, "capability_denied");
            assert.deepEqual(observer.prepare("PRAGMA data_version").get(), before);
            const provider = {
              ...scope,
              client: undefined,
              thread: {
                threadId,
                providerSessionId: "provider",
                providerInstanceId: ProviderInstanceId.make("codex"),
              },
            };
            yield* stopCaller;
            assert.equal(
              (yield* call(
                "t2_spaces_assets_upload_create",
                { ...input, requestId: "ended" },
                provider,
              )).isError,
              true,
            );
            assert.deepEqual(observer.prepare("PRAGMA data_version").get(), before);
            assert.equal(
              observer.prepare("SELECT count(*) AS n FROM spaces_asset_uploads").get()!.n,
              1,
            );
            const longCaller = { ...scope, requestNamespace: "credential-".repeat(30) };
            const longGrant = value(
              yield* call("t2_spaces_assets_upload_create", input, longCaller),
            );
            assert.deepEqual(
              value(yield* call("t2_spaces_assets_upload_create", input, longCaller)),
              longGrant,
            );
            assert.notEqual(longGrant.uploadId, grant.uploadId);
            assert.equal(
              value(
                yield* call(
                  "t2_spaces_assets_upload_get",
                  { ...env, uploadId: longGrant.uploadId },
                  longCaller,
                ),
              ).state,
              "reserved",
            );
            const owners = observer.prepare("SELECT caller_id FROM spaces_asset_uploads").all();
            assert.isTrue(
              owners.every(
                (row) =>
                  typeof row.caller_id === "string" && Buffer.byteLength(row.caller_id) <= 128,
              ),
            );
          }),
        ),
    );
    it.effect("rejects disabled, missing capability and foreign-environment asset admission", () =>
      fixture(
        (dbPath) =>
          Effect.gen(function* () {
            const args = { ...env, assetId: "00000000-0000-4000-8000-000000000000" };
            const cases = [
              ["t2_spaces_assets_get", args],
              ["t2_spaces_assets_read_url", args],
              ["t2_spaces_assets_upload_get", { ...env, uploadId: args.assetId }],
              ["t2_spaces_assets_upload_finalize", { ...env, uploadId: args.assetId }],
              [
                "t2_spaces_assets_upload_create",
                {
                  ...env,
                  requestId: "disabled",
                  expectedBytes: pdf.length,
                  mimeType: "application/pdf",
                  mediaKind: "pdf",
                  name: "report.pdf",
                },
              ],
            ] as const;
            for (const [name, input] of cases)
              assert.equal((yield* call(name, input)).isError, true);
            assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(dbPath));
            const settings = yield* Settings.ServerSettingsService;
            yield* settings.updateSettings({ spacesEnabled: true });
            for (const [name, input] of cases) {
              assert.equal(
                failure(yield* call(name, input, { ...scope, capabilities: new Set() }))._tag,
                "McpCapabilityUnavailableError",
              );
              assert.equal(
                failure(yield* call(name, { ...input, environmentId: "other" }))._tag,
                "SpaceEnvironmentMismatchError",
              );
            }
            assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(dbPath));
          }),
        false,
      ),
    );
    it.effect(
      "never advertises source paths or accepts caller IDs, opaque extras or inline bytes",
      () =>
        fixture(() =>
          Effect.gen(function* () {
            const input = {
              ...env,
              requestId: "strict",
              expectedBytes: pdf.length,
              mimeType: "application/pdf",
              mediaKind: "pdf",
              name: "report.pdf",
            };
            for (const extra of [
              { callerId: "forged" },
              { path: "/DO_NOT_ECHO" },
              { bytes: [1] },
              JSON.parse('{"__proto__":{"secret":"DO_NOT_ECHO"}}'),
            ]) {
              const error = yield* call("t2_spaces_assets_upload_create", {
                ...input,
                ...extra,
              }).pipe(Effect.flip);
              const encoded = JSON.stringify(error);
              assert.isBelow(Buffer.byteLength(encoded), 2048);
              assert.notInclude(encoded, "DO_NOT_ECHO");
            }
            const service = yield* SpacesService.SpacesService;
            const grant = value(yield* call("t2_spaces_assets_upload_create", input));
            assert.deepEqual(value(yield* call("t2_spaces_assets_upload_create", input)), grant);
            assert.equal(
              failure(
                yield* call("t2_spaces_assets_upload_create", {
                  ...input,
                  expectedBytes: pdf.length + 1,
                }),
              ).reason,
              "intent_mismatch",
            );
            const base = { ...input, name: "" };
            const exact = {
              ...input,
              name: "x".repeat(1_048_576 - Buffer.byteLength(JSON.stringify(base))),
            };
            assert.equal(
              failure(yield* call("t2_spaces_assets_upload_create", exact)).reason,
              "invalid_input",
            );
            const tooLarge = yield* call("t2_spaces_assets_upload_create", {
              ...exact,
              name: exact.name + "x",
            }).pipe(Effect.flip);
            assert.isBelow(Buffer.byteLength(JSON.stringify(tooLarge)), 2048);
            assert.equal(
              failure(yield* call("t2_spaces_assets_get", { ...env, assetId: grant.assetId }))
                .reason,
              "not_found",
            );
            assert.equal(
              failure(yield* call("t2_spaces_assets_read_url", { ...env, assetId: grant.assetId }))
                .reason,
              "not_found",
            );
            assert.equal(
              (yield* service.getCapability(environmentId))?.features?.contextCapture,
              true,
            );
          }),
        ),
    );
  },
);

it.layer(Layer.merge(NodeServices.layer, NodePlatformCrypto.layer))(
  "Spaces asset SDK HTTP",
  (it) => {
    it.effect(
      "uses the installed SDK Client with registered HTTP tools and real signed byte reads",
      () =>
        fixture((_dbPath, _stopCaller, _request, withSdk) =>
          withSdk(async (sdk, request) => {
            const listed = await sdk.listTools();
            const create = listed.tools.find(
              (tool) => tool.name === "t2_spaces_assets_upload_create",
            );
            assert.equal(create?.annotations?.readOnlyHint, false);
            assert.equal(
              listed.tools.find((tool) => tool.name === "t2_spaces_assets_upload_finalize")
                ?.annotations?.readOnlyHint,
              false,
            );
            assert.equal(
              listed.tools.find((tool) => tool.name === "t2_spaces_assets_read_url")?.annotations
                ?.readOnlyHint,
              true,
            );
            const input = {
              ...env,
              requestId: "http-sdk",
              expectedBytes: pdf.length,
              mimeType: "application/pdf",
              mediaKind: "pdf",
              name: "report.pdf",
            };
            const grant = decodeAssetGrant(
              (await sdk.callTool({ name: "t2_spaces_assets_upload_create", arguments: input }))
                .structuredContent,
            );
            const repeat = decodeAssetGrant(
              (await sdk.callTool({ name: "t2_spaces_assets_upload_create", arguments: input }))
                .structuredContent,
            );
            assert.deepEqual(repeat, grant);
            const posted = await request(grant.relativeUrl, {
              method: "POST",
              headers: { "content-length": String(pdf.length) },
              body: new Uint8Array(pdf),
            });
            assert.equal(posted.status, 204);
            const upload = { ...env, uploadId: grant.uploadId };
            assert.equal(
              decodeAssetStatus(
                (await sdk.callTool({ name: "t2_spaces_assets_upload_get", arguments: upload }))
                  .structuredContent,
              ).state,
              "ready",
            );
            const metadata = decodeAssetMetadata(
              (await sdk.callTool({ name: "t2_spaces_assets_upload_finalize", arguments: upload }))
                .structuredContent,
            );
            const asset = { ...env, assetId: grant.assetId };
            assert.deepEqual(
              decodeAssetMetadata(
                (await sdk.callTool({ name: "t2_spaces_assets_get", arguments: asset }))
                  .structuredContent,
              ),
              metadata,
            );
            const signed = await sdk.callTool({
              name: "t2_spaces_assets_read_url",
              arguments: asset,
            });
            const url = decodeSignedUrl(signed.structuredContent).relativeUrl;
            const response = await request(url);
            assert.equal(response.status, 200);
            assert.deepEqual(new Uint8Array(await response.arrayBuffer()), pdf);
          }),
        ),
    );
    it.effect(
      "expires grants and URLs, honors disable, and refuses old asset generations after real collection",
      () =>
        fixture((_dbPath, _stopCaller, request) =>
          Effect.gen(function* () {
            const input = {
              ...env,
              requestId: "old-generation",
              expectedBytes: pdf.length,
              mimeType: "application/pdf",
              mediaKind: "pdf",
              name: "report.pdf",
            };
            const grant = value(yield* call("t2_spaces_assets_upload_create", input));
            assert.equal(
              (yield* request(grant.relativeUrl, {
                method: "POST",
                headers: { "content-length": String(pdf.length) },
                body: new Uint8Array(pdf),
              })).status,
              204,
            );
            const signed = value(
              yield* call("t2_spaces_assets_read_url", { ...env, assetId: grant.assetId }),
            );
            const service = yield* SpacesService.SpacesService;
            const settings = yield* Settings.ServerSettingsService;
            yield* settings.updateSettings({ spacesEnabled: false });
            assert.equal((yield* request(signed.relativeUrl)).status, 404);
            assert.equal(
              (yield* call("t2_spaces_assets_read_url", { ...env, assetId: grant.assetId }))
                .isError,
              true,
            );
            yield* settings.updateSettings({ spacesEnabled: true });
            assert.equal((yield* request(signed.relativeUrl)).status, 200);
            const idle = value(
              yield* call("t2_spaces_assets_upload_create", { ...input, requestId: "idle" }),
            );
            yield* TestClock.adjust("1 hour");
            assert.equal((yield* request(signed.relativeUrl)).status, 404);
            assert.equal(
              (yield* request(idle.relativeUrl, {
                method: "POST",
                headers: { "content-length": String(pdf.length) },
                body: new Uint8Array(pdf),
              })).status,
              404,
            );
            assert.equal(
              failure(
                yield* call("t2_spaces_assets_upload_finalize", {
                  ...env,
                  uploadId: idle.uploadId,
                }),
              ).reason,
              "expired",
            );
            for (const _step of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
              yield* service.maintainAssets;
            yield* TestClock.adjust("24 hours");
            const old = value(
              yield* call("t2_spaces_assets_read_url", { ...env, assetId: grant.assetId }),
            );
            yield* service.maintainAssets;
            assert.equal((yield* request(old.relativeUrl)).status, 404);
            const next = value(
              yield* call("t2_spaces_assets_upload_create", {
                ...input,
                requestId: "new-generation",
              }),
            );
            assert.equal(
              (yield* request(next.relativeUrl, {
                method: "POST",
                headers: { "content-length": String(pdf.length) },
                body: new Uint8Array(pdf),
              })).status,
              204,
            );
            assert.equal(
              failure(yield* call("t2_spaces_assets_get", { ...env, assetId: grant.assetId }))
                .reason,
              "not_found",
            );
            assert.equal(
              failure(yield* call("t2_spaces_assets_read_url", { ...env, assetId: grant.assetId }))
                .reason,
              "not_found",
            );
            const current = value(
              yield* call("t2_spaces_assets_read_url", { ...env, assetId: next.assetId }),
            );
            assert.equal((yield* request(old.relativeUrl)).status, 404);
            assert.equal((yield* request(current.relativeUrl)).status, 200);
          }),
        ),
    );
  },
);
