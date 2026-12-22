import * as Scope from "effect/Scope";
import * as Exit from "effect/Exit";
import { makeNoisePreviewDocument } from "../preview/NoisePreviewDocument.ts";
import { NOISE_PREVIEW_ORIGIN } from "@t3tools/shared/preview";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import {
  AssetAccessError,
  AssetCreateUrlInput,
  AssetCreateUrlResult,
  AssetPreviewTypeValidationError,
  AuthOrchestrationReadScope,
  AuthSessionId,
  CommandId,
  EventId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  SOURCE_CONTROL_MEDIA_ASSET,
  ThreadId,
  TurnItemId,
  WS_METHODS,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { PROJECT_FAVICON_FALLBACK_MARKER } from "@t3tools/shared/projectFavicon";
import { MCP_APP_MAX_HTML_BYTES } from "@t3tools/shared/mcpApp";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { RpcTest } from "effect/rpc";
import { HttpClientRequest, HttpClientResponse, HttpRouter, HttpServerResponse } from "effect/http";

import * as AssetSigner from "./AssetSigner.ts";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as RpcInstrumentation from "../observability/RpcInstrumentation.ts";
import * as WorkspacePreviewRevisions from "./WorkspacePreviewRevisions.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectStoreV2 from "../orchestration-v2/ProjectStore.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as Ws from "../ws.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { assetFileResponse, layerAssetRoute } from "../http.ts";
import {
  ASSET_ROUTE_PREFIX,
  issueAssetUrl,
  issueNoiseWorkspaceUrl,
  readMcpAppHtml,
  readWorkspaceChunk,
  resolveAsset,
} from "./AssetAccess.ts";
import * as NativeAppIconResolver from "./NativeAppIconResolver.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as GitHubDriver from "@t3tools/source-control-github/server/driver";
import { fakeSourceControlDriverInstance } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HttpClient from "effect/http/HttpClient";
import * as BuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import { sourceControlMediaResponse } from "./sourceControlMediaResponse.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";

const decodeCreateUrlInput = Schema.decodeEffect(AssetCreateUrlInput);
const decodeCreateUrlResult = Schema.decodeEffect(AssetCreateUrlResult);

const layerConfig = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-asset-access-test-",
});
const screenshotPng = new Uint8Array(24);
screenshotPng.set([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
]);
new DataView(screenshotPng.buffer).setUint32(16, 390);
new DataView(screenshotPng.buffer).setUint32(20, 844);
const screenshotItem = {
  id: TurnItemId.make("tool-screenshot"),
  type: "dynamic_tool" as const,
  threadId: ThreadId.make("thread-1"),
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed" as const,
  title: null,
  toolName: "mcp__t3-code__device_screenshot",
  input: { deviceId: "phone" },
  output: {
    content: [
      {
        type: "image",
        source: {
          type: "base64",
          media_type: "image/png",
          data: Buffer.from(screenshotPng).toString("base64"),
        },
      },
    ],
  },
  startedAt: DateTime.makeUnsafe("2026-10-05T00:00:00.000Z"),
  completedAt: DateTime.makeUnsafe("2026-10-05T00:00:01.000Z"),
  updatedAt: DateTime.makeUnsafe("2026-10-05T00:00:01.000Z"),
};

const oversizedScreenshotItem = {
  ...screenshotItem,
  id: TurnItemId.make("tool-screenshot-oversized"),
  output: {
    content: [
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "A".repeat(14 * 1024 * 1024) },
      },
    ],
  },
};

const gitHubMedia = sourceControlDefinitions.mediaUrl(
  "https://raw.githubusercontent.com/owner/repo/main/shot.png",
)!.definition;

/** Only GitHub's driver. */
const gitHubMediaDriver = (respond: (url: string) => Response) =>
  Layer.succeed(
    BuiltInDrivers.SourceControlDrivers,
    BuiltInDrivers.fromInstances([
      fakeSourceControlDriverInstance(gitHubMedia.kind, {
        pullRequests: null,
        fetchMedia: (request) =>
          Effect.sync(() =>
            HttpClientResponse.fromWeb(HttpClientRequest.get(request.url), respond(request.url)),
          ),
      }),
    ]),
  );

const codexInstanceId = ProviderInstanceId.make("codex");
const stubCodexAdapter = {
  instanceId: codexInstanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for asset access tests"),
} satisfies ProviderAdapter.ProviderAdapter["Service"];

const layerOrchestrator = Layer.effectDiscard(
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("asset-access:create-thread"),
      threadId: screenshotItem.threadId,
      projectId: ProjectId.make("project:asset-access"),
      title: "Asset Access",
      modelSelection: { instanceId: codexInstanceId, model: "gpt-5.1-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const eventSink = yield* EventSink.EventSinkV2;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("event:tool-screenshot"),
          type: "turn-item.updated",
          threadId: screenshotItem.threadId,
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: codexInstanceId,
          occurredAt: screenshotItem.startedAt,
          payload: screenshotItem,
        },
        {
          id: EventId.make("event:tool-screenshot-oversized"),
          type: "turn-item.updated",
          threadId: oversizedScreenshotItem.threadId,
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: codexInstanceId,
          occurredAt: oversizedScreenshotItem.startedAt,
          payload: oversizedScreenshotItem,
        },
      ],
    });
  }),
).pipe(
  Layer.provideMerge(
    ProviderReplayHarness.layerWithRegistry(
      { name: "asset-access" },
      ProviderAdapterRegistry.layerFromAdapters([stubCodexAdapter]),
      { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
    ),
  ),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const layerNoRepositoryIdentities = Layer.succeed(
  RepositoryIdentityResolver.RepositoryIdentityResolver,
  RepositoryIdentityResolver.RepositoryIdentityResolver.of({
    resolve: () => Effect.succeed(null),
  }),
);

const layerTest = Layer.mergeAll(
  TestClock.layer(),
  NodeHttpPlatform.layer,
  gitHubMediaDriver(() => new Response(null, { status: 404 })),
  layerNoRepositoryIdentities,
  layerConfig,
  WorkspacePaths.layer,
  ProjectFaviconResolver.layer.pipe(
    Layer.provide(WorkspacePaths.layer),
    Layer.provide(T3ProjectFileLoader.layer),
  ),
  NativeAppIconResolver.layer.pipe(Layer.provide(layerConfig)),
  AssetSigner.layer.pipe(
    Layer.provideMerge(ServerSecretStore.layer.pipe(Layer.provide(layerConfig))),
  ),
  WorkspacePreviewRevisions.layer,
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

it.layer(layerOrchestrator, { excludeTestServices: true })("AssetAccess", (it) => {
  describe("readMcpAppHtml", () => {
    it.effect("rejects snapshots one byte past the limit and much larger files", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-mcp-html-" });
        const file = path.join(directory, "app.html");
        const limit = MCP_APP_MAX_HTML_BYTES + 128 * 1024;
        for (const size of [limit + 1, limit * 2]) {
          yield* fileSystem.writeFile(file, new Uint8Array(size).fill(120));
          expect(yield* readMcpAppHtml(file)).toBeNull();
        }
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    );
  });

  it.effect("serves an image a tool returned inline from the stored item", () =>
    Effect.gen(function* () {
      const resource = {
        _tag: "tool-output-image" as const,
        threadId: screenshotItem.threadId,
        itemId: screenshotItem.id,
        index: 0,
      };
      const result = yield* issueAssetUrl({ resource });
      expect(result.imageDimensions).toEqual({ width: 390, height: 844 });
      const suffix = result.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
      const separator = suffix.indexOf("/");
      expect(yield* resolveAsset(suffix.slice(0, separator), suffix.slice(separator + 1))).toEqual({
        kind: "bytes",
        mimeType: "image/png",
        bytes: Buffer.from(screenshotPng),
      });
      const missing = yield* issueAssetUrl({ resource: { ...resource, index: 1 } }).pipe(
        Effect.flip,
      );
      expect(missing._tag).toBe("AssetWorkspaceAssetNotFoundError");
      const oversized = yield* issueAssetUrl({
        resource: { ...resource, itemId: oversizedScreenshotItem.id },
      }).pipe(Effect.flip);
      expect(oversized._tag).toBe("AssetWorkspaceAssetNotFoundError");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "assets.createUrls batches valid and missing resources in order with isolated per-item errors",
    () => {
      const sourceControlRepoLayer = Layer.succeed(
        SourceControlRepositoryService.SourceControlRepositoryService,
        {} as SourceControlRepositoryService.SourceControlRepositoryService["Service"],
      );
      const rpcLayer = Ws.layerAssetsCreateUrlWsRpc({
        sessionId: AuthSessionId.make("asset-batch-test"),
        subject: "desktop-bootstrap",
        method: "bearer-access-token",
        scopes: [AuthOrchestrationReadScope],
      }).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            layerTest,
            ProjectCloneTracker.layer.pipe(Layer.provide(sourceControlRepoLayer)),
            Layer.succeed(
              ProjectStoreV2.ProjectStoreV2,
              {} as ProjectStoreV2.ProjectStoreV2["Service"],
            ),
            Layer.succeed(
              KnownWorkspaces.KnownWorkspaces,
              {} as KnownWorkspaces.KnownWorkspaces["Service"],
            ),
            Layer.succeed(
              ProjectService.ProjectService,
              {} as ProjectService.ProjectService["Service"],
            ),
            Layer.succeed(
              ThreadManagementService.ThreadManagementService,
              {} as ThreadManagementService.ThreadManagementService["Service"],
            ),
            sourceControlRepoLayer,
          ),
        ),
        Layer.merge(RpcAuthorization.layer([AuthOrchestrationReadScope])),
        Layer.merge(
          RpcInstrumentation.makeRpcInstrumentationLayer({
            userAgent: undefined,
            surface: undefined,
          }),
        ),
      );
      return Effect.gen(function* () {
        const valid = {
          _tag: "tool-output-image" as const,
          threadId: screenshotItem.threadId,
          itemId: screenshotItem.id,
          index: 0,
        };
        const missing = { ...valid, index: 1 };
        const client = yield* RpcTest.makeClient(Ws.AssetsCreateUrlWsRpcGroup);
        const { results } = yield* client[WS_METHODS.assetsCreateUrls]({
          resources: [valid, missing, valid],
        });
        expect(results).toHaveLength(3);
        expect(results[0]).toMatchObject({ _tag: "ok" });
        expect(results[1]).toMatchObject({
          _tag: "err",
          error: { _tag: "AssetWorkspaceAssetNotFoundError" },
        });
        expect(results[2]).toMatchObject({ _tag: "ok" });
      }).pipe(Effect.provide(rpcLayer), Effect.scoped);
    },
  );

  it.effect("serves the background image published beside an environment theme", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { environmentThemesDir } = yield* ServerConfig.ServerConfig;
      yield* fs.makeDirectory(environmentThemesDir, { recursive: true });
      const imagePath = `${environmentThemesDir}/frieren.png`;
      yield* fs.writeFile(imagePath, screenshotPng);
      const result = yield* issueAssetUrl({
        resource: { _tag: "environment-theme-background", themeId: "frieren" },
      });
      const suffix = result.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
      const separator = suffix.indexOf("/");
      const token = suffix.slice(0, separator);
      const asset = yield* resolveAsset(token, suffix.slice(separator + 1));
      expect(asset).toMatchObject({ kind: "file", path: yield* fs.realPath(imagePath) });
      if (asset?.kind !== "file") return;
      const response = yield* assetFileResponse(asset);
      expect(response.headers["content-type"]).toBe("image/png");

      yield* fs.remove(imagePath);
      expect(yield* resolveAsset(token, suffix.slice(separator + 1))).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("issues exact URLs for media and browser documents outside the workspace", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-media-root-" });
      const outside = yield* fs.makeTempDirectoryScoped({ prefix: "t3-media-outside-" });
      for (const [name, mimeType] of [
        ["screenshot.png", "image/png"],
        ["recording.mp4", "video/mp4"],
        ["recording.webm", "video/webm"],
        ["report.html", "text/html"],
        ["report.pdf", "application/pdf"],
        ["notes.odt", "application/vnd.oasis.opendocument.text"],
        ["budget.ods", "application/vnd.oasis.opendocument.spreadsheet"],
        ["slides.odp", "application/vnd.oasis.opendocument.presentation"],
        ["notes.rtf", "application/rtf"],
        ["book.epub", "application/epub+zip"],
        ["analysis.ipynb", "application/x-ipynb+json"],
        ["tone.wav", "audio/wav"],
        ["tone.webm-audio", "audio/webm"],
        ["archive.zip", "application/zip"],
        ["archive.jar", "application/java-archive"],
        ["archive.tar", "application/x-tar"],
        ["archive.gz", "application/gzip"],
        ["archive.tgz", "application/gzip"],
        ["data.sqlite", "application/vnd.sqlite3"],
        ["data.sqlite3", "application/vnd.sqlite3"],
        ["data.db", "application/vnd.sqlite3"],
      ] as const) {
        const filePath = path.join(outside, name);
        yield* fs.writeFileString(filePath, "media");
        const canonicalFile = yield* fs.realPath(filePath);
        const result = yield* issueAssetUrl({
          resource: { _tag: "media-file", threadId: ThreadId.make("thread-1"), path: filePath },
          workspaceRoot: root,
        });
        const suffix = result.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
        const separator = suffix.indexOf("/");
        const token = suffix.slice(0, separator);
        expect(yield* resolveAsset(token, suffix.slice(separator + 1))).toMatchObject({
          kind: "file",
          path: canonicalFile,
          mimeType,
        });
        yield* fs.writeFileString(path.join(outside, "sibling.png"), "private sibling");
        if (name === "archive.zip") {
          const media = yield* issueAssetUrl(
            {
              resource: { _tag: "media-file", threadId: ThreadId.make("thread-1"), path: filePath },
              workspaceRoot: root,
            },
            "approved-key",
          );
          const deviceToken = media.relativeUrl.split("/").at(-2)!;
          expect(yield* resolveAsset(deviceToken, name)).toBeNull();
          expect(yield* resolveAsset(deviceToken, name, "different-key")).toBeNull();
          expect(yield* resolveAsset(deviceToken, name, "approved-key")).toMatchObject({
            path: canonicalFile,
          });
        }
        expect(yield* resolveAsset(token, "sibling.png")).toBeNull();
        expect(yield* resolveAsset(token, `../${name}`)).toBeNull();
        expect(yield* resolveAsset(`${token}tampered`, name)).toBeNull();
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("downloads any linked file with the same exact-file identity checks as media", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-download-root-" });
      const outside = yield* fs.makeTempDirectoryScoped({ prefix: "t3-download-outside-" });
      for (const name of [
        "data.csv",
        "report.docx",
        "sheet.xlsx",
        "slides.pptx",
        "archive.zip",
        "no-extension",
      ]) {
        for (const [directory, draft] of [
          [root, false],
          [outside, false],
          [root, true],
          [outside, true],
        ] as const) {
          const filePath = path.join(directory, name);
          yield* fs.writeFileString(filePath, "shared file bytes");
          const requested = directory === root ? name : filePath;
          const resource = draft
            ? {
                _tag: "draft-workspace-file" as const,
                cwd: root,
                path: requested,
                disposition: "attachment" as const,
              }
            : {
                _tag: "media-file" as const,
                threadId: ThreadId.make("thread-1"),
                path: requested,
                disposition: "attachment" as const,
              };
          const result = yield* issueAssetUrl({ resource, workspaceRoot: root });
          const suffix = result.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
          const separator = suffix.indexOf("/");
          const token = suffix.slice(0, separator);
          const asset = yield* resolveAsset(token, suffix.slice(separator + 1));
          expect(asset).toMatchObject({
            kind: "file",
            download: true,
            fileName: name,
            mimeType: "application/octet-stream",
          });
          if (asset?.kind !== "file") throw new Error("Expected a downloadable file");
          const response = HttpServerResponse.toWeb(yield* assetFileResponse(asset));
          expect(response.headers.get("content-disposition")).toContain("attachment;");
          expect(response.headers.get("content-type")).toBe("application/octet-stream");
          expect(yield* Effect.promise(() => response.text())).toBe("shared file bytes");
          expect(yield* resolveAsset(token, "sibling.docx")).toBeNull();
          expect(yield* resolveAsset(token, `../${name}`)).toBeNull();
          expect(yield* resolveAsset(`${token}tampered`, name)).toBeNull();
          yield* fs.rename(filePath, `${filePath}.original`);
          yield* fs.writeFileString(filePath, "replacement bytes");
          expect(yield* resolveAsset(token, name)).toBeNull();
        }
      }
      const directoryError = yield* issueAssetUrl({
        resource: {
          _tag: "media-file",
          threadId: ThreadId.make("thread-1"),
          path: root,
          disposition: "attachment",
        },
      }).pipe(Effect.flip);
      expect(directoryError._tag).toBe("AssetWorkspaceAssetNotFoundError");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("resolves relative media paths from the thread workspace, including outside it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-media-relative-" });
      const root = path.join(directory, "workspace");
      yield* fs.makeDirectory(root);
      for (const relativePath of ["screenshot.png", "../recording.mp4"]) {
        const filePath = path.resolve(root, relativePath);
        yield* fs.writeFileString(filePath, "media");
        const result = yield* issueAssetUrl({
          resource: { _tag: "media-file", threadId: ThreadId.make("thread-1"), path: relativePath },
          workspaceRoot: root,
        });
        const suffix = result.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
        const separator = suffix.indexOf("/");
        expect(
          yield* resolveAsset(suffix.slice(0, separator), suffix.slice(separator + 1)),
        ).toMatchObject({
          kind: "file",
          path: yield* fs.realPath(filePath),
        });
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("reads only one revision of a regular file inside the registered Noise workspace", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const root = path.join(dir, "workspace");
      const outside = path.join(dir, "other.bin");
      yield* fs.makeDirectory(root);
      const realRoot = yield* fs.realPath(root);
      const known = Layer.succeed(
        KnownWorkspaces.KnownWorkspaces,
        KnownWorkspaces.KnownWorkspaces.of({
          contains: (candidate) => Effect.succeed(candidate === realRoot),
          assertContains: () => Effect.void,
        }),
      );
      const file = path.join(root, "sample.bin");
      yield* fs.writeFile(file, Uint8Array.of(0, 127, 255));
      yield* fs.writeFile(outside, Uint8Array.of(42));
      const resource = { _tag: "draft-workspace-file", cwd: root, path: "sample.bin" } as const;
      const read = (offset: number, revision?: string) =>
        readWorkspaceChunk(
          { resource, offset, length: 2, ...(revision ? { revision } : {}) },
          root,
        ).pipe(Effect.provide(known));
      yield* fs.makeDirectory(path.join(root, "media"));
      yield* fs.writeFileString(path.join(root, "preview.html"), '<img src="media/icon.svg">');
      yield* fs.writeFileString(path.join(root, "media/icon.svg"), "<svg/>");
      yield* fs.writeFileString(path.join(root, "preview.css"), "body { color: green; }");
      yield* fs.writeFileString(path.join(root, "preview.js"), 'document.title = "Preview";');
      for (const entry of [
        { ...resource, path: "preview.html" },
        { ...resource, path: path.join(root, "preview.html") },
        { _tag: "media-file", threadId: ThreadId.make("thread"), path: "preview.html" },
        {
          _tag: "media-file",
          threadId: ThreadId.make("thread"),
          path: path.join(root, "preview.html"),
        },
        {
          _tag: "workspace-file",
          threadId: ThreadId.make("thread"),
          path: path.join(root, "preview.html"),
        },
      ] as const) {
        const page = yield* issueNoiseWorkspaceUrl(entry, root, "device").pipe(
          Effect.provide(known),
        );
        const token = page.relativeUrl.split("/").at(-2)!;
        expect(yield* resolveAsset(token, "preview.html")).toBeNull();
        expect(yield* resolveAsset(token, "preview.html", "other-device")).toBeNull();
        expect(yield* resolveAsset(token, "media/icon.svg", "device")).toMatchObject({
          path: path.join(realRoot, "media/icon.svg"),
        });
        expect(yield* resolveAsset(token, "preview.html", "device")).toMatchObject({
          path: path.join(realRoot, "preview.html"),
        });
        for (const name of ["preview.css", "preview.js"]) {
          expect(yield* resolveAsset(token, name, "device")).toMatchObject({
            path: path.join(realRoot, name),
          });
        }
        const lifetime = yield* Scope.fork(yield* Effect.scope);
        const document = yield* makeNoisePreviewDocument(
          new URL(page.relativeUrl, NOISE_PREVIEW_ORIGIN),
          "device",
          yield* Effect.abortSignal.pipe(Effect.provideService(Scope.Scope, lifetime)),
        );
        if (!document) throw new Error("Missing document");
        const loaded = yield* Effect.promise(() => document.read(page.relativeUrl, false));
        expect(loaded?.body.toString()).toContain('<img src="media/icon.svg">');
        expect(loaded?.headers["content-security-policy"]).toContain("sandbox");
        const sibling = yield* Effect.promise(() =>
          document.read("/api/assets/" + token + "/media/icon.svg", false),
        );
        expect(sibling?.body.toString()).toBe("<svg/>");
        expect(
          yield* Effect.promise(() => document.read("/api/assets/other/media/icon.svg", false)),
        ).toBeNull();
        yield* Scope.close(lifetime, Exit.void);
        yield* Effect.promise(() =>
          expect(document.read(page.relativeUrl, false)).rejects.toThrow(),
        );

        // Non-Noise/bridged sessions (context = undefined) also serve signed workspace and exact
        // media preview documents locally without exposing a relay host asset ticket to Host B.
        const bridgedPage = yield* issueAssetUrl({
          resource: {
            _tag: "workspace-file",
            threadId: ThreadId.make("thread"),
            path: "preview.html",
          },
          workspaceRoot: root,
        }).pipe(Effect.provide(known));
        const outsideHtml = path.join(dir, "outside.html");
        yield* fs.writeFileString(outsideHtml, "<p>outside</p>");
        const bridgedMedia = yield* issueAssetUrl({
          resource: {
            _tag: "media-file",
            threadId: ThreadId.make("thread"),
            path: outsideHtml,
          },
          workspaceRoot: root,
        }).pipe(Effect.provide(known));
        const bridgedLifetime = yield* Scope.fork(yield* Effect.scope);
        const bridgedSignal = yield* Effect.abortSignal.pipe(
          Effect.provideService(Scope.Scope, bridgedLifetime),
        );
        const bridgedDoc = yield* makeNoisePreviewDocument(
          new URL(bridgedPage.relativeUrl, NOISE_PREVIEW_ORIGIN),
          undefined,
          bridgedSignal,
        );
        if (!bridgedDoc) throw new Error("Missing bridged workspace document");
        expect(
          (yield* Effect.promise(() =>
            bridgedDoc.read(bridgedPage.relativeUrl, false),
          ))?.body.toString(),
        ).toContain('<img src="media/icon.svg">');
        const bridgedMediaDoc = yield* makeNoisePreviewDocument(
          new URL(bridgedMedia.relativeUrl, NOISE_PREVIEW_ORIGIN),
          undefined,
          bridgedSignal,
        );
        if (!bridgedMediaDoc) throw new Error("Missing bridged media document");
        expect(
          (yield* Effect.promise(() =>
            bridgedMediaDoc.read(bridgedMedia.relativeUrl, false),
          ))?.body.toString(),
        ).toBe("<p>outside</p>");
        // Noise-scoped tokens must still be rejected when verified with context = undefined.
        const rejectedNoiseDoc = yield* makeNoisePreviewDocument(
          new URL(page.relativeUrl, NOISE_PREVIEW_ORIGIN),
          undefined,
          bridgedSignal,
        );
        expect(
          yield* Effect.promise(() =>
            rejectedNoiseDoc
              ? rejectedNoiseDoc.read(page.relativeUrl, false)
              : Promise.resolve(null),
          ),
        ).toBeNull();
        yield* Scope.close(bridgedLifetime, Exit.void);
      }
      const first = yield* read(0);
      expect(first.data).toEqual(Uint8Array.of(0, 127));
      expect(first.totalBytes).toBe(3);
      const last = yield* read(2, first.revision);
      expect(last).toEqual({ revision: first.revision, totalBytes: 3, data: Uint8Array.of(255) });
      expect((yield* read(2).pipe(Effect.flip))._tag).toBe("AttachmentTransferError");
      yield* fs.writeFile(path.join(root, "replacement"), Uint8Array.of(4, 5, 6));
      yield* fs.rename(path.join(root, "replacement"), file);
      expect((yield* read(2, first.revision).pipe(Effect.flip))._tag).toBe(
        "AttachmentTransferError",
      );
      for (const resource of [
        { _tag: "media-file", threadId: ThreadId.make("thread"), path: outside },
        { _tag: "media-file", threadId: ThreadId.make("thread"), path: "../other.bin" },
        { _tag: "draft-workspace-file", cwd: root, path: outside },
      ] as const) {
        expect(
          (yield* readWorkspaceChunk({ resource, offset: 0 }, root).pipe(Effect.provide(known)))
            .data,
        ).toEqual(Uint8Array.of(42));
        const download = yield* issueNoiseWorkspaceUrl(
          { ...resource, disposition: "attachment" },
          root,
          "device",
        ).pipe(Effect.provide(known));
        const token = download.relativeUrl.split("/").at(-2)!;
        expect(yield* resolveAsset(token, "other.bin", "device")).toMatchObject({
          path: yield* fs.realPath(outside),
          download: true,
        });
        expect(yield* resolveAsset(token, "source.bin", "device")).toBeNull();
        expect(yield* resolveAsset(token, "other.bin", "other-device")).toBeNull();
      }
      for (const [cwd, requestedPath] of [
        [dir, "other.bin"],
        [root, "../other.bin"],
      ] as const) {
        expect(
          (yield* issueNoiseWorkspaceUrl(
            { ...resource, cwd, path: requestedPath },
            cwd,
            "device",
          ).pipe(Effect.provide(known), Effect.flip))._tag,
        ).toMatch(/^AssetWorkspace/);
        expect(
          (yield* readWorkspaceChunk(
            { resource: { ...resource, cwd, path: requestedPath }, offset: 0 },
            cwd,
          ).pipe(Effect.provide(known), Effect.flip))._tag,
        ).toMatch(/^AssetWorkspace/);
      }
      expect(
        (yield* readWorkspaceChunk(
          {
            resource: { _tag: "workspace-file", threadId: ThreadId.make("thread"), path: outside },
            offset: 0,
          },
          root,
        ).pipe(Effect.provide(known), Effect.flip))._tag,
      ).toBe("AssetWorkspaceAssetNotFoundError");
      if (symlinksSupported) {
        const alias = path.join(root, "alias.bin");
        yield* fs.symlink(outside, alias);
        expect(
          (yield* readWorkspaceChunk(
            {
              resource: { _tag: "media-file", threadId: ThreadId.make("thread"), path: alias },
              offset: 0,
            },
            root,
          ).pipe(Effect.provide(known))).data,
        ).toEqual(Uint8Array.of(42));
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps Noise HTML outside the workspace limited to one file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const root = path.join(dir, "workspace");
      yield* fs.makeDirectory(root);
      const realRoot = yield* fs.realPath(root);
      const known = Layer.succeed(
        KnownWorkspaces.KnownWorkspaces,
        KnownWorkspaces.KnownWorkspaces.of({
          contains: (candidate) => Effect.succeed(candidate === realRoot),
          assertContains: () => Effect.void,
        }),
      );
      const outside = path.join(dir, "outside.html");
      yield* fs.writeFileString(outside, '<script src="private.js"></script>');
      yield* fs.writeFileString(path.join(dir, "private.js"), "private");
      const cases = [{ requested: outside, canonical: outside }];
      if (symlinksSupported) {
        const alias = path.join(root, "alias.html");
        yield* fs.symlink(outside, alias);
        cases.push({ requested: alias, canonical: outside });
        const inside = path.join(root, "inside.html");
        yield* fs.writeFileString(inside, "<h1>Inside</h1>");
        const outsideAlias = path.join(dir, "inside-alias.html");
        yield* fs.symlink(inside, outsideAlias);
        cases.push({ requested: outsideAlias, canonical: inside });
      }
      for (const { requested, canonical } of cases) {
        for (const resource of [
          { _tag: "media-file", threadId: ThreadId.make("thread"), path: requested },
          { _tag: "draft-workspace-file", cwd: root, path: requested },
        ] as const) {
          const page = yield* issueNoiseWorkspaceUrl(resource, root, "device").pipe(
            Effect.provide(known),
          );
          const token = page.relativeUrl.split("/").at(-2)!;
          const fileName = path.basename(canonical);
          expect(yield* resolveAsset(token, fileName, "device")).toMatchObject({
            path: yield* fs.realPath(canonical),
          });
          expect(yield* resolveAsset(token, "private.js", "device")).toBeNull();
          expect(yield* resolveAsset(token, fileName, "other-device")).toBeNull();
        }
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("previews draft audio and video from relative workspace paths", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-draft-media-" });
      for (const [name, mimeType] of [
        ["video.mp4", "video/mp4"],
        ["audio.wav", "audio/wav"],
      ] as const) {
        const filePath = path.join(root, name);
        yield* fs.writeFileString(filePath, "media bytes");
        const result = yield* issueAssetUrl({
          resource: { _tag: "draft-workspace-file", cwd: root, path: name },
          workspaceRoot: root,
        });
        expect(result.fileRevision).toEqual(expect.any(String));
        const suffix = result.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
        const separator = suffix.indexOf("/");
        const token = suffix.slice(0, separator);
        const asset = yield* resolveAsset(token, suffix.slice(separator + 1));
        expect(asset).toMatchObject({ kind: "file", path: yield* fs.realPath(filePath), mimeType });
        if (asset?.kind !== "file") throw new Error("Expected draft media file");
        for (const [range, status, body] of [
          [undefined, 200, "media bytes"],
          ["bytes=2-5", 206, "dia "],
        ] as const) {
          const resolved = yield* resolveAsset(token, suffix.slice(separator + 1));
          if (resolved?.kind !== "file") throw new Error("Expected draft media file");
          const response = HttpServerResponse.toWeb(yield* assetFileResponse(resolved, range));
          expect(response.status).toBe(status);
          expect(response.headers.get("content-type")).toBe(mimeType);
          expect(response.headers.get("content-length")).toBe(String(body.length));
          if (range) expect(response.headers.get("content-range")).toBe("bytes 2-5/11");
          expect(yield* Effect.promise(() => response.text())).toBe(body);
        }
        for (const requestedPath of [
          name === "video.mp4" ? "audio.wav" : "video.mp4",
          `../${name}`,
        ]) {
          expect(yield* resolveAsset(token, requestedPath)).toBeNull();
        }
        expect(yield* resolveAsset(`${token}tampered`, name)).toBeNull();
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "rejects draft media escapes and disallowed types without enabling non-draft media",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-draft-boundary-" });
        const root = path.join(directory, "workspace");
        yield* fs.makeDirectory(root);
        for (const name of ["video.mp4", "audio.wav", "secret.txt"]) {
          yield* fs.writeFileString(path.join(root, name), "workspace bytes");
          yield* fs.writeFileString(path.join(directory, name), "outside bytes");
        }
        for (const [requestedPath, tag] of [
          ["../video.mp4", "AssetWorkspacePathValidationError"],
          ["../audio.wav", "AssetWorkspacePathValidationError"],
          ["secret.txt", "AssetPreviewTypeValidationError"],
        ] as const) {
          const error = yield* issueAssetUrl({
            resource: { _tag: "draft-workspace-file", cwd: root, path: requestedPath },
            workspaceRoot: root,
          }).pipe(Effect.flip);
          expect(error._tag).toBe(tag);
        }
        for (const name of ["video.mp4", "audio.wav"]) {
          const error = yield* issueAssetUrl({
            resource: { _tag: "workspace-file", threadId: ThreadId.make("thread-1"), path: name },
            workspaceRoot: root,
          }).pipe(Effect.flip);
          expect(error._tag).toBe("AssetPreviewTypeValidationError");
        }
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.skipIf(!symlinksSupported)(
    "serves only the target file through a folder linked in from outside the workspace",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-linked-folder-" });
        const root = path.join(directory, "workspace");
        const outside = path.join(directory, "files");
        yield* fs.makeDirectory(root);
        yield* fs.makeDirectory(path.join(outside, "specs"), { recursive: true });
        yield* fs.writeFileString(path.join(outside, "specs", "diagram.png"), "png bytes");
        yield* fs.writeFileString(path.join(outside, "specs", "page.html"), "<p>page</p>");
        yield* fs.writeFileString(path.join(outside, "specs", "style.css"), "p {}");
        yield* fs.symlink(outside, path.join(root, "_files"));

        for (const resource of [
          {
            _tag: "workspace-file",
            threadId: ThreadId.make("thread-1"),
            path: "_files/specs/diagram.png",
          },
          { _tag: "draft-workspace-file", cwd: root, path: "_files/specs/diagram.png" },
          {
            _tag: "workspace-file",
            threadId: ThreadId.make("thread-1"),
            path: "_files/specs/page.html",
          },
        ] as const) {
          const result = yield* issueAssetUrl({ resource, workspaceRoot: root });
          const suffix = result.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
          const separator = suffix.indexOf("/");
          const token = suffix.slice(0, separator);
          const fileName = path.basename(resource.path);
          expect(yield* resolveAsset(token, fileName)).toMatchObject({
            kind: "file",
            path: yield* fs.realPath(path.join(outside, "specs", fileName)),
          });
          // The grant covers the one file, never its neighbours.
          expect(yield* resolveAsset(token, "style.css")).toBeNull();
        }
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["media-file", "draft-workspace-file"] as const)(
    "resolves home-relative %s paths independently of the workspace",
    (tag) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-media-home-" });
        const home = path.join(directory, "var", "home", "alice");
        const filePath = path.join(home, "Downloads", "repro.mp4");
        yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });
        yield* fs.writeFileString(filePath, "recording bytes");
        const canonicalFile = yield* fs.realPath(filePath);
        yield* Effect.gen(function* () {
          for (const workspaceRoot of [
            path.join(home, "project"),
            path.join(directory, "srv", "project"),
            undefined,
          ]) {
            if (workspaceRoot) yield* fs.makeDirectory(workspaceRoot, { recursive: true });
            for (const requestedPath of ["~/Downloads/repro.mp4", "~\\Downloads/repro.mp4"]) {
              const result = yield* issueAssetUrl({
                resource: {
                  ...(tag === "media-file"
                    ? { _tag: tag, threadId: ThreadId.make("thread-1") }
                    : { _tag: tag, cwd: workspaceRoot ?? directory }),
                  path: requestedPath,
                },
                ...(workspaceRoot ? { workspaceRoot } : {}),
              });
              const suffix = result.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
              const separator = suffix.indexOf("/");
              const asset = yield* resolveAsset(
                suffix.slice(0, separator),
                suffix.slice(separator + 1),
              );
              expect(asset).toMatchObject({
                kind: "file",
                path: canonicalFile,
                mimeType: "video/mp4",
              });
              if (asset?.kind !== "file") throw new Error("Expected a resolved home media file");
              const response = HttpServerResponse.toWeb(yield* assetFileResponse(asset));
              expect(yield* Effect.promise(() => response.text())).toBe("recording bytes");
            }
          }
        }).pipe(Effect.provideService(HostProcess.HomeDirectory, home));
      }).pipe(Effect.provide(layerTest)),
  );

  // Resolving `file://attacker.test/share/cat.jpg` from an agent's markdown sent the
  // Windows user's NTLM credentials to attacker.test.
  it.effect("never resolves a network media path outside the thread's project", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const resolved: Array<string> = [];
      const recordingFileSystem = FileSystem.FileSystem.of({
        ...fs,
        realPath: (requestedPath) => {
          resolved.push(requestedPath);
          return Effect.fail(
            PlatformError.systemError({
              _tag: "NotFound",
              module: "FileSystem",
              method: "realPath",
              pathOrDescriptor: requestedPath,
            }),
          );
        },
      });
      const share = "//nas.test/share/project";
      for (const resource of [
        {
          _tag: "media-file",
          threadId: ThreadId.make("thread-1"),
          path: "//attacker.test/s/a.png",
        },
        { _tag: "draft-workspace-file", cwd: share, path: "//attacker.test/s/a.png" },
        { _tag: "media-file", threadId: ThreadId.make("thread-1"), path: `${share}/a.png` },
      ] as const) {
        const error = yield* issueAssetUrl({ resource, workspaceRoot: share }).pipe(
          Effect.provideService(FileSystem.FileSystem, recordingFileSystem),
          Effect.flip,
        );
        expect(error._tag).toBe("AssetWorkspaceAssetNotFoundError");
      }
      expect(resolved).toEqual([path.resolve(`${share}/a.png`)]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.skipIf(!symlinksSupported)(
    "rejects non-previewable files, disguised targets, and directories",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-media-validation-" });
        for (const name of ["report.md", "secret.txt", "secret.%70ng", "secret.png#private.txt"]) {
          const filePath = path.join(root, name);
          yield* fs.writeFileString(filePath, "not media");
          const error = yield* issueAssetUrl({
            resource: { _tag: "media-file", threadId: ThreadId.make("thread-1"), path: filePath },
          }).pipe(Effect.flip);
          expect(error).toBeInstanceOf(AssetPreviewTypeValidationError);
        }
        const disguisedPath = path.join(root, "disguised.png");
        yield* fs.symlink(path.join(root, "secret.txt"), disguisedPath);
        const disguisedError = yield* issueAssetUrl({
          resource: {
            _tag: "media-file",
            threadId: ThreadId.make("thread-1"),
            path: disguisedPath,
          },
        }).pipe(Effect.flip);
        expect(disguisedError).toBeInstanceOf(AssetPreviewTypeValidationError);
        const directoryPath = path.join(root, "directory.png");
        yield* fs.makeDirectory(directoryPath);
        const directoryError = yield* issueAssetUrl({
          resource: {
            _tag: "media-file",
            threadId: ThreadId.make("thread-1"),
            path: directoryPath,
          },
        }).pipe(Effect.flip);
        expect(directoryError._tag).toBe("AssetWorkspaceAssetNotFoundError");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.skipIf(!symlinksSupported)(
    "serves a linked workspace file only while its target is previewable",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-link-" }));
        yield* fs.writeFileString(path.join(root, "page.xhtml"), "<html/>");
        yield* fs.writeFileString(path.join(root, "real.pdf"), "%PDF-1.4");
        const link = path.join(root, "report.pdf");
        const issue = issueAssetUrl({
          resource: {
            _tag: "workspace-file",
            threadId: ThreadId.make("thread-1"),
            path: "report.pdf",
          },
          workspaceRoot: root,
        });
        const resolveIssued = (relativeUrl: string) => {
          const suffix = relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
          const separator = suffix.indexOf("/");
          return resolveAsset(suffix.slice(0, separator), suffix.slice(separator + 1));
        };

        yield* fs.symlink(path.join(root, "page.xhtml"), link);
        expect((yield* issue.pipe(Effect.flip))._tag).toBe("AssetPreviewTypeValidationError");

        yield* fs.remove(link);
        yield* fs.symlink(path.join(root, "real.pdf"), link);
        const issued = yield* issue;
        expect(yield* resolveIssued(issued.relativeUrl)).toMatchObject({
          path: path.join(root, "real.pdf"),
        });

        yield* fs.remove(link);
        yield* fs.symlink(path.join(root, "page.xhtml"), link);
        expect(yield* resolveIssued(issued.relativeUrl)).toBeNull();
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.skipIf(!symlinksSupported)("does not issue URLs for server state files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const stateFile = path.join(config.secretsDir, "example.bin");
      yield* fs.makeDirectory(config.secretsDir, { recursive: true });
      yield* fs.writeFile(stateFile, new Uint8Array(32).fill(7));
      yield* fs.writeFileString(config.dbPath, "SQLite format 3");
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-media-state-" });
      const alias = path.join(root, "alias");
      yield* fs.symlink(stateFile, alias);
      const threadId = ThreadId.make("thread-1");
      for (const resource of [
        { _tag: "media-file", threadId, path: stateFile, disposition: "attachment" },
        { _tag: "media-file", threadId, path: alias, disposition: "attachment" },
        {
          _tag: "media-file",
          threadId,
          path: path.join(config.secretsDir, "..", "secrets", "example.bin"),
          disposition: "attachment",
        },
        { _tag: "media-file", threadId, path: config.dbPath },
        { _tag: "draft-workspace-file", cwd: config.stateDir, path: "statev2.sqlite" },
        {
          _tag: "draft-workspace-file",
          cwd: config.stateDir,
          path: "statev2.sqlite",
          disposition: "attachment",
        },
      ] as const) {
        const error = yield* issueAssetUrl({ resource }).pipe(Effect.flip);
        expect(error._tag).toBe("AssetWorkspaceAssetNotFoundError");
      }

      const registered = yield* fs.realPath(config.baseDir);
      const denied = yield* readWorkspaceChunk(
        {
          resource: { _tag: "draft-workspace-file", cwd: config.baseDir, path: stateFile },
          offset: 0,
        },
        config.baseDir,
      ).pipe(
        Effect.provide(
          Layer.succeed(
            KnownWorkspaces.KnownWorkspaces,
            KnownWorkspaces.KnownWorkspaces.of({
              contains: (candidate) => Effect.succeed(candidate === registered),
              assertContains: () => Effect.void,
            }),
          ),
        ),
        Effect.flip,
      );
      expect(denied._tag).toBe("AssetWorkspaceAssetNotFoundError");

      const icon = path.join(config.baseDir, "icon.png");
      yield* fs.symlink(stateFile, icon);
      yield* fs.writeFileString(path.join(config.baseDir, "page.html"), '<img src="icon.png">');
      const page = yield* issueAssetUrl({
        resource: { _tag: "draft-workspace-file", cwd: config.baseDir, path: "page.html" },
      });
      const pageToken = page.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length).split("/")[0]!;
      expect(yield* resolveAsset(pageToken, "icon.png")).toBeNull();
      const faviconError = yield* issueAssetUrl({
        resource: { _tag: "project-favicon", cwd: root },
        projectFaviconPath: icon,
      }).pipe(Effect.flip);
      expect(faviconError._tag).toBe("AssetProjectFaviconNotFoundError");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("serves the fallback favicon when project favicon resolution times out", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-favicon-timeout-" });
      const started = yield* Deferred.make<void>();
      const hangingResolver = ProjectFaviconResolver.ProjectFaviconResolver.of({
        invalidate: () => Effect.void,
        resolvePath: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
      });
      const fiber = yield* issueAssetUrl({
        resource: { _tag: "project-favicon", cwd: root },
      }).pipe(
        Effect.provideService(ProjectFaviconResolver.ProjectFaviconResolver, hangingResolver),
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.await(started);
      yield* TestClock.adjust("5 seconds");
      const result = yield* Fiber.join(fiber);
      expect(result.sourcePath).toBeUndefined();
      expect(decodeURIComponent(result.relativeUrl.split("/").at(-1)!)).toBe(
        PROJECT_FAVICON_FALLBACK_MARKER,
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.skipIf(!symlinksSupported)(
    "binds media URLs to the canonical target and rejects symlink substitution",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-media-symlink-" });
        const filePath = path.join(root, "actual.svg");
        const aliasPath = path.join(root, "alias.png");
        const replacementPath = path.join(root, "other.svg");
        yield* fs.writeFileString(filePath, "<svg/>");
        yield* fs.writeFileString(replacementPath, "<svg>private</svg>");
        yield* fs.symlink(filePath, aliasPath);
        const canonicalFile = yield* fs.realPath(filePath);
        const result = yield* issueAssetUrl({
          resource: { _tag: "media-file", threadId: ThreadId.make("thread-1"), path: aliasPath },
        });
        const suffix = result.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
        const separator = suffix.indexOf("/");
        const token = suffix.slice(0, separator);
        const name = suffix.slice(separator + 1);
        const expected = { kind: "file", path: canonicalFile, mimeType: "image/svg+xml" };
        expect(yield* resolveAsset(token, name)).toMatchObject(expected);
        yield* fs.remove(aliasPath);
        yield* fs.symlink(replacementPath, aliasPath);
        expect(yield* resolveAsset(token, name)).toMatchObject(expected);
        yield* fs.remove(filePath);
        yield* fs.symlink(replacementPath, filePath);
        expect(yield* resolveAsset(token, name)).toBeNull();
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.skipIf(!symlinksSupported)(
    "keeps full and partial responses bound to the file opened during resolution",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-media-open-file-" });
        const filePath = path.join(root, "recording.mp4");
        const savedPath = path.join(root, "saved.mp4");
        const secretPath = path.join(root, "secret.txt");
        yield* fs.writeFileString(filePath, "0123456789");
        yield* fs.writeFileString(secretPath, "private information");
        const result = yield* issueAssetUrl({
          resource: { _tag: "media-file", threadId: ThreadId.make("thread-1"), path: filePath },
        });
        const suffix = result.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
        const separator = suffix.indexOf("/");
        for (const [range, expected, status] of [
          [undefined, "0123456789", 200],
          ["bytes=2-5", "2345", 206],
        ] as const) {
          const asset = yield* resolveAsset(
            suffix.slice(0, separator),
            suffix.slice(separator + 1),
          );
          if (asset?.kind !== "file") throw new Error("Expected a resolved media file");

          yield* fs.rename(filePath, savedPath);
          yield* fs.symlink(secretPath, filePath);
          const response = HttpServerResponse.toWeb(yield* assetFileResponse(asset, range));
          expect(response.status).toBe(status);
          expect(response.headers.get("content-length")).toBe(String(expected.length));
          expect(yield* Effect.promise(() => response.text())).toBe(expected);
          yield* fs.remove(filePath);
          yield* fs.rename(savedPath, filePath);
        }
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("versions media by file changes rather than by re-signing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-media-revision-" });
      const filePath = path.join(root, "recording.mp4");
      const firstTime = DateTime.toDateUtc(DateTime.makeUnsafe(1_000_000));
      const secondTime = DateTime.toDateUtc(DateTime.makeUnsafe(2_000_000));
      yield* fs.writeFileString(filePath, "original");
      yield* fs.utimes(filePath, firstTime, firstTime);
      const input = {
        resource: {
          _tag: "media-file" as const,
          threadId: ThreadId.make("thread-1"),
          path: filePath,
        },
      };
      const original = yield* issueAssetUrl(input);
      expect(original.fileRevision).toEqual(expect.any(String));

      yield* TestClock.adjust("1 minute");
      const renewed = yield* issueAssetUrl(input);
      expect(renewed.relativeUrl).not.toBe(original.relativeUrl);
      expect(renewed.fileRevision).toBe(original.fileRevision);

      yield* fs.writeFileString(filePath, "modified");
      yield* fs.utimes(filePath, secondTime, secondTime);
      const edited = yield* issueAssetUrl(input);
      expect(edited.fileRevision).not.toBe(original.fileRevision);

      const replacement = path.join(root, "replacement.mp4");
      yield* fs.writeFileString(replacement, "modified");
      yield* fs.utimes(replacement, secondTime, secondTime);
      yield* fs.rename(replacement, filePath);
      const replaced = yield* issueAssetUrl(input);
      expect(replaced.fileRevision).not.toBe(edited.fileRevision);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps in-place edits readable but requires a new URL after atomic replacement", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-media-replacement-" });
      const filePath = path.join(root, "recording.mp4");
      yield* fs.writeFileString(filePath, "original");
      const input = {
        resource: {
          _tag: "media-file" as const,
          threadId: ThreadId.make("thread-1"),
          path: filePath,
        },
      };
      const original = yield* issueAssetUrl(input);
      const suffix = original.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
      const separator = suffix.indexOf("/");
      const token = suffix.slice(0, separator);
      const name = suffix.slice(separator + 1);
      yield* fs.writeFileString(filePath, "in-place edit");
      const edited = yield* resolveAsset(token, name);
      if (edited?.kind !== "file") throw new Error("Expected the edited media file");
      const editedResponse = HttpServerResponse.toWeb(yield* assetFileResponse(edited));
      expect(yield* Effect.promise(() => editedResponse.text())).toBe("in-place edit");

      const replacement = path.join(root, "replacement.mp4");
      yield* fs.writeFileString(replacement, "replacement");
      yield* fs.rename(replacement, filePath);
      expect(yield* resolveAsset(token, name)).toBeNull();

      const renewed = yield* issueAssetUrl(input);
      const renewedSuffix = renewed.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
      const renewedSeparator = renewedSuffix.indexOf("/");
      const renewedAsset = yield* resolveAsset(
        renewedSuffix.slice(0, renewedSeparator),
        renewedSuffix.slice(renewedSeparator + 1),
      );
      if (renewedAsset?.kind !== "file") throw new Error("Expected the replacement media file");
      const renewedResponse = HttpServerResponse.toWeb(yield* assetFileResponse(renewedAsset));
      expect(yield* Effect.promise(() => renewedResponse.text())).toBe("replacement");
      yield* fs.remove(filePath);
      expect(
        yield* resolveAsset(
          renewedSuffix.slice(0, renewedSeparator),
          renewedSuffix.slice(renewedSeparator + 1),
        ),
      ).toBeNull();
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.skipIf(!symlinksSupported)(
    "serves an HTML preview's files from the page's own folder only",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const site = path.join(root, "site");
        for (const directory of ["site/img", "src", "templates"]) {
          yield* fs.makeDirectory(path.join(root, directory), { recursive: true });
        }
        for (const name of [
          "site/page.html",
          "site/app.js",
          "site/img/logo.png",
          "src/main.js",
          "templates/page.html",
        ]) {
          yield* fs.writeFileString(path.join(root, name), "fixture");
        }
        yield* fs.symlink(path.join(root, "src", "main.js"), path.join(site, "main.js"));
        yield* fs.symlink(path.join(root, "src"), path.join(site, "vendor"));
        yield* fs.symlink(path.join(site, "app.js"), path.join(site, "alias.js"));
        yield* fs.symlink(
          path.join(root, "templates", "page.html"),
          path.join(site, "linked.html"),
        );

        const tokenFor = Effect.fn(function* (entry: string) {
          const result = yield* issueAssetUrl({
            resource: {
              _tag: "workspace-file",
              threadId: ThreadId.make("thread-1"),
              path: path.join(site, entry),
            },
            workspaceRoot: root,
          });
          const suffix = result.relativeUrl.slice(ASSET_ROUTE_PREFIX.length + 1);
          return suffix.slice(0, suffix.indexOf("/"));
        });
        const token = yield* tokenFor("page.html");
        for (const name of ["page.html", "app.js", "alias.js", "img/logo.png"]) {
          expect(yield* resolveAsset(token, name), name).toMatchObject({ kind: "file" });
        }
        for (const name of ["main.js", "vendor/main.js", "linked.html"]) {
          expect(yield* resolveAsset(token, name), name).toBeNull();
        }

        // The opened page may itself be a link; the files it loads still come from its folder.
        const linkedToken = yield* tokenFor("linked.html");
        expect(yield* resolveAsset(linkedToken, "linked.html")).toMatchObject({
          path: yield* fs.realPath(path.join(root, "templates", "page.html")),
        });
        expect(yield* resolveAsset(linkedToken, "app.js")).toMatchObject({ kind: "file" });
        expect(yield* resolveAsset(linkedToken, "main.js")).toBeNull();
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("issues workspace URLs that resolve the entry file and sibling assets", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-asset-workspace-",
      });
      const htmlPath = path.join(root, "report.html");
      const cssPath = path.join(root, "report.css");
      yield* fileSystem.writeFileString(htmlPath, '<link rel="stylesheet" href="report.css">');
      yield* fileSystem.writeFileString(cssPath, "body { color: red; }");
      yield* fileSystem.writeFileString(path.join(root, ".env"), "SECRET=value");
      const canonicalHtmlPath = yield* fileSystem.realPath(htmlPath);
      const canonicalCssPath = yield* fileSystem.realPath(cssPath);

      const result = yield* issueAssetUrl({
        resource: {
          _tag: "workspace-file",
          threadId: ThreadId.make("thread-1"),
          path: htmlPath,
        },
        workspaceRoot: root,
      });
      const suffix = result.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
      const separatorIndex = suffix.indexOf("/");
      const token = suffix.slice(0, separatorIndex);

      expect(yield* resolveAsset(token, "report.html")).toEqual({
        kind: "file",
        path: canonicalHtmlPath,
        renderIntent: "file-preview",
      });
      expect(yield* resolveAsset(token, "report.css")).toEqual({
        kind: "file",
        path: canonicalCssPath,
        renderIntent: "file-preview",
      });
      yield* fileSystem.makeDirectory(path.join(root, "clips"));
      for (const mediaName of ["clips/clip.mp4", "clips/clip.webm", "clips/clip.mp3"]) {
        const mediaPath = path.join(root, mediaName);
        yield* fileSystem.writeFileString(mediaPath, "media bytes");
        expect(yield* resolveAsset(token, mediaName)).toMatchObject({
          kind: "file",
          path: yield* fileSystem.realPath(mediaPath),
        });
      }
      for (const extension of ["otf", "ttf", "woff", "woff2"]) {
        const fontName = `preview.${extension}`;
        const fontPath = path.join(root, fontName);
        yield* fileSystem.writeFileString(fontPath, "font bytes");
        const canonicalFontPath = yield* fileSystem.realPath(fontPath);
        for (const resource of [
          { _tag: "workspace-file" as const, threadId: ThreadId.make("thread-1"), path: htmlPath },
          { _tag: "draft-workspace-file" as const, cwd: root, path: "report.html" },
        ]) {
          const url = yield* issueAssetUrl({ resource, workspaceRoot: root });
          const suffix = url.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
          expect(yield* resolveAsset(suffix.slice(0, suffix.indexOf("/")), fontName)).toEqual({
            kind: "file",
            path: canonicalFontPath,
            renderIntent: "file-preview",
          });
        }
      }
      expect(yield* resolveAsset(token, "../secret.txt")).toBeNull();
      expect(yield* resolveAsset(token, ".env")).toBeNull();
      expect(yield* resolveAsset(`${token}tampered`, "report.html")).toBeNull();

      const reportsDirectory = path.join(root, ".reports");
      yield* fileSystem.makeDirectory(path.join(reportsDirectory, ".cache"), { recursive: true });
      const dotHtmlPath = path.join(reportsDirectory, "report.html");
      const dotCssPath = path.join(reportsDirectory, "report.css");
      yield* fileSystem.writeFileString(dotHtmlPath, "<h1>Quarterly report</h1>");
      yield* fileSystem.writeFileString(dotCssPath, "body { color: red; }");
      yield* fileSystem.writeFileString(path.join(reportsDirectory, ".cache", "hidden.css"), "");
      const dotUrl = yield* issueAssetUrl({
        resource: {
          _tag: "workspace-file",
          threadId: ThreadId.make("thread-1"),
          path: dotHtmlPath,
        },
        workspaceRoot: root,
      });
      const dotSuffix = dotUrl.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
      const dotToken = dotSuffix.slice(0, dotSuffix.indexOf("/"));
      expect(yield* resolveAsset(dotToken, "report.html")).toEqual({
        kind: "file",
        path: yield* fileSystem.realPath(dotHtmlPath),
        renderIntent: "file-preview",
      });
      expect(yield* resolveAsset(dotToken, "report.css")).toEqual({
        kind: "file",
        path: yield* fileSystem.realPath(dotCssPath),
        renderIntent: "file-preview",
      });
      expect(yield* resolveAsset(dotToken, ".cache/hidden.css")).toBeNull();
      for (const extension of [
        "odt",
        "ods",
        "odp",
        "rtf",
        "epub",
        "ipynb",
        "zip",
        "jar",
        "tar",
        "gz",
        "tgz",
        "sqlite",
        "sqlite3",
        "db",
        "docx",
        "xlsx",
        "pptx",
        "bmp",
        "heic",
        "tif",
        "tiff",
        "weba",
        "mmd",
        "mermaid",
      ]) {
        const siblingName = `private.${extension}`;
        yield* fileSystem.writeFileString(path.join(root, siblingName), "private sibling");
        for (const resource of [
          { _tag: "workspace-file" as const, threadId: ThreadId.make("thread-1"), path: htmlPath },
          { _tag: "draft-workspace-file" as const, cwd: root, path: "report.html" },
        ]) {
          const url = yield* issueAssetUrl({ resource, workspaceRoot: root });
          const suffix = url.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
          expect(yield* resolveAsset(suffix.slice(0, suffix.indexOf("/")), siblingName)).toBeNull();
        }
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("moves an HTML preview's revision only for the page and the files it requested", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-asset-revision-" });
      const pages = path.join(root, "pages");
      yield* fileSystem.makeDirectory(pages);
      // Coarse kernel clocks can stamp two quick same-size writes alike, so each edit gets its own mtime.
      let editedAt = 1_000;
      const write = (name: string, text: string) =>
        Effect.gen(function* () {
          const target = path.join(pages, name);
          const timestamp = DateTime.toDateUtc(DateTime.makeUnsafe(++editedAt * 1_000));
          yield* fileSystem.writeFileString(target, text);
          yield* fileSystem.utimes(target, timestamp, timestamp);
        });
      yield* write("a.html", '<link rel="stylesheet" href="a.css"><script src="late.js"></script>');
      yield* write("a.css", "body { color: red; }");
      yield* write("b.html", "<h1>b</h1>");
      const mint = (name: string) =>
        issueAssetUrl({
          resource: {
            _tag: "workspace-file",
            threadId: ThreadId.make("thread-1"),
            path: path.join(pages, name),
          },
          workspaceRoot: root,
        });
      const load = Effect.fn(function* (name: string, requests: ReadonlyArray<string>) {
        const { relativeUrl } = yield* mint(name);
        const suffix = relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
        for (const request of requests) {
          yield* resolveAsset(suffix.slice(0, suffix.indexOf("/")), request);
        }
      });
      const revisions = Effect.fn(function* () {
        return [(yield* mint("a.html")).fileRevision, (yield* mint("b.html")).fileRevision];
      });

      // Two tabs each load a page; a.html also asks for a script that does not exist yet.
      const opened = yield* revisions();
      expect(opened[0]).toBeDefined();
      expect(opened[1]).not.toBe(opened[0]);
      yield* load("a.html", ["a.html", "a.css", "late.js"]);
      yield* load("b.html", ["b.html"]);
      expect(yield* revisions()).toEqual(opened);

      // Files no page asked for leave both previews alone.
      yield* write("unrelated.css", "p {}");
      yield* fileSystem.writeFileString(path.join(root, "notes.md"), "notes");
      expect(yield* revisions()).toEqual(opened);

      // An edit to one page leaves the page beside it alone.
      yield* write("b.html", "<h1>B</h1>");
      const afterPageEdit = yield* revisions();
      expect(afterPageEdit[0]).toBe(opened[0]);
      expect(afterPageEdit[1]).not.toBe(opened[1]);

      // A same-size edit to a requested stylesheet reloads only the page that uses it.
      yield* write("a.css", "body { color: blue }");
      const afterStyleEdit = yield* revisions();
      expect(afterStyleEdit[0]).not.toBe(afterPageEdit[0]);
      expect(afterStyleEdit[1]).toBe(afterPageEdit[1]);

      // So does a requested file that appears, and one that goes away.
      yield* write("late.js", "document.title = 'late';");
      const afterCreate = yield* revisions();
      expect(afterCreate[0]).not.toBe(afterStyleEdit[0]);
      yield* fileSystem.remove(path.join(pages, "a.css"));
      const afterRemove = yield* revisions();
      expect(afterRemove[0]).not.toBe(afterCreate[0]);
      expect(afterRemove[1]).toBe(afterPageEdit[1]);

      // Overlapping mints after one edit agree, so the edit reloads the page once.
      yield* write("late.js", "document.title = 'later';");
      const overlapping = yield* Effect.all(
        Array.from({ length: 8 }, () => mint("a.html")),
        { concurrency: "unbounded" },
      );
      expect(new Set(overlapping.map((minted) => minted.fileRevision)).size).toBe(1);
      expect(overlapping[0]?.fileRevision).not.toBe(afterRemove[0]);

      // A page that loads more files than are tracked falls back to the client's own reloads.
      yield* load(
        "b.html",
        Array.from(
          { length: WorkspacePreviewRevisions.MAX_TRACKED_FILES_PER_DOCUMENT },
          (_, index) => `chunk-${index}.js`,
        ),
      );
      expect((yield* mint("b.html")).fileRevision).toBeUndefined();
      expect((yield* mint("a.html")).fileRevision).toBe(overlapping[0]?.fileRevision);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("rejects workspace files outside the authorized root", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-asset-root-",
      });
      const outside = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-asset-outside-",
      });
      const htmlPath = path.join(outside, "report.html");
      yield* fileSystem.writeFileString(htmlPath, "<p>outside</p>");

      const error = yield* issueAssetUrl({
        resource: {
          _tag: "workspace-file",
          threadId: ThreadId.make("thread-1"),
          path: htmlPath,
        },
        workspaceRoot: root,
      }).pipe(Effect.flip);
      expect(error.message).toBe("Workspace file path must be relative to the project root.");
      expect(error).toMatchObject({
        _tag: "AssetWorkspacePathValidationError",
        resource: {
          _tag: "workspace-file",
          threadId: "thread-1",
          path: htmlPath,
        },
      });
      expect(error.cause).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("issues URLs the contracts accept for images in deeply nested folders", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-asset-deep-" });
      const directory = path.join(root, ...Array.from({ length: 8 }, () => "d".repeat(100)));
      yield* fileSystem.makeDirectory(directory, { recursive: true });
      const filePath = path.join(directory, "diagram.png");
      yield* fileSystem.writeFileString(filePath, "png bytes");
      const input = yield* decodeCreateUrlInput({
        resource: { _tag: "workspace-file", threadId: "thread-1", path: filePath },
      });
      const result = yield* issueAssetUrl({ ...input, workspaceRoot: root });
      yield* decodeCreateUrlResult(result);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("issues exact workspace URLs for every non-HTML preview", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-asset-image-workspace-",
      });
      const assetsDirectory = path.join(root, "assets");
      yield* fileSystem.makeDirectory(assetsDirectory, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(assetsDirectory, "private.docx"),
        "private document",
      );
      for (const extension of [
        "pdf",
        "odt",
        "ods",
        "odp",
        "rtf",
        "epub",
        "ipynb",
        "png",
        "bmp",
        "heic",
        "tif",
        "tiff",
        "docx",
        "xlsx",
        "pptx",
        "ttf",
        "otf",
        "woff",
        "woff2",
        "zip",
        "jar",
        "tar",
        "gz",
        "tgz",
        "sqlite",
        "sqlite3",
        "db",
      ]) {
        const name = `preview.${extension}`;
        const filePath = path.join(assetsDirectory, name);
        const siblingName = `other.${extension}`;
        yield* fileSystem.writeFileString(filePath, "preview");
        yield* fileSystem.writeFileString(
          path.join(assetsDirectory, siblingName),
          "private sibling",
        );
        const canonicalPath = yield* fileSystem.realPath(filePath);
        for (const resource of [
          {
            _tag: "workspace-file" as const,
            threadId: ThreadId.make("thread-1"),
            path: filePath,
          },
          { _tag: "draft-workspace-file" as const, cwd: root, path: `assets/${name}` },
        ]) {
          const result = yield* issueAssetUrl({ resource, workspaceRoot: root });
          const suffix = result.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
          const token = suffix.slice(0, suffix.indexOf("/"));
          expect(yield* resolveAsset(token, name)).toEqual({ kind: "file", path: canonicalPath });
          expect(yield* resolveAsset(token, siblingName)).toBeNull();
          expect(yield* resolveAsset(token, "private.docx")).toBeNull();
          expect(yield* resolveAsset(token, `../${name}`)).toBeNull();
        }
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("previews workspace files with leading dots and fragment characters", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-preview-literal-" });
      const directory = path.join(root, "..assets#archive");
      yield* fileSystem.makeDirectory(directory);

      for (const name of [
        "icon#v2.png",
        "report#draft.pdf",
        "report.docx",
        "workbook.xlsx",
        "slides.pptx",
        "notes.odt",
        "budget.ods",
        "slides.odp",
        "notes.rtf",
        "book.epub",
        "analysis.ipynb",
        "specimen.ttf",
        "specimen.otf",
        "specimen.woff",
        "specimen.woff2",
        "image.bmp",
        "image.heic",
        "image.tif",
        "image.tiff",
      ]) {
        const filePath = path.join(directory, name);
        yield* fileSystem.writeFileString(filePath, "preview fixture");
        const canonicalFile = yield* fileSystem.realPath(filePath);
        const result = yield* issueAssetUrl({
          resource: {
            _tag: "workspace-file",
            threadId: ThreadId.make("thread-1"),
            path: filePath,
          },
          workspaceRoot: root,
        });
        const suffix = result.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
        const token = suffix.slice(0, suffix.indexOf("/"));

        expect(yield* resolveAsset(token, name)).toEqual({ kind: "file", path: canonicalFile });
        if (name.endsWith(".png")) {
          expect(yield* resolveAsset(token, "other.png")).toBeNull();
        }
      }

      const disguisedPath = path.join(root, "image.png#notes.txt");
      yield* fileSystem.writeFileString(disguisedPath, "not an image");
      const error = yield* issueAssetUrl({
        resource: {
          _tag: "workspace-file",
          threadId: ThreadId.make("thread-1"),
          path: disguisedPath,
        },
        workspaceRoot: root,
      }).pipe(Effect.flip);
      expect(error).toBeInstanceOf(AssetPreviewTypeValidationError);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("signs MCP render intent only for inline HTML attachments", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(config.attachmentsDir, { recursive: true });
      for (const extension of ["html", "pdf"]) {
        const attachmentId = `thread-1-00000000-0000-4000-8000-000000000031-${extension}`;
        yield* fs.writeFileString(
          path.join(config.attachmentsDir, `${attachmentId}.${extension}`),
          "capture",
        );
        for (const disposition of ["inline", "attachment"] as const) {
          const result = yield* issueAssetUrl({
            resource: {
              _tag: "attachment",
              attachmentId,
              disposition,
              renderIntent: "mcp-app",
              mcpAppDocumentId: "00000000-0000-4000-8000-000000000001",
            },
          });
          const suffix = result.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
          const separator = suffix.indexOf("/");
          const asset = yield* resolveAsset(
            suffix.slice(0, separator),
            suffix.slice(separator + 1),
          );
          if (asset?.kind !== "file") throw new Error("Expected attachment file");
          const renderIntent = "renderIntent" in asset ? asset.renderIntent : undefined;
          expect(renderIntent).toBe(
            extension === "html" && disposition === "inline" ? "mcp-app" : undefined,
          );
          expect("mcpAppDocumentProof" in asset ? asset.mcpAppDocumentProof : undefined).toBe(
            result.mcpAppDocumentProof,
          );
          if (renderIntent === "mcp-app") {
            expect(result.mcpAppDocumentProof).toBeTruthy();
            const other = yield* issueAssetUrl({
              resource: {
                _tag: "attachment",
                attachmentId,
                disposition,
                renderIntent: "mcp-app",
                mcpAppDocumentId: "00000000-0000-4000-8000-000000000002",
              },
            });
            expect(other.mcpAppDocumentProof).not.toBe(result.mcpAppDocumentProof);
          }
          const token = suffix.slice(0, separator);
          const [payload, signature] = token.split(".");
          const claims = JSON.parse(Buffer.from(payload!, "base64url").toString("utf8"));
          claims.renderIntent = claims.renderIntent ? undefined : "mcp-app";
          const tampered = `${Buffer.from(JSON.stringify(claims)).toString("base64url")}.${signature}`;
          expect(yield* resolveAsset(tampered, suffix.slice(separator + 1))).toBeNull();
        }
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("serves document attachments inline when a viewer requests it", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true });
      for (const [extension, mimeType] of [
        ["pdf", "application/pdf"],
        ["svg", "image/svg+xml"],
        ["bmp", "image/bmp"],
        ["ttf", "font/ttf"],
        ["otf", "font/otf"],
        ["woff", "font/woff"],
        ["woff2", "font/woff2"],
        ["weba", "audio/webm"],
        ["zip", "application/zip"],
        ["jar", "application/java-archive"],
        ["tar", "application/x-tar"],
        ["gz", "application/gzip"],
        ["tgz", "application/gzip"],
        ["sqlite", "application/vnd.sqlite3"],
        ["sqlite3", "application/vnd.sqlite3"],
        ["db", "application/vnd.sqlite3"],
      ] as const) {
        const attachmentId = `thread-1-00000000-0000-4000-8000-000000000001-${extension}`;
        const attachmentPath = path.join(config.attachmentsDir, `${attachmentId}.${extension}`);
        yield* fileSystem.writeFile(attachmentPath, new Uint8Array([1, 2, 3]));

        const result = yield* issueAssetUrl({
          resource: {
            _tag: "attachment",
            attachmentId,
            fileName: `report.${extension}`,
            mimeType: "text/html",
            disposition: "inline",
          },
        });
        const suffix = result.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
        const separatorIndex = suffix.indexOf("/");

        expect(
          yield* resolveAsset(suffix.slice(0, separatorIndex), suffix.slice(separatorIndex + 1)),
        ).toEqual({
          kind: "file",
          path: attachmentPath,
          fileName: `report.${extension}`,
          mimeType,
        });
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps inline requests for other attachment types as downloads", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const attachmentId = "thread-1-00000000-0000-4000-8000-000000000002-7z";
      const attachmentPath = path.join(config.attachmentsDir, `${attachmentId}.7z`);
      yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true });
      yield* fileSystem.writeFile(attachmentPath, new Uint8Array([1, 2, 3]));

      const result = yield* issueAssetUrl({
        resource: {
          _tag: "attachment",
          attachmentId,
          fileName: "archive.7z",
          mimeType: "text/html",
          disposition: "inline",
        },
      });
      const suffix = result.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
      const separatorIndex = suffix.indexOf("/");

      expect(
        yield* resolveAsset(suffix.slice(0, separatorIndex), suffix.slice(separatorIndex + 1)),
      ).toMatchObject({ kind: "file", path: attachmentPath, download: true });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("ignores a client-named document type for image attachments", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const attachmentId = "thread-1-00000000-0000-4000-8000-000000000003";
      const attachmentPath = path.join(config.attachmentsDir, `${attachmentId}.png`);
      yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true });
      yield* fileSystem.writeFile(attachmentPath, screenshotPng);

      const result = yield* issueAssetUrl({
        resource: { _tag: "attachment", attachmentId, mimeType: "text/html" },
      });
      const suffix = result.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
      const separatorIndex = suffix.indexOf("/");

      expect(
        yield* resolveAsset(suffix.slice(0, separatorIndex), suffix.slice(separatorIndex + 1)),
      ).toEqual({ kind: "file", path: attachmentPath });
    }).pipe(Effect.provide(layerTest)),
  );
  it.effect("issues project favicon capabilities with a signed fallback", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-asset-favicon-",
      });
      const faviconPath = path.join(root, "favicon.svg");
      const initialFavicon = "<svg>a</svg>";
      const updatedFavicon = "<svg>b</svg>";
      expect(updatedFavicon).toHaveLength(initialFavicon.length);
      yield* fileSystem.writeFileString(faviconPath, initialFavicon);
      const canonicalFaviconPath = yield* fileSystem.realPath(faviconPath);

      const faviconResult = yield* issueAssetUrl({
        resource: { _tag: "project-favicon", cwd: root },
      });
      expect(faviconResult.sourcePath).toBe("favicon.svg");
      expect(faviconResult.relativeUrl).toMatch(/\/v[0-9a-f]{64}-favicon\.svg$/);
      expect(
        yield* issueAssetUrl({
          resource: { _tag: "project-favicon", cwd: root },
        }),
      ).toEqual(faviconResult);
      const faviconSuffix = faviconResult.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
      const faviconSeparatorIndex = faviconSuffix.indexOf("/");
      expect(
        yield* resolveAsset(
          faviconSuffix.slice(0, faviconSeparatorIndex),
          faviconSuffix.slice(faviconSeparatorIndex + 1),
        ),
      ).toEqual({ kind: "file", path: canonicalFaviconPath });

      yield* fileSystem.writeFileString(faviconPath, updatedFavicon);
      const updatedFaviconResult = yield* issueAssetUrl({
        resource: { _tag: "project-favicon", cwd: root },
      });
      expect(
        updatedFaviconResult.relativeUrl.slice(updatedFaviconResult.relativeUrl.lastIndexOf("/")),
      ).not.toBe(faviconResult.relativeUrl.slice(faviconResult.relativeUrl.lastIndexOf("/")));

      yield* fileSystem.remove(faviconPath);
      const fallbackResult = yield* issueAssetUrl({
        resource: { _tag: "project-favicon", cwd: root },
      });
      expect(fallbackResult.relativeUrl.endsWith(`/${PROJECT_FAVICON_FALLBACK_MARKER}`)).toBe(true);
      expect(fallbackResult.sourcePath).toBeUndefined();
      const fallbackSuffix = fallbackResult.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
      const fallbackSeparatorIndex = fallbackSuffix.indexOf("/");
      expect(
        yield* resolveAsset(
          fallbackSuffix.slice(0, fallbackSeparatorIndex),
          fallbackSuffix.slice(fallbackSeparatorIndex + 1),
        ),
      ).toBeNull();
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("serves a host's credentialed media through that host's driver", () => {
    const fetched: Array<{
      url: string;
      headers: Readonly<Record<string, string>>;
      repository?: string;
    }> = [];
    const url = "https://github.com/owner/repo/blob/main/docs/shot.png";
    const media = sourceControlDefinitions.mediaUrl(url)!;
    const instance = fakeSourceControlDriverInstance(media.definition.kind, {
      pullRequests: null,
      fetchMedia: (request) =>
        Effect.sync(() => {
          fetched.push(request);
          return HttpClientResponse.fromWeb(
            HttpClientRequest.get(request.url),
            new Response("bytes", { status: 206, headers: { "content-length": "5" } }),
          );
        }),
    });
    const layerDrivers = Layer.succeed(
      BuiltInDrivers.SourceControlDrivers,
      BuiltInDrivers.fromInstances([instance]),
    );
    // Clients that predate `repository` get the checkout's.
    const layerIdentities = Layer.succeed(
      RepositoryIdentityResolver.RepositoryIdentityResolver,
      RepositoryIdentityResolver.RepositoryIdentityResolver.of({
        resolve: () =>
          Effect.succeed({
            canonicalKey: "github.com/owner/repo",
            locator: { source: "git-remote", remoteName: "origin", remoteUrl: "" },
            provider: media.definition.kind,
            owner: "owner",
            name: "repo",
          }),
      }),
    );
    return Effect.gen(function* () {
      // Every client and server release spells the resource this way on the wire.
      const { resource } = yield* decodeCreateUrlInput({
        resource: { _tag: "github-media", cwd: "/repo", url },
      });
      const issued = yield* issueAssetUrl({ resource });
      const suffix = issued.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
      const separator = suffix.indexOf("/");
      const asset = yield* resolveAsset(suffix.slice(0, separator), suffix.slice(separator + 1));
      expect(asset).toEqual({
        kind: "source-control-media",
        url: media.fetchUrl,
        cwd: "/repo",
        expiresAt: issued.expiresAt,
      });
      if (asset?.kind !== "source-control-media") return;

      const response = yield* sourceControlMediaResponse(asset, {
        range: "bytes=0-4",
        cookie: "session",
      });
      expect(fetched).toEqual([
        { url: media.fetchUrl, headers: { range: "bytes=0-4" }, repository: "owner/repo" },
      ]);
      expect(response.status).toBe(206);
      // The upstream sent no type, so it comes from the file name the host gave the media.
      expect(response.headers["content-type"]).toBe("image/png");
      expect(response.headers["content-length"]).toBe("5");

      // A pull request's own repository wins over the checkout it is shown in.
      yield* sourceControlMediaResponse({ ...asset, repository: "enterprise/private" }, {});
      expect(fetched.at(-1)?.repository).toBe("enterprise/private");
    }).pipe(Effect.provide(Layer.mergeAll(layerTest, layerDrivers, layerIdentities)));
  });

  it.effect("sends the client to media its host's driver will not fetch", () => {
    const url = `https://gitlab.example.test/team/app/uploads/${"0".repeat(32)}/demo.mp4`;
    const media = sourceControlDefinitions.mediaUrl(url)!;
    const layerDrivers = Layer.succeed(
      BuiltInDrivers.SourceControlDrivers,
      BuiltInDrivers.fromInstances([
        fakeSourceControlDriverInstance(media.definition.kind, {
          pullRequests: null,
          fetchMedia: () => Effect.succeed(null),
        }),
      ]),
    );
    return Effect.gen(function* () {
      const response = yield* sourceControlMediaResponse(
        { url: media.fetchUrl, cwd: "/repo", repository: "team/app", expiresAt: 0 },
        {},
      );
      expect(response.status).toBe(302);
      expect(response.headers.location).toBe(url);
    }).pipe(
      Effect.provide(Layer.mergeAll(layerTest, layerDrivers, layerNoRepositoryIdentities)),
      Effect.scoped,
    );
  });

  it.effect("refuses media no host keeps behind a credential, without echoing the URL", () =>
    Effect.gen(function* () {
      const encodeAssetAccessError = Schema.encodeEffect(Schema.fromJsonString(AssetAccessError));

      for (const url of [
        "https://example.com/shot.png",
        "https://example.com/shot.png?token=private-media-token",
        // Claimed by no host on this build: clients then load it directly.
        "https://source.tanstack.com/acme/app/assets/shot.png",
      ]) {
        const error = yield* issueAssetUrl({
          resource: { _tag: SOURCE_CONTROL_MEDIA_ASSET, cwd: "/repo", url },
        }).pipe(Effect.flip);
        expect(error._tag).toBe("AssetGitHubMediaUrlValidationError");
        const encoded = yield* encodeAssetAccessError(error);
        expect(encoded).not.toContain(url);
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "forwards conditional validators and returns upstream 304 through the real GitHub media driver",
    () => {
      const seenRequests: Array<{
        readonly url: string;
        readonly ifNoneMatch?: string;
        readonly ifModifiedSince?: string;
        readonly cookie?: string;
      }> = [];
      let githubAttachmentCacheControl = "private, max-age=120";
      const oid = "5a8f16132efe3eb67a8dea335571beac2745147010dabcedde78dbe708e6bccd";
      const lfsPointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize 24\n`;
      // A GitHub user-attachment URL has no file extension, so a 304 without content-type would
      // previously fail with 415 before returning Not Modified, and a redirect -> 304 without
      // Location previously caused real drivers to return null -> 502.
      const attachmentUrl =
        "https://github.com/user-attachments/assets/1a1842fb-6383-492f-873c-57aa0033fa6c";

      const layerRealDrivers = Layer.effect(
        BuiltInDrivers.SourceControlDrivers,
        Effect.map(GitHubDriver.driver.make, (driver) => BuiltInDrivers.fromInstances([driver])),
      ).pipe(
        Layer.provide(
          Layer.mergeAll(
            TestSourceControlHost.layer({
              process: {
                run: () =>
                  Effect.succeed(
                    TestSourceControlHost.processOutput("", {
                      exitCode: ChildProcessSpawner.ExitCode(1),
                    }),
                  ),
              },
            }),
            SourceControlRateLimit.layer,
            FeatureFlags.layerTest(),
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Effect.sync(() => {
                  seenRequests.push({
                    url: request.url,
                    ...(request.headers["if-none-match"]
                      ? { ifNoneMatch: request.headers["if-none-match"] }
                      : {}),
                    ...(request.headers["if-modified-since"]
                      ? { ifModifiedSince: request.headers["if-modified-since"] }
                      : {}),
                    ...(request.headers.cookie ? { cookie: request.headers.cookie } : {}),
                  });
                  const target = new URL(request.url);
                  if (request.url === attachmentUrl) {
                    return HttpClientResponse.fromWeb(
                      request,
                      new Response(null, {
                        status: 302,
                        headers: { location: "https://objects.example.com/gh-signed" },
                      }),
                    );
                  }
                  if (target.hostname === "objects.example.com") {
                    return HttpClientResponse.fromWeb(
                      request,
                      new Response(null, {
                        status: 304,
                        headers: {
                          etag: '"gh-v1"',
                          "last-modified": "Mon, 01 Jan 2026 00:00:00 GMT",
                          "cache-control": githubAttachmentCacheControl,
                        },
                      }),
                    );
                  }
                  if (
                    target.hostname === "raw.githubusercontent.com" &&
                    target.pathname.endsWith("/lfs.png")
                  ) {
                    return HttpClientResponse.fromWeb(
                      request,
                      new Response(lfsPointer, {
                        status: 200,
                        headers: { "content-type": "text/plain; charset=utf-8" },
                      }),
                    );
                  }
                  if (target.hostname === "media.githubusercontent.com") {
                    return HttpClientResponse.fromWeb(
                      request,
                      new Response(null, {
                        status: 304,
                        headers: {
                          etag: '"gh-lfs-v1"',
                          "cache-control": "private, max-age=120",
                        },
                      }),
                    );
                  }
                  if (target.hostname === "raw.githubusercontent.com") {
                    return HttpClientResponse.fromWeb(
                      request,
                      new Response(null, {
                        status: 304,
                        headers: {
                          etag: '"gh-raw-v1"',
                          "cache-control": "private, max-age=120",
                        },
                      }),
                    );
                  }
                  return HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }));
                }),
              ),
            ),
          ),
        ),
      );

      return Effect.gen(function* () {
        const revalidated = yield* sourceControlMediaResponse(
          { url: attachmentUrl, cwd: "/repo", repository: "owner/repo", expiresAt: 3_600_000 },
          {
            "if-none-match": '"gh-v1"',
            "if-modified-since": "Mon, 01 Jan 2026 00:00:00 GMT",
            cookie: "secret-cookie",
          },
        );
        expect(seenRequests.slice(-2)).toEqual([
          {
            url: attachmentUrl,
            ifNoneMatch: '"gh-v1"',
            ifModifiedSince: "Mon, 01 Jan 2026 00:00:00 GMT",
          },
          {
            url: "https://objects.example.com/gh-signed",
            ifNoneMatch: '"gh-v1"',
            ifModifiedSince: "Mon, 01 Jan 2026 00:00:00 GMT",
          },
        ]);
        expect(revalidated.status).toBe(304);
        expect(revalidated.headers["etag"]).toBe('"gh-v1"');
        expect(revalidated.headers["last-modified"]).toBe("Mon, 01 Jan 2026 00:00:00 GMT");
        // User-attachment URLs are immutable, so fresh 304 keeps the signed URL's lifetime.
        expect(revalidated.headers["cache-control"]).toBe("private, max-age=3600");
        expect(revalidated.headers["x-content-type-options"]).toBe("nosniff");

        const mutableRevalidated = yield* sourceControlMediaResponse(
          {
            url: "https://raw.githubusercontent.com/owner/repo/main/shot.png",
            cwd: "/repo",
            repository: "owner/repo",
            expiresAt: 3_600_000,
          },
          { "if-none-match": '"gh-raw-v1"' },
        );
        expect(mutableRevalidated.status).toBe(304);
        expect(mutableRevalidated.headers["etag"]).toBe('"gh-raw-v1"');
        expect(mutableRevalidated.headers["cache-control"]).toBe("private, max-age=120");

        const lfsRevalidated = yield* sourceControlMediaResponse(
          {
            url: "https://raw.githubusercontent.com/owner/repo/HEAD/art/lfs.png",
            cwd: "/repo",
            repository: "owner/repo",
            expiresAt: 3_600_000,
          },
          { "if-none-match": '"gh-lfs-v1"' },
        );
        expect(lfsRevalidated.status).toBe(304);
        expect(lfsRevalidated.headers["etag"]).toBe('"gh-lfs-v1"');
        expect(lfsRevalidated.headers["cache-control"]).toBe("private, max-age=120");

        githubAttachmentCacheControl = "no-store";
        const noStore = yield* sourceControlMediaResponse(
          { url: attachmentUrl, cwd: "/repo", repository: "owner/repo", expiresAt: 3_600_000 },
          { "if-none-match": '"gh-v1"' },
        );
        expect(noStore.status).toBe(304);
        expect(noStore.headers["cache-control"]).toBe("private, no-store");
      }).pipe(Effect.provide(Layer.mergeAll(layerTest, layerRealDrivers)));
    },
  );

  it.effect(
    "keeps HTML attachments bucketed while minting fresh URLs for image retries and other assets",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.makeDirectory(config.attachmentsDir, { recursive: true });
        yield* fs.makeDirectory(config.environmentThemesDir, { recursive: true });
        const pngId = "thread-1-00000000-0000-4000-8000-000000000091";
        const htmlId = "thread-1-00000000-0000-4000-8000-000000000092-html";
        yield* fs.writeFile(path.join(config.attachmentsDir, `${pngId}.png`), screenshotPng);
        yield* fs.writeFileString(path.join(config.attachmentsDir, `${htmlId}.html`), "<p>ok</p>");
        yield* fs.writeFile(path.join(config.environmentThemesDir, "frieren.png"), screenshotPng);

        const htmlResource = {
          _tag: "attachment",
          attachmentId: htmlId,
          disposition: "inline",
        } as const;
        const freshResources = [
          { _tag: "attachment", attachmentId: pngId },
          {
            _tag: "tool-output-image",
            threadId: screenshotItem.threadId,
            itemId: screenshotItem.id,
            index: 0,
          },
          { _tag: "native-app-icon", app: { _tag: "app-path", path: "/Applications/Cursor.app" } },
          { _tag: "environment-theme-background", themeId: "frieren" },
        ] as const;

        yield* TestClock.adjust("1 second");
        const htmlFirst = yield* issueAssetUrl({ resource: htmlResource });
        const freshFirst = yield* Effect.forEach(freshResources, (resource) =>
          issueAssetUrl({ resource }),
        );

        yield* TestClock.adjust("5 seconds");
        const htmlSecond = yield* issueAssetUrl({ resource: htmlResource });
        const freshSecond = yield* Effect.forEach(freshResources, (resource) =>
          issueAssetUrl({ resource }),
        );

        expect(htmlSecond).toEqual(htmlFirst);
        for (let index = 0; index < freshResources.length; index += 1) {
          expect(freshSecond[index]!.relativeUrl).not.toBe(freshFirst[index]!.relativeUrl);
          expect(freshSecond[index]!.expiresAt).toBe(freshFirst[index]!.expiresAt + 5_000);
        }
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("serves byte-backed assets with weak ETag, HEAD metadata, and 304 Not Modified", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const shared = yield* Layer.build(
          Layer.mergeAll(layerTest, Layer.succeed(Orchestrator.OrchestratorV2, orchestrator)),
        );
        const issued = yield* issueAssetUrl({
          resource: {
            _tag: "tool-output-image",
            threadId: screenshotItem.threadId,
            itemId: screenshotItem.id,
            index: 0,
          },
        }).pipe(Effect.provide(shared));

        const { handler, dispose } = HttpRouter.toWebHandler(
          layerAssetRoute.pipe(Layer.provideMerge(Layer.succeedContext(shared))),
          { disableLogger: true },
        );
        yield* Effect.addFinalizer(() => Effect.promise(dispose));

        const url = `http://localhost${issued.relativeUrl}`;
        const initial = yield* Effect.promise(() => handler(new Request(url)));
        expect(initial.status).toBe(200);
        expect(initial.headers.get("content-type")).toBe("image/png");
        const etag = initial.headers.get("etag");
        expect(etag).toMatch(/^W\/"b-[0-9a-f]{32}"$/);
        expect(new Uint8Array(yield* Effect.promise(() => initial.arrayBuffer()))).toEqual(
          screenshotPng,
        );

        const head = yield* Effect.promise(() => handler(new Request(url, { method: "HEAD" })));
        expect(head.status).toBe(200);
        expect(head.headers.get("etag")).toBe(etag);
        expect(head.headers.get("content-length")).toBe(String(screenshotPng.byteLength));
        expect(yield* Effect.promise(() => head.text())).toBe("");

        const unchanged = yield* Effect.promise(() =>
          handler(new Request(url, { headers: { "if-none-match": etag! } })),
        );
        expect(unchanged.status).toBe(304);
        expect(unchanged.headers.get("etag")).toBe(etag);
        expect(unchanged.headers.get("vary")).toBe("Accept-Encoding");
        expect(yield* Effect.promise(() => unchanged.text())).toBe("");
      }),
    ),
  );

  it.effect(
    "revalidates file-preview CSS dependencies by content hash through the signed asset route",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const shared = yield* Layer.build(
            Layer.mergeAll(layerTest, Layer.succeed(Orchestrator.OrchestratorV2, orchestrator)),
          );
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const workspaceRoot = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-asset-preview-dep-",
          });
          const htmlPath = path.join(workspaceRoot, "report.html");
          const cssPath = path.join(workspaceRoot, "report.css");
          const firstModified = DateTime.toDateUtc(DateTime.makeUnsafe("2026-02-01T00:00:00.000Z"));
          yield* fs.writeFileString(
            htmlPath,
            '<!doctype html><link rel="stylesheet" href="report.css"><h1>Report</h1>',
          );
          yield* fs.writeFileString(cssPath, "body{color:red}");
          yield* fs.utimes(cssPath, firstModified, firstModified);

          const issued = yield* issueAssetUrl({
            resource: {
              _tag: "workspace-file",
              threadId: ThreadId.make("thread-preview-dep"),
              path: "report.html",
            },
            workspaceRoot,
          }).pipe(Effect.provide(shared));

          const { handler, dispose } = HttpRouter.toWebHandler(
            layerAssetRoute.pipe(Layer.provideMerge(Layer.succeedContext(shared))),
            { disableLogger: true },
          );
          yield* Effect.addFinalizer(() => Effect.promise(dispose));

          const cssUrl = new URL("report.css", `http://localhost${issued.relativeUrl}`).toString();
          const initial = yield* Effect.promise(() => handler(new Request(cssUrl)));
          expect(initial.status).toBe(200);
          expect(initial.headers.get("content-type")).toBe("text/css");
          expect(initial.headers.get("cache-control")).toBe("private, no-cache");
          expect(initial.headers.get("last-modified")).toBeNull();
          const etagV1 = initial.headers.get("etag");
          expect(etagV1).toMatch(/^W\/"fp-[0-9a-f]{32}"$/);
          expect(yield* Effect.promise(() => initial.text())).toBe("body{color:red}");

          const unchanged = yield* Effect.promise(() =>
            handler(new Request(cssUrl, { headers: { "if-none-match": etagV1! } })),
          );
          expect(unchanged.status).toBe(304);
          expect(unchanged.headers.get("etag")).toBe(etagV1);

          yield* fs.writeFileString(cssPath, "body{color:tan}");
          yield* fs.utimes(cssPath, firstModified, firstModified);

          const updatedByEtag = yield* Effect.promise(() =>
            handler(new Request(cssUrl, { headers: { "if-none-match": etagV1! } })),
          );
          expect(updatedByEtag.status).toBe(200);
          expect(updatedByEtag.headers.get("etag")).not.toBe(etagV1);
          expect(updatedByEtag.headers.get("last-modified")).toBeNull();
          expect(yield* Effect.promise(() => updatedByEtag.text())).toBe("body{color:tan}");

          const updatedByMtime = yield* Effect.promise(() =>
            handler(
              new Request(cssUrl, {
                headers: { "if-modified-since": firstModified.toUTCString() },
              }),
            ),
          );
          expect(updatedByMtime.status).toBe(200);
          expect(yield* Effect.promise(() => updatedByMtime.text())).toBe("body{color:tan}");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
