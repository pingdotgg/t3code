// @effect-diagnostics nodeBuiltinImport:off -- statfs spying and binary file assertions exercise node:fs boundaries.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthFilesystemWriteScope,
  CLIENT_GUARDED_RPC_SCOPES,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  WORKSPACE_FILE_UPLOAD_ROUTE_PREFIX,
  WS_METHODS,
} from "@t3tools/contracts";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { HttpBody, HttpClient, HttpClientRequest, HttpRouter } from "effect/http";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";

import * as AssetSigner from "../assets/AssetSigner.ts";
import { requiredScopeForRpcMethod } from "../auth/RpcAuthorization.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerHttp from "../http.ts";
import * as KnownWorkspaces from "./KnownWorkspaces.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "./WorkspaceFileSystem.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof NodeFSP>()),
}));

const UNKNOWN_WORKSPACE_PREFIX = "t3code-unknown-upload-workspace-";
const refreshedWorkspaces: Array<string> = [];

const layerKnownWorkspacesTest = Layer.mock(KnownWorkspaces.KnownWorkspaces)({
  assertContains: (cwd) =>
    cwd.includes(UNKNOWN_WORKSPACE_PREFIX)
      ? Effect.fail(new KnownWorkspaces.UnknownWorkspaceError({ cwd }))
      : Effect.void,
});

const layerWorkspaceEntriesTest = Layer.mock(WorkspaceEntries.WorkspaceEntries)({
  refresh: (cwd) =>
    Effect.sync(() => {
      refreshedWorkspaces.push(cwd);
    }),
});

const layerAssetSignerTest = AssetSigner.layer.pipe(Layer.provideMerge(ServerSecretStore.layer));
const layerProject = WorkspaceFileSystem.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerAssetSignerTest,
      layerKnownWorkspacesTest,
      WorkspacePaths.layer,
      layerWorkspaceEntriesTest,
    ),
  ),
);
const layerTest = Layer.empty.pipe(
  Layer.provideMerge(Layer.mergeAll(layerProject, layerAssetSignerTest, WorkspacePaths.layer)),
  Layer.provideMerge(
    ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-workspace-upload-test-" }),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const makeTempDir = (prefix = "t3code-workspace-upload-") =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    return yield* fileSystem.makeTempDirectoryScoped({ prefix });
  });

const tokenFromUrl = (relativeUrl: string) =>
  relativeUrl.slice(`${WORKSPACE_FILE_UPLOAD_ROUTE_PREFIX}/`.length);

const listPartFiles = Effect.fn("listPartFiles")(function* (directory: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const entries = yield* fileSystem
    .readDirectory(directory)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  return entries.filter((name) => name.endsWith(".part"));
});

const mintAndStore = (
  service: WorkspaceFileSystem.WorkspaceFileSystem["Service"],
  input: Parameters<WorkspaceFileSystem.WorkspaceFileSystem["Service"]["createUploadUrl"]>[0],
  body: Parameters<WorkspaceFileSystem.WorkspaceFileSystem["Service"]["storeUpload"]>[1],
) =>
  Effect.gen(function* () {
    const minted = yield* service.createUploadUrl(input);
    expect(minted.status).toBe("ready");
    if (minted.status !== "ready") throw new Error("Expected ready upload URL.");
    const claims = yield* service.validateUploadToken(tokenFromUrl(minted.relativeUrl));
    expect(claims).not.toBeNull();
    return yield* service.storeUpload(claims!, body);
  });

it.layer(layerTest, { excludeTestServices: true })("WorkspaceFileSystem uploads", (it) => {
  it("guards projects.createUploadUrl with AuthFilesystemWriteScope on client and server", () => {
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.projectsCreateUploadUrl]).toBe(
      AuthFilesystemWriteScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.projectsCreateUploadUrl)).toBe(
      AuthFilesystemWriteScope,
    );
  });

  it.effect("streams binary chunks, creates nested folders, and handles empty files", () =>
    Effect.gen(function* () {
      refreshedWorkspaces.length = 0;
      const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* makeTempDir();

      const binaryBytes = new Uint8Array([0x00, 0xff, 0x10, 0x80, 0xfe, 0x01, 0x7f, 0x00]);
      const issued = yield* service.createUploadUrl({
        cwd,
        relativePath: "assets/nested/image.bin",
        sizeBytes: binaryBytes.byteLength,
        mimeType: "application/octet-stream",
      });
      expect(issued.status).toBe("ready");
      if (issued.status !== "ready") return;
      expect(issued.replacedExisting).toBe(false);

      const claims = yield* service.validateUploadToken(tokenFromUrl(issued.relativeUrl));
      expect(claims).not.toBeNull();

      const chunkStream = Stream.make(
        binaryBytes.subarray(0, 3),
        new Uint8Array(0),
        binaryBytes.subarray(3, 6),
        binaryBytes.subarray(6),
      );
      const stored = yield* service.storeUpload(claims!, chunkStream);
      expect(stored).toEqual({ ok: true, relativePath: "assets/nested/image.bin" });

      const diskBytes = yield* fileSystem.readFile(path.join(cwd, "assets/nested/image.bin"));
      expect(Array.from(diskBytes)).toEqual(Array.from(binaryBytes));
      expect(yield* listPartFiles(path.join(cwd, "assets/nested"))).toEqual([]);
      expect(refreshedWorkspaces).toEqual([cwd]);

      const emptyStored = yield* mintAndStore(
        service,
        { cwd, relativePath: "assets/nested/.gitkeep", sizeBytes: 0 },
        Stream.empty,
      );
      expect(emptyStored).toEqual({ ok: true, relativePath: "assets/nested/.gitkeep" });
      expect(
        (yield* fileSystem.readFile(path.join(cwd, "assets/nested/.gitkeep"))).byteLength,
      ).toBe(0);
    }),
  );

  it.effect(
    "cleans up .part files on size mismatch, stream errors, and mid-flight interruption",
    () =>
      Effect.gen(function* () {
        const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir();

        const shortResult = yield* mintAndStore(
          service,
          { cwd, relativePath: "short.bin", sizeBytes: 10 },
          Stream.make(new Uint8Array([1, 2, 3, 4])),
        );
        expect(shortResult).toEqual({
          ok: false,
          status: 400,
          detail: "Body was 4 bytes, expected 10.",
        });
        expect(yield* fileSystem.exists(path.join(cwd, "short.bin"))).toBe(false);
        expect(yield* listPartFiles(cwd)).toEqual([]);

        const longResult = yield* mintAndStore(
          service,
          { cwd, relativePath: "long.bin", sizeBytes: 4 },
          Stream.make(new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6])),
        );
        expect(longResult.ok).toBe(false);
        if (!longResult.ok) expect(longResult.status).toBe(400);
        expect(yield* fileSystem.exists(path.join(cwd, "long.bin"))).toBe(false);
        expect(yield* listPartFiles(cwd)).toEqual([]);

        const abortMint = yield* service.createUploadUrl({
          cwd,
          relativePath: "aborted.bin",
          sizeBytes: 8,
        });
        if (abortMint.status !== "ready") return;
        const abortClaims = (yield* service.validateUploadToken(
          tokenFromUrl(abortMint.relativeUrl),
        ))!;
        const chunkWrittenGate = yield* Deferred.make<void>();
        const neverEnds = yield* Deferred.make<Uint8Array>();
        const stalledStream = Stream.concat(
          Stream.make(new Uint8Array([1, 2, 3, 4])),
          Stream.unwrap(
            Deferred.succeed(chunkWrittenGate, undefined).pipe(
              Effect.andThen(Deferred.await(neverEnds)),
              Effect.map(Stream.make),
            ),
          ),
        );
        const fiber = yield* Effect.forkChild(service.storeUpload(abortClaims, stalledStream));
        yield* Deferred.await(chunkWrittenGate);
        yield* Fiber.interrupt(fiber);

        expect(yield* fileSystem.exists(path.join(cwd, "aborted.bin"))).toBe(false);
        expect(yield* listPartFiles(cwd)).toEqual([]);
      }),
  );

  it.effect("handles fail, overwrite, rename, and directory collision conflict modes", () =>
    Effect.gen(function* () {
      const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* makeTempDir();

      yield* fileSystem.makeDirectory(path.join(cwd, "docs"), { recursive: true });
      yield* fileSystem.writeFileString(path.join(cwd, "docs/report.pdf"), "original");

      // 1. Default / fail mode reports preflight conflict without issuing URL
      const conflictResult = yield* service.createUploadUrl({
        cwd,
        relativePath: "docs/report.pdf",
        sizeBytes: 7,
      });
      expect(conflictResult).toEqual({
        status: "conflict",
        relativePath: "docs/report.pdf",
      });

      // 2. Rename mode issues auto-renamed paths and reserves in-flight slots concurrently
      const renameFirst = yield* service.createUploadUrl({
        cwd,
        relativePath: "docs/report.pdf",
        sizeBytes: 5,
        conflictMode: "rename",
      });
      const renameSecond = yield* service.createUploadUrl({
        cwd,
        relativePath: "docs/report.pdf",
        sizeBytes: 6,
        conflictMode: "rename",
      });
      expect(renameFirst.status).toBe("ready");
      expect(renameSecond.status).toBe("ready");
      if (renameFirst.status !== "ready" || renameSecond.status !== "ready") return;
      expect(renameFirst.relativePath).toBe("docs/report (1).pdf");
      expect(renameSecond.relativePath).toBe("docs/report (2).pdf");

      const claimsFirst = (yield* service.validateUploadToken(
        tokenFromUrl(renameFirst.relativeUrl),
      ))!;
      expect(yield* service.storeUpload(claimsFirst, new TextEncoder().encode("first"))).toEqual({
        ok: true,
        relativePath: "docs/report (1).pdf",
      });
      expect(yield* fileSystem.readFileString(path.join(cwd, "docs/report.pdf"))).toBe("original");
      expect(yield* fileSystem.readFileString(path.join(cwd, "docs/report (1).pdf"))).toBe("first");

      // 3. Overwrite mode replaces file atomically without rescanning workspace entries
      refreshedWorkspaces.length = 0;
      const overwriteStored = yield* mintAndStore(
        service,
        { cwd, relativePath: "docs/report.pdf", sizeBytes: 7, conflictMode: "overwrite" },
        new TextEncoder().encode("updated"),
      );
      expect(overwriteStored).toEqual({ ok: true, relativePath: "docs/report.pdf" });
      expect(yield* fileSystem.readFileString(path.join(cwd, "docs/report.pdf"))).toBe("updated");
      expect(refreshedWorkspaces).toEqual([]);

      // 4. Directory collisions fail in every conflict mode and keep directories intact
      for (const conflictMode of ["fail", "overwrite", "rename"] as const) {
        for (const relativePath of ["docs", "docs/report.pdf/nested.txt"]) {
          const err = yield* service
            .createUploadUrl({ cwd, relativePath, sizeBytes: 3, conflictMode })
            .pipe(Effect.flip);
          expect(err).toBeInstanceOf(WorkspaceFileSystem.WorkspaceUploadDirectoryCollisionError);
        }
      }
      expect((yield* fileSystem.stat(path.join(cwd, "docs"))).type).toBe("Directory");
    }),
  );

  it.effect(
    "rejects unknown workspaces, traversal, symlink escapes, .git folders, and server-internal paths",
    () =>
      Effect.gen(function* () {
        const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const config = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir();
        const outsideDir = yield* makeTempDir("t3code-upload-outside-");

        // Unknown workspace
        const unknownCwd = yield* makeTempDir(UNKNOWN_WORKSPACE_PREFIX);
        const unknownError = yield* service
          .createUploadUrl({ cwd: unknownCwd, relativePath: "a.txt", sizeBytes: 1 })
          .pipe(Effect.flip);
        expect(unknownError).toBeInstanceOf(KnownWorkspaces.UnknownWorkspaceError);

        const traversalError = yield* service
          .createUploadUrl({ cwd, relativePath: "../outside.txt", sizeBytes: 1 })
          .pipe(Effect.flip);
        expect(traversalError).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);

        // .git metadata and bare repository hooks
        yield* fileSystem.makeDirectory(path.join(cwd, ".git"), { recursive: true });
        yield* fileSystem.makeDirectory(path.join(cwd, ".bare/objects"), { recursive: true });
        yield* fileSystem.makeDirectory(path.join(cwd, ".bare/refs"), { recursive: true });
        yield* fileSystem.writeFileString(path.join(cwd, ".bare/HEAD"), "ref: refs/heads/main\n");

        for (const disallowedPath of [
          ".git/config",
          ".GIT/hooks/pre-commit",
          "GIT~1/config",
          ".git. /config",
          "nested/.git/index",
          ".bare/hooks/post-checkout",
        ]) {
          const gitError = yield* service
            .createUploadUrl({ cwd, relativePath: disallowedPath, sizeBytes: 4 })
            .pipe(Effect.flip);
          expect(gitError).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
        }

        // Symlink escape outside root
        if (symlinksSupported) {
          yield* fileSystem.symlink(outsideDir, path.join(cwd, "escaped-folder"));
          const symlinkError = yield* service
            .createUploadUrl({ cwd, relativePath: "escaped-folder/pwn.txt", sizeBytes: 4 })
            .pipe(Effect.flip);
          expect(symlinkError).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
        }

        yield* fileSystem.makeDirectory(path.join(cwd, "bare-upload.git/objects"), {
          recursive: true,
        });
        yield* fileSystem.makeDirectory(path.join(cwd, "bare-upload.git/refs"), {
          recursive: true,
        });
        const bareCompleteError = yield* service
          .createUploadUrl({ cwd, relativePath: "bare-upload.git/HEAD", sizeBytes: 4 })
          .pipe(Effect.flip);
        expect(bareCompleteError).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);

        yield* fileSystem.makeDirectory(config.secretsDir, { recursive: true });
        const internalError = yield* service
          .createUploadUrl({
            cwd: config.baseDir,
            relativePath: path.relative(config.baseDir, path.join(config.secretsDir, "key")),
            sizeBytes: 4,
          })
          .pipe(Effect.flip);
        expect(internalError).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
      }),
  );

  it.effect("returns 507 when free disk space falls below the 1 GB reserve", () =>
    Effect.gen(function* () {
      const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
      const cwd = yield* makeTempDir();
      const nativeStatfs = NodeFSP.statfs;
      const spy = vi.spyOn(NodeFSP, "statfs").mockResolvedValue({
        bavail: 512,
        bsize: 1024 * 1024,
      } as NodeFS.StatsFs);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          spy.mockImplementation(nativeStatfs);
        }),
      );

      const stored = yield* mintAndStore(
        service,
        { cwd, relativePath: "large.bin", sizeBytes: 16 },
        new Uint8Array(16),
      );
      expect(stored).toEqual({
        ok: false,
        status: 507,
        detail: "Not enough disk space for this file.",
      });
      expect(yield* listPartFiles(cwd)).toEqual([]);
    }),
  );

  it.effect("enforces 50 MB relay cap (413) vs direct route uploads over HTTP", () =>
    Effect.gen(function* () {
      const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* makeTempDir();

      const services = yield* Layer.build(
        HttpRouter.serve(ServerHttp.layerWorkspaceUploadRoute, {
          disableListenLog: true,
          disableLogger: true,
        }).pipe(
          Layer.provideMerge(Layer.succeed(WorkspaceFileSystem.WorkspaceFileSystem, service)),
          Layer.provideMerge(NodeHttpServer.layerTest),
        ),
      );
      const client = Context.get(services, HttpClient.HttpClient);

      // 1. >50 MB over relay / forwarded tunnel is rejected with 413 before reading body
      const oversizedBytes = PROVIDER_SEND_TURN_MAX_FILE_BYTES + 1;
      const oversizedMint = yield* service.createUploadUrl({
        cwd,
        relativePath: "archive.tar",
        sizeBytes: oversizedBytes,
      });
      expect(oversizedMint.status).toBe("ready");
      if (oversizedMint.status !== "ready") return;

      const relayResponse = yield* client.execute(
        HttpClientRequest.post(oversizedMint.relativeUrl, {
          headers: {
            "x-forwarded-prefix": "/relay",
            "content-length": String(oversizedBytes),
          },
          body: HttpBody.stream(Stream.empty, "application/octet-stream", oversizedBytes),
        }),
      );
      expect(relayResponse.status).toBe(413);
      expect(yield* fileSystem.exists(path.join(cwd, "archive.tar"))).toBe(false);
      const retryMint = yield* service.createUploadUrl({
        cwd,
        relativePath: "archive.tar",
        sizeBytes: 8,
      });
      expect(retryMint.status).toBe("ready");

      // 2. Direct route streaming upload succeeds with 204 and consumes single-use token
      const payload = new TextEncoder().encode("streamed over direct http");
      const directMint = yield* service.createUploadUrl({
        cwd,
        relativePath: "direct/hello.txt",
        sizeBytes: payload.byteLength,
        conflictMode: "overwrite",
      });
      expect(directMint.status).toBe("ready");
      if (directMint.status !== "ready") return;

      const directResponse = yield* client.execute(
        HttpClientRequest.post(directMint.relativeUrl, {
          body: HttpBody.uint8Array(payload, "text/plain"),
        }),
      );
      expect(directResponse.status).toBe(204);
      expect(yield* fileSystem.readFileString(path.join(cwd, "direct/hello.txt"))).toBe(
        "streamed over direct http",
      );
      const replayResponse = yield* client.execute(
        HttpClientRequest.post(directMint.relativeUrl, {
          body: HttpBody.uint8Array(
            new TextEncoder().encode("streamed over direct http"),
            "text/plain",
          ),
        }),
      );
      expect(replayResponse.status).toBe(404);

      // 3. Invalid token returns 404
      const missingResponse = yield* client.execute(
        HttpClientRequest.post(`${WORKSPACE_FILE_UPLOAD_ROUTE_PREFIX}/invalid.token`),
      );
      expect(missingResponse.status).toBe(404);
    }),
  );
});
