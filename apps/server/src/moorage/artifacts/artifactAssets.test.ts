import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { HttpRouter } from "effect/http";
import * as Layer from "effect/Layer";

import { issueAssetUrl } from "../../assets/AssetAccess.ts";
import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as NativeAppIconResolver from "../../assets/NativeAppIconResolver.ts";
import * as WorkspacePreviewRevisions from "../../assets/WorkspacePreviewRevisions.ts";
import { createAttachmentId, createPendingAttachmentId } from "../../attachmentStore.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import { layerAssetRoute } from "../../http.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as ProjectFaviconResolver from "../../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../../project/T3ProjectFileLoader.ts";
import * as BuiltInDrivers from "../../sourceControl/builtInDrivers.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import * as ArtifactOrigin from "./ArtifactOrigin.ts";
import * as Artifacts from "./Artifacts.ts";
import { keepContent, layerStoreMemory, writeFile } from "./artifacts.testkit.ts";
import * as ArtifactStore from "./ArtifactStore.ts";

const layerTest = Layer.mergeAll(
  Artifacts.layer.pipe(
    Layer.provide(
      Layer.succeed(ArtifactOrigin.ArtifactOrigin, {
        thread: () => Effect.succeed(null),
        activeRun: () => Effect.succeed(null),
        runProvider: () => Effect.succeed(null),
        repositoryKey: () => Effect.succeed("github.com/acme/app"),
        titles: () => Effect.succeed(new Map()),
      }),
    ),
  ),
  NodeHttpPlatform.layer,
  AssetSigner.layer.pipe(Layer.provideMerge(ServerSecretStore.layer)),
  WorkspacePreviewRevisions.layer,
  Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
    resolve: () => Effect.succeed(null),
  }),
  WorkspacePaths.layer,
  NativeAppIconResolver.layer,
  ProjectFaviconResolver.layer.pipe(
    Layer.provide(Layer.mergeAll(WorkspacePaths.layer, T3ProjectFileLoader.layer)),
  ),
  ProviderReplayHarness.layerWithRegistry(
    { name: "artifact-assets" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { runEffectWorker: false },
  ),
  Layer.succeed(BuiltInDrivers.SourceControlDrivers, BuiltInDrivers.fromInstances([])),
).pipe(Layer.provideMerge(layerStoreMemory));

/** Opens signed addresses the way a browser does, through the server's own route. */
const openRoute = Effect.gen(function* () {
  const context = yield* Effect.context<Layer.Success<typeof layerTest>>();
  const { handler, dispose } = HttpRouter.toWebHandler(
    layerAssetRoute.pipe(Layer.provideMerge(Layer.succeedContext(context))),
    { disableLogger: true },
  );
  yield* Effect.addFinalizer(() => Effect.promise(dispose));
  return (relativeUrl: string, headers: Record<string, string> = {}) =>
    Effect.promise(async () => {
      const response = await handler(new Request(`http://localhost${relativeUrl}`, { headers }));
      return { status: response.status, headers: response.headers, text: await response.text() };
    });
});

describe("the signed address of an artifact", () => {
  it.effect("never lets a document of a person or an agent run on the app's origin", () =>
    Effect.gen(function* () {
      const open = yield* openRoute;
      const script = "<script>parent.document</script>";
      const opened = Effect.fnUntraced(function* (
        name: string,
        mimeType: string,
        disposition?: "attachment",
      ) {
        const number = yield* keepContent(`${name}:${mimeType}`, script, { name, mimeType });
        const { relativeUrl } = yield* issueAssetUrl({
          resource: {
            _tag: "moorage-artifact",
            number,
            ...(disposition === undefined ? {} : { disposition }),
          },
        });
        return yield* open(relativeUrl);
      });

      const page = yield* opened("page.html", "text/html");
      assert.strictEqual(page.text, script);
      assert.match(page.headers.get("content-security-policy")!, /(?:^|; ?)sandbox allow-scripts/);
      assert.notInclude(page.headers.get("content-security-policy")!, "allow-same-origin");

      const drawing = yield* opened("drawing.svg", "image/svg+xml");
      assert.include(drawing.headers.get("content-security-policy")!, "default-src 'none'");
      assert.match(drawing.headers.get("content-security-policy")!, /sandbox(?:;|$)/);

      // The name and the type a client sends can disagree; neither way makes it a document.
      for (const [name, mimeType] of [
        ["page.bin", "text/html"],
        ["page", "image/svg+xml"],
        ["page.xhtml", "application/xhtml+xml"],
      ] as const) {
        const { headers } = yield* opened(name, mimeType);
        assert.match(headers.get("content-disposition")!, /^attachment/);
        assert.include(headers.get("content-security-policy")!, "sandbox");
        assert.strictEqual(headers.get("x-content-type-options"), "nosniff");
      }
      const download = yield* opened("page2.html", "text/html", "attachment");
      assert.match(download.headers.get("content-disposition")!, /^attachment/);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("reaches that artifact only, and ends with it", () =>
    Effect.gen(function* () {
      const store = yield* ArtifactStore.ArtifactStore;
      const open = yield* openRoute;
      const clip = yield* keepContent("clip", "0123456789", {
        name: "clip.webm",
        mimeType: "video/webm",
      });
      yield* keepContent("other", "private");
      const { relativeUrl } = yield* issueAssetUrl({
        resource: { _tag: "moorage-artifact", number: clip },
      });
      const part = yield* open(relativeUrl, { range: "bytes=2-4" });
      assert.deepStrictEqual(
        [part.status, part.text, part.headers.get("content-range")],
        [206, "234", "bytes 2-4/10"],
      );

      const [prefix, token] = /^(.*\/)([^/]+)\/[^/]+$/.exec(relativeUrl)!.slice(1);
      const [payload, signature] = token!.split(".");
      const claims = JSON.parse(Buffer.from(payload!, "base64url").toString("utf8"));
      assert.notInclude(JSON.stringify(claims), "/moorage/");
      const forged = Buffer.from(JSON.stringify({ ...claims, number: clip + 1 })).toString(
        "base64url",
      );
      assert.strictEqual((yield* open(`${prefix}${forged}.${signature}/other.png`)).status, 404);

      // In the bin it can still be looked at; emptied, the address is dead.
      yield* store.remove([clip]);
      assert.strictEqual((yield* open(relativeUrl)).status, 200);
      yield* store.emptyBin;
      assert.strictEqual((yield* open(relativeUrl)).status, 404);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});

/** Keeps a website the way a reply that links it does. */
const keepSite = Effect.fnUntraced(function* (files: Record<string, string>) {
  const store = yield* ArtifactStore.ArtifactStore;
  const kept = yield* Effect.forEach(Object.entries(files), ([path, content]) =>
    Effect.gen(function* () {
      const filePath = yield* writeFile(`site/${path}`, content);
      const mimeType = path.endsWith(".js") ? "text/javascript" : "text/html";
      return { path, mimeType, staged: yield* store.stage(filePath) };
    }),
  );
  return yield* store.keepSite({
    sourceKey: "site:reply:prototype",
    draft: {
      kind: "website",
      title: "Prototype",
      madeBy: { type: "agent", providerInstanceId: null },
      madeAt: 0,
      thread: null,
      runId: null,
      messageId: null,
      attachmentId: null,
      projectId: null,
      repositoryKey: null,
    },
    entry: "index.html",
    files: kept,
  });
}, Effect.scoped);

describe("the signed address of a website", () => {
  it.effect("runs each of its pages in the sandbox, and reaches no file but its own", () =>
    Effect.gen(function* () {
      const store = yield* ArtifactStore.ArtifactStore;
      const open = yield* openRoute;
      const script = "document.title = 'ran'";
      const other = yield* keepContent("other", script, {
        name: "other.js",
        mimeType: "text/javascript",
      });
      const site = yield* keepSite({
        "index.html": '<a href="page2.html">Two</a><script src="js/app.js"></script>',
        "page2.html": '<a href="about/">About</a>',
        "about/index.html": '<a href="../index.html">Home</a>',
        "js/app.js": script,
      });
      const { relativeUrl } = yield* issueAssetUrl({
        resource: { _tag: "moorage-artifact", number: site },
      });
      assert.match(relativeUrl, /\/index\.html$/);
      const base = relativeUrl.slice(0, -"index.html".length);

      for (const page of ["index.html", "page2.html", "about/", "about/index.html"]) {
        const { status, headers } = yield* open(`${base}${page}`);
        assert.strictEqual(status, 200, page);
        assert.strictEqual(headers.get("content-type"), "text/html; charset=utf-8");
        assert.match(headers.get("content-security-policy")!, /(?:^|; ?)sandbox allow-scripts/);
        assert.notInclude(headers.get("content-security-policy")!, "allow-same-origin");
      }
      const app = yield* open(`${base}js/app.js`);
      assert.deepStrictEqual(
        [app.text, app.headers.get("content-type")],
        [script, "text/javascript"],
      );

      for (const outside of [
        "other.js",
        "..%2Findex.html",
        "%2e%2e/index.html",
        "js//app.js",
        "js%5Capp.js",
      ]) {
        assert.strictEqual((yield* open(`${base}${outside}`)).status, 404, outside);
      }
      // Bytes the site shares with another artifact stay when that one is emptied from the bin.
      yield* store.remove([other]);
      yield* store.emptyBin;
      assert.strictEqual((yield* open(`${base}js/app.js`)).text, script);
      yield* store.remove([site]);
      yield* store.emptyBin;
      assert.strictEqual((yield* open(`${base}index.html`)).status, 404);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});

describe("Artifacts", () => {
  it.effect("keeps a person's own upload once, and no other file they name", () =>
    Effect.gen(function* () {
      const artifacts = yield* Artifacts.Artifacts;
      const store = yield* ArtifactStore.ArtifactStore;
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const attachmentId = createPendingAttachmentId(".pdf");
      yield* writeFile(`${attachmentsDir}/${attachmentId}.pdf`, "report");
      const input = {
        upload: { attachmentId, name: "Report.pdf", mimeType: "application/pdf" },
        projectId: ProjectId.make("project-1"),
      };
      const kept = yield* artifacts.addFile(input);
      assert.deepInclude(kept, {
        kind: "document",
        title: "Report.pdf",
        madeBy: { type: "person" },
        thread: null,
        repositoryKey: "github.com/acme/app",
      });
      // The first answer was lost and the upload is gone by now.
      assert.strictEqual((yield* artifacts.addFile(input)).number, kept.number);

      const ofThread = createAttachmentId("thread-1", ".pdf")!;
      yield* writeFile(`${attachmentsDir}/${ofThread}.pdf`, "private");
      for (const id of [ofThread, "../../settings", createPendingAttachmentId(".pdf")]) {
        const refused = yield* artifacts
          .addFile({ upload: { ...input.upload, attachmentId: id } })
          .pipe(Effect.flip);
        assert.deepInclude(refused, {
          _tag: "MoorageArtifactRejectedError",
          reason: "upload-missing",
        });
      }
      assert.lengthOf((yield* store.list({})).artifacts, 1);
    }).pipe(Effect.provide(layerTest)),
  );
});
