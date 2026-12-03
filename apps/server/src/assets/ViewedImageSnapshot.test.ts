import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, ThreadId, TurnItemId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import { resolveAttachmentPathById } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as AssetSigner from "./AssetSigner.ts";
import { ASSET_ROUTE_PREFIX, issueAssetUrl, resolveAsset } from "./AssetAccess.ts";
import * as NativeAppIconResolver from "./NativeAppIconResolver.ts";
import * as ViewedImageSnapshot from "./ViewedImageSnapshot.ts";
import * as WorkspacePreviewRevisions from "./WorkspacePreviewRevisions.ts";
import * as BuiltInDrivers from "../sourceControl/builtInDrivers.ts";

const makePngBytes = (width: number, height: number, totalLength = 24): Uint8Array => {
  const bytes = new Uint8Array(totalLength);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(bytes.buffer).setUint32(16, width);
  new DataView(bytes.buffer).setUint32(20, height);
  return bytes;
};

const makeSnapshotLayer = (
  workspaceRoot: string,
  options?: {
    readonly existingTurnItemAttachmentId?: string;
    readonly existingTurnItemViewedImagePath?: string;
  },
) => {
  const layerBase = Layer.merge(NodeServices.layer, NodeCrypto.layer);
  const layerConfig = ServerConfig.ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-viewed-image-snapshot-test-",
  }).pipe(Layer.provide(layerBase));
  const layerProjections = Layer.mock(ProjectionStore.ProjectionStoreV2)({
    findThread: (threadId) =>
      Effect.succeed({
        id: threadId,
        projectId: ProjectId.make("project-1"),
        worktreePath: workspaceRoot,
      } as never),
    getTurnItem: () =>
      Effect.succeed(
        options?.existingTurnItemAttachmentId === undefined
          ? null
          : ({
              type: "dynamic_tool",
              viewedImageAttachmentId: options.existingTurnItemAttachmentId,
              viewedImagePath: options.existingTurnItemViewedImagePath,
            } as never),
      ),
  });
  const layerProjects = Layer.mock(ProjectStore.ProjectStoreV2)({
    get: () => Effect.succeedSome({ workspaceRoot } as never),
  });
  const layerDeps = Layer.mergeAll(layerBase, layerConfig, layerProjections, layerProjects);
  return Layer.merge(layerDeps, ViewedImageSnapshot.layer.pipe(Layer.provide(layerDeps)));
};

const makeAssetAccessLayer = (workspaceRoot: string) => {
  const layerBase = Layer.merge(NodeServices.layer, NodeCrypto.layer);
  const layerConfig = ServerConfig.ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-viewed-image-snapshot-e2e-",
  }).pipe(Layer.provide(layerBase));
  const layerSecrets = ServerSecretStore.layer.pipe(
    Layer.provide(layerConfig),
    Layer.provide(layerBase),
  );
  const layerSigner = AssetSigner.layer.pipe(Layer.provide(layerSecrets), Layer.provide(layerBase));
  const layerProjections = Layer.mock(ProjectionStore.ProjectionStoreV2)({
    findThread: (threadId) =>
      Effect.succeed({
        id: threadId,
        projectId: ProjectId.make("project-1"),
        worktreePath: workspaceRoot,
      } as never),
    getTurnItem: () => Effect.succeed(null),
  });
  const layerProjects = Layer.mock(ProjectStore.ProjectStoreV2)({
    get: () => Effect.succeedSome({ workspaceRoot } as never),
  });
  const layerWorkspacePaths = WorkspacePaths.layer.pipe(Layer.provide(layerBase));
  const layerDeps = Layer.mergeAll(
    layerBase,
    layerConfig,
    layerSecrets,
    layerSigner,
    layerProjections,
    layerProjects,
    layerWorkspacePaths,
    WorkspacePreviewRevisions.layer.pipe(Layer.provide(layerBase)),
    ProjectFaviconResolver.layer.pipe(
      Layer.provide(T3ProjectFileLoader.layer.pipe(Layer.provide(layerBase))),
      Layer.provide(layerWorkspacePaths),
      Layer.provide(layerBase),
    ),
    NativeAppIconResolver.layer.pipe(Layer.provide(layerConfig), Layer.provide(layerBase)),
    Layer.mock(Orchestrator.OrchestratorV2)({}),
    Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
    Layer.succeed(BuiltInDrivers.SourceControlDrivers, []),
  );
  return Layer.merge(layerDeps, ViewedImageSnapshot.layer.pipe(Layer.provide(layerDeps)));
};

describe("ViewedImageSnapshot", () => {
  it.effect(
    "snapshots an image on disk so it stays servable across re-mints after deletion and rejects noncanonical ids",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-viewed-snapshot-ws-" });
        const tempFile = path.join(root, "shot.png");
        yield* fs.writeFile(tempFile, makePngBytes(320, 240));

        const snapshotter = yield* ViewedImageSnapshot.ViewedImageSnapshot;
        const threadId = ThreadId.make("thread-1");
        const attachmentId = yield* snapshotter.snapshot({
          threadId,
          viewedImagePath: tempFile,
        });
        expect(attachmentId).not.toBeNull();

        yield* fs.remove(tempFile);
        for (const attempt of [1, 2]) {
          const issued = yield* issueAssetUrl({
            resource: {
              _tag: "attachment",
              attachmentId: attachmentId!,
              fileName: "shot.png",
            },
          });
          expect(issued.imageDimensions, `mint ${attempt}`).toEqual({ width: 320, height: 240 });
          const suffix = issued.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
          const separator = suffix.indexOf("/");
          const resolved = yield* resolveAsset(
            suffix.slice(0, separator),
            suffix.slice(separator + 1),
          );
          expect(resolved).toMatchObject({ kind: "file" });
        }

        // Noncanonical path spellings must never resolve to the `_viewed-` snapshot.
        for (const nonCanonical of [
          `/${attachmentId!}`,
          `./${attachmentId!}`,
          `a/../${attachmentId!}`,
        ]) {
          const err = yield* issueAssetUrl({
            resource: { _tag: "attachment", attachmentId: nonCanonical, fileName: "shot.png" },
          }).pipe(Effect.flip);
          expect(err._tag).toBe("AssetAttachmentNotFoundError");
        }
      }).pipe(Effect.provide(makeAssetAccessLayer(process.cwd())), Effect.scoped),
  );

  it.effect(
    "deduplicates identical reads, separates overwrites, and caches captured item ids across re-emits",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-viewed-snapshot-dedupe-" });
        const imagePath = path.join(root, "frame.png");
        const snapshotter = yield* ViewedImageSnapshot.ViewedImageSnapshot;
        const threadId = ThreadId.make("thread-1");
        const itemId = TurnItemId.make("turn-item:dedupe");

        yield* fs.writeFile(imagePath, makePngBytes(100, 100));
        const first = yield* snapshotter.snapshot({ threadId, itemId, viewedImagePath: imagePath });
        const sameContent = yield* snapshotter.snapshot({ threadId, viewedImagePath: imagePath });
        expect(first).not.toBeNull();
        expect(sameContent).toBe(first);

        // Duplicate completed re-emit for the same item reuses the captured id even after deletion.
        yield* fs.remove(imagePath);
        yield* snapshotter.prefetch({ threadId, itemId, viewedImagePath: imagePath });
        const duplicate = yield* snapshotter.snapshot({
          threadId,
          itemId,
          viewedImagePath: imagePath,
        });
        expect(duplicate).toBe(first);

        yield* fs.writeFile(imagePath, makePngBytes(200, 200));
        const second = yield* snapshotter.snapshot({ threadId, viewedImagePath: imagePath });
        expect(second).not.toBeNull();
        expect(second).not.toBe(first);
      }).pipe(Effect.provide(makeSnapshotLayer(process.cwd())), Effect.scoped),
  );

  it.effect("reuses an already-projected viewedImageAttachmentId on re-emit", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-viewed-snapshot-reuse-" });
      const imagePath = path.join(root, "overwritten.png");
      yield* fs.writeFile(imagePath, makePngBytes(400, 400));

      const existingId = "_viewed-thread-reuse-11111111-2222-3333-4444-555555555555";
      const reused = yield* Effect.flatMap(ViewedImageSnapshot.ViewedImageSnapshot, (snapshotter) =>
        snapshotter.snapshot({
          threadId: ThreadId.make("thread-reuse"),
          itemId: TurnItemId.make("turn-item:reuse"),
          viewedImagePath: imagePath,
        }),
      ).pipe(
        Effect.provide(
          makeSnapshotLayer(root, {
            existingTurnItemAttachmentId: existingId,
            existingTurnItemViewedImagePath: imagePath,
          }),
        ),
      );
      expect(reused).toBe(existingId);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("handles relative paths and slash-prefixed Windows drive paths", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-viewed-snapshot-rel-" });
      const imagePath = path.join(root, "nested.png");
      yield* fs.writeFile(imagePath, makePngBytes(64, 64));

      const threadId = ThreadId.make("thread-rel");
      const rel = yield* Effect.gen(function* () {
        const snapshotter = yield* ViewedImageSnapshot.ViewedImageSnapshot;
        return yield* snapshotter.snapshot({ threadId, viewedImagePath: "nested.png" });
      }).pipe(Effect.provide(makeSnapshotLayer(root)));
      expect(rel).not.toBeNull();

      if ((yield* HostProcess.Platform) === "win32") {
        const slashPrefixed = `/${imagePath.replaceAll("\\", "/")}`;
        const win = yield* Effect.gen(function* () {
          const snapshotter = yield* ViewedImageSnapshot.ViewedImageSnapshot;
          return yield* snapshotter.snapshot({ threadId, viewedImagePath: slashPrefixed });
        }).pipe(Effect.provide(makeSnapshotLayer(root)));
        expect(win).toBe(rel);
      }
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("prefers inline tool output bytes over a later disk overwrite or deletion", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-viewed-snapshot-inline-" });
      const imagePath = path.join(root, "overwritten.png");
      const originalPng = makePngBytes(128, 96);
      const overwrittenPng = makePngBytes(512, 512);
      yield* fs.writeFile(imagePath, overwrittenPng);

      const snapshotter = yield* ViewedImageSnapshot.ViewedImageSnapshot;
      const threadId = ThreadId.make("thread-inline");
      const inlineResult = yield* snapshotter.snapshot({
        threadId,
        viewedImagePath: imagePath,
        output: {
          content: [
            {
              type: "image",
              source: {
                type: "base64",
                media_type: "image/png",
                data: Buffer.from(originalPng).toString("base64"),
              },
            },
          ],
        },
      });
      const diskOnlyResult = yield* snapshotter.snapshot({
        threadId,
        viewedImagePath: imagePath,
      });
      expect(inlineResult).not.toBeNull();
      expect(diskOnlyResult).not.toBeNull();
      expect(inlineResult).not.toBe(diskOnlyResult);

      // For .svg paths, skip rasterized inline output so SVG bytes from disk are preserved.
      const svgPath = path.join(root, "diagram.svg");
      yield* fs.writeFileString(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"/>');
      const config = yield* ServerConfig.ServerConfig;
      const svgResult = yield* snapshotter.snapshot({
        threadId,
        viewedImagePath: svgPath,
        output: {
          content: [
            {
              type: "image",
              source: {
                type: "base64",
                media_type: "image/png",
                data: Buffer.from(originalPng).toString("base64"),
              },
            },
          ],
        },
      });
      expect(svgResult).not.toBeNull();
      expect(yield* fs.exists(path.join(config.attachmentsDir, `${svgResult!}.svg`))).toBe(true);

      // Malformed/placeholder inline base64 falls through to the valid disk image.
      const invalidInlineResult = yield* snapshotter.snapshot({
        threadId,
        viewedImagePath: imagePath,
        output: {
          content: [
            {
              type: "image",
              source: {
                type: "base64",
                media_type: "image/png",
                data: "[omitted]",
              },
            },
          ],
        },
      });
      expect(invalidInlineResult).toBe(diskOnlyResult);
    }).pipe(Effect.provide(makeSnapshotLayer(process.cwd())), Effect.scoped),
  );

  it.effect(
    "preserves prefetched bytes across deletion or overwrite for the matching path and expires unconsumed prefetches after TTL",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-viewed-snapshot-prefetch-" });
        const firstPath = path.join(root, "ephemeral-a.png");
        const secondPath = path.join(root, "ephemeral-b.png");
        yield* fs.writeFile(firstPath, makePngBytes(80, 60));
        yield* fs.writeFile(secondPath, makePngBytes(160, 120));

        const snapshotter = yield* ViewedImageSnapshot.ViewedImageSnapshot;
        const threadId = ThreadId.make("thread-prefetch");

        // Matching path survives deletion before completion.
        const matchingItem = TurnItemId.make("turn-item:prefetch-match");
        yield* snapshotter.prefetch({
          threadId,
          itemId: matchingItem,
          viewedImagePath: firstPath,
        });
        yield* fs.remove(firstPath);
        const matched = yield* snapshotter.snapshot({
          threadId,
          itemId: matchingItem,
          viewedImagePath: firstPath,
        });
        expect(matched).not.toBeNull();
        expect(yield* fs.exists(path.join(config.attachmentsDir, `${matched!}.png`))).toBe(true);

        // Matching path preserves prefetched bytes even if the scratch file is overwritten before completion.
        yield* fs.writeFile(firstPath, makePngBytes(80, 60));
        const overwrittenItem = TurnItemId.make("turn-item:prefetch-overwritten");
        yield* snapshotter.prefetch({
          threadId,
          itemId: overwrittenItem,
          viewedImagePath: firstPath,
        });
        yield* fs.writeFile(firstPath, makePngBytes(240, 180));
        const preserved = yield* snapshotter.snapshot({
          threadId,
          itemId: overwrittenItem,
          viewedImagePath: firstPath,
        });
        expect(preserved).toBe(matched);

        // Changed path between prefetch and completion must not attach the old path's bytes.
        yield* fs.writeFile(firstPath, makePngBytes(80, 60));
        const changedItem = TurnItemId.make("turn-item:prefetch-changed");
        yield* snapshotter.prefetch({
          threadId,
          itemId: changedItem,
          viewedImagePath: firstPath,
        });
        const changed = yield* snapshotter.snapshot({
          threadId,
          itemId: changedItem,
          viewedImagePath: secondPath,
        });
        expect(changed).not.toBeNull();
        expect(changed).not.toBe(matched);

        // Unconsumed prefetches expire after TTL so buffers do not stay in memory indefinitely.
        const expiredItem = TurnItemId.make("turn-item:prefetch-expired");
        yield* snapshotter.prefetch({
          threadId,
          itemId: expiredItem,
          viewedImagePath: firstPath,
        });
        yield* fs.remove(firstPath);
        yield* TestClock.adjust(ViewedImageSnapshot.VIEWED_IMAGE_PREFETCH_TTL);
        expect(
          yield* snapshotter.snapshot({
            threadId,
            itemId: expiredItem,
            viewedImagePath: firstPath,
          }),
        ).toBeNull();
      }).pipe(Effect.provide(makeSnapshotLayer(process.cwd())), Effect.scoped),
  );

  it.effect(
    "shares one memoized prefetch cache across separately wired layers so deleted files still snapshot",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-viewed-snapshot-shared-" });
        const imagePath = path.join(root, "shared-temp.png");
        yield* fs.writeFile(imagePath, makePngBytes(144, 96));

        const layerBase = Layer.merge(NodeServices.layer, NodeCrypto.layer);
        const layerConfig = ServerConfig.ServerConfig.layerTest(process.cwd(), {
          prefix: "t3-viewed-image-shared-layer-",
        }).pipe(Layer.provide(layerBase));
        const layerProjections = Layer.mock(ProjectionStore.ProjectionStoreV2)({
          findThread: (threadId) =>
            Effect.succeed({
              id: threadId,
              projectId: ProjectId.make("project-1"),
              worktreePath: root,
            } as never),
          getTurnItem: () => Effect.succeed(null),
        });
        const layerProjects = Layer.mock(ProjectStore.ProjectStoreV2)({
          get: () => Effect.succeedSome({ workspaceRoot: root } as never),
        });
        // Mirror server.ts + runtimeLayer.ts: two Provide wrappers around the same layer reference.
        const sharedLayer = ViewedImageSnapshot.layer.pipe(
          Layer.provide(Layer.mergeAll(layerProjections, layerProjects)),
        );
        const writerBranch = sharedLayer.pipe(Layer.provide(Layer.merge(layerBase, layerConfig)));
        const readerBranch = sharedLayer.pipe(Layer.provide(Layer.merge(layerBase, layerConfig)));
        const scope = yield* Effect.scope;
        const memoMap = yield* Layer.makeMemoMap;
        const writerCtx = yield* Layer.buildWithMemoMap(writerBranch, memoMap, scope);
        const readerCtx = yield* Layer.buildWithMemoMap(readerBranch, memoMap, scope);

        const threadId = ThreadId.make("thread-shared");
        const itemId = TurnItemId.make("turn-item:shared");
        yield* Effect.flatMap(ViewedImageSnapshot.ViewedImageSnapshot, (svc) =>
          svc.prefetch({ threadId, itemId, viewedImagePath: imagePath }),
        ).pipe(Effect.provideContext(writerCtx));
        yield* fs.remove(imagePath);

        const result = yield* Effect.flatMap(ViewedImageSnapshot.ViewedImageSnapshot, (svc) =>
          svc.snapshot({ threadId, itemId, viewedImagePath: imagePath }),
        ).pipe(Effect.provideContext(readerCtx));
        expect(result).not.toBeNull();
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect(
    "keeps prefetched bytes available for retry when snapshot persistence fails transiently",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const snapshotter = yield* ViewedImageSnapshot.ViewedImageSnapshot;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-viewed-snapshot-retry-" });
        const imagePath = path.join(root, "scratch.png");
        const bytes = makePngBytes(144, 96);
        yield* fs.writeFile(imagePath, bytes);

        const threadId = ThreadId.make("thread-retry");
        const itemId = TurnItemId.make("turn-item:retry");
        yield* snapshotter.prefetch({ threadId, itemId, viewedImagePath: imagePath });
        yield* fs.remove(imagePath);

        // Block attachmentsDir creation with a regular file so the first persist fails cleanly.
        yield* fs.remove(config.attachmentsDir, { recursive: true, force: true });
        yield* fs.writeFileString(config.attachmentsDir, "blocked");
        expect(
          yield* snapshotter.snapshot({ threadId, itemId, viewedImagePath: imagePath }),
        ).toBeNull();

        // Once storage recovers, a duplicate completion still persists the retained prefetch bytes.
        yield* fs.remove(config.attachmentsDir, { force: true });
        const attachmentId = yield* snapshotter.snapshot({
          threadId,
          itemId,
          viewedImagePath: imagePath,
        });
        expect(attachmentId).not.toBeNull();
        const storedPath = resolveAttachmentPathById({
          attachmentsDir: config.attachmentsDir,
          attachmentId: attachmentId!,
        });
        expect(storedPath).not.toBeNull();
        expect(Buffer.from(yield* fs.readFile(storedPath!))).toEqual(Buffer.from(bytes));
      }).pipe(Effect.provide(makeSnapshotLayer(process.cwd())), Effect.scoped),
  );

  it.effect("enforces the disk snapshot byte limit", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-viewed-snapshot-size-" });
      const oversizePath = path.join(root, "too-big.png");
      yield* fs.writeFile(
        oversizePath,
        makePngBytes(4096, 4096, ViewedImageSnapshot.VIEWED_IMAGE_SNAPSHOT_MAX_BYTES + 1),
      );

      const snapshotter = yield* ViewedImageSnapshot.ViewedImageSnapshot;
      const threadId = ThreadId.make("thread-size");
      expect(yield* snapshotter.snapshot({ threadId, viewedImagePath: oversizePath })).toBeNull();
    }).pipe(Effect.provide(makeSnapshotLayer(process.cwd())), Effect.scoped),
  );

  it.effect(
    "rejects server internal files, non-images, encoded control bytes, blank workspace roots, and UNC escapes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-viewed-snapshot-guard-" });
        const secretPng = path.join(config.secretsDir, "secret.png");
        yield* fs.makeDirectory(config.secretsDir, { recursive: true });
        yield* fs.writeFile(secretPng, makePngBytes(16, 16));
        const textFile = path.join(root, "notes.txt");
        yield* fs.writeFileString(textFile, "not an image");

        const snapshotter = yield* ViewedImageSnapshot.ViewedImageSnapshot;
        const threadId = ThreadId.make("thread-guard");
        expect(yield* snapshotter.snapshot({ threadId, viewedImagePath: secretPng })).toBeNull();
        expect(yield* snapshotter.snapshot({ threadId, viewedImagePath: textFile })).toBeNull();
        expect(
          yield* snapshotter.snapshot({ threadId, viewedImagePath: "file:///tmp/a%00.png" }),
        ).toBeNull();
        expect(
          yield* Effect.flatMap(ViewedImageSnapshot.ViewedImageSnapshot, (svc) =>
            svc.snapshot({ threadId, viewedImagePath: "relative.png" }),
          ).pipe(Effect.provide(makeSnapshotLayer("   "))),
        ).toBeNull();
        expect(
          yield* snapshotter.snapshot({ threadId, viewedImagePath: "\\\\evil-host\\share\\x.png" }),
        ).toBeNull();
        expect(
          yield* Effect.flatMap(ViewedImageSnapshot.ViewedImageSnapshot, (svc) =>
            svc.snapshot({ threadId, viewedImagePath: "..\\other\\x.png" }),
          ).pipe(Effect.provide(makeSnapshotLayer("\\\\evil-host\\share\\repo"))),
        ).toBeNull();
      }).pipe(Effect.provide(makeSnapshotLayer(process.cwd())), Effect.scoped),
  );
});
