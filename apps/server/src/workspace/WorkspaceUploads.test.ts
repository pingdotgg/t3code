import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { WORKSPACE_UPLOAD_IDLE_TTL_MS, WORKSPACE_UPLOAD_PART_SUFFIX } from "@t3tools/contracts";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";
import * as WorkspaceUploads from "./WorkspaceUploads.ts";

const encoder = new TextEncoder();
const bytes = (text: string) => Stream.make(encoder.encode(text));

const supportLayer = (stateBaseDir: string) =>
  Layer.empty.pipe(
    Layer.provideMerge(WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer))),
    Layer.provideMerge(WorkspacePaths.layer),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(ServerConfig.ServerConfig.layerTest(process.cwd(), stateBaseDir)),
    Layer.provideMerge(NodeServices.layer),
  );

/** A fresh service over its own state dir; `stateBaseDir` lets two instances share one, as a restart does. */
const uploadsLayer = (stateBaseDir: string) =>
  WorkspaceUploads.layer.pipe(Layer.provideMerge(supportLayer(stateBaseDir)));

const withUploads = <A, E>(
  body: (
    uploads: WorkspaceUploads.WorkspaceUploads["Service"],
    root: string,
  ) => Effect.Effect<
    A,
    E,
    FileSystem.FileSystem | Path.Path | WorkspaceEntries.WorkspaceEntries | Scope.Scope
  >,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const stateDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-uploads-state-" });
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-uploads-root-" });
    return yield* Effect.flatMap(WorkspaceUploads.WorkspaceUploads, (uploads) =>
      body(uploads, root),
    ).pipe(Effect.provide(uploadsLayer(stateDir)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const listDirectory = (directory: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fileSystem) => fileSystem.readDirectory(directory)).pipe(
    Effect.map((names) => names.toSorted()),
  );

const readText = (filePath: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fileSystem) => fileSystem.readFileString(filePath));

describe("WorkspaceUploads", () => {
  it.effect("publishes chunks into a project folder and resumes from the server's offset", () =>
    withUploads((uploads, root) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const created = yield* uploads.create({
          workspaceRoot: root,
          directory: "raw",
          path: "shoot/IMG_0001.CR3",
          sizeBytes: 6,
        });
        expect(created.relativeUrl).toBe(`/api/workspace-uploads/${created.uploadId}`);

        const first = yield* uploads.appendChunk({
          uploadId: created.uploadId,
          offset: 0,
          body: bytes("abc"),
        });
        expect(first).toEqual({ _tag: "Accepted", status: { receivedBytes: 3, sizeBytes: 6 } });

        // A client that lost the response retries from a stale offset.
        const stale = yield* uploads.appendChunk({
          uploadId: created.uploadId,
          offset: 0,
          body: bytes("abc"),
        });
        expect(stale._tag).toBe("Conflict");
        expect(yield* uploads.status(created.uploadId)).toEqual({ receivedBytes: 3, sizeBytes: 6 });

        // The listing hides the part file while bytes are still arriving.
        const entries = yield* WorkspaceEntries.WorkspaceEntries;
        const listed = yield* entries.list({ cwd: root, directoryPath: "raw/shoot" });
        expect(listed.entries).toEqual([]);

        const last = yield* uploads.appendChunk({
          uploadId: created.uploadId,
          offset: 3,
          body: bytes("def"),
        });
        const finalPath = path.join(yield* realPath(root), "raw", "shoot", "IMG_0001.CR3");
        expect(last).toEqual({
          _tag: "Accepted",
          status: { receivedBytes: 6, sizeBytes: 6, path: finalPath },
        });
        expect(yield* readText(finalPath)).toBe("abcdef");
        expect(yield* listDirectory(path.dirname(finalPath))).toEqual(["IMG_0001.CR3"]);
        expect(yield* uploads.status(created.uploadId)).toBeNull();
      }),
    ),
  );

  it.effect("keeps both files when the name is taken, including two uploads racing", () =>
    withUploads((uploads, root) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fileSystem.writeFileString(path.join(root, "photo.jpg"), "original");

        const a = yield* uploads.create({
          workspaceRoot: root,
          directory: "",
          path: "photo.jpg",
          sizeBytes: 1,
        });
        const b = yield* uploads.create({
          workspaceRoot: root,
          directory: "",
          path: "photo.jpg",
          sizeBytes: 1,
        });
        yield* uploads.appendChunk({ uploadId: a.uploadId, offset: 0, body: bytes("a") });
        yield* uploads.appendChunk({ uploadId: b.uploadId, offset: 0, body: bytes("b") });

        expect(yield* listDirectory(root)).toEqual(["photo (1).jpg", "photo (2).jpg", "photo.jpg"]);
        expect(yield* readText(path.join(root, "photo.jpg"))).toBe("original");
        expect(yield* readText(path.join(root, "photo (1).jpg"))).toBe("a");
        expect(yield* readText(path.join(root, "photo (2).jpg"))).toBe("b");
      }),
    ),
  );

  it.effect("rejects names and relative folders that leave the project", () =>
    withUploads((uploads, root) =>
      Effect.gen(function* () {
        const failure = (input: { directory: string; path: string; workspaceRoot?: string }) =>
          uploads.create({ workspaceRoot: root, sizeBytes: 1, ...input }).pipe(
            Effect.flip,
            Effect.map((error) => error.failure),
          );

        expect(yield* failure({ directory: "", path: "../escape.txt" })).toBe("invalid-path");
        expect(yield* failure({ directory: "", path: "a\\..\\b.txt" })).toBe("invalid-path");
        expect(yield* failure({ directory: "", path: "dir//b.txt" })).toBe("invalid-path");
        expect(yield* failure({ directory: "..", path: "escape.txt" })).toBe("outside-workspace");
        expect(
          yield* uploads
            .create({ workspaceRoot: undefined, directory: "raw", path: "a.txt", sizeBytes: 1 })
            .pipe(
              Effect.flip,
              Effect.map((error) => error.failure),
            ),
        ).toBe("workspace-not-found");
        expect(yield* listDirectory(root)).toEqual([]);
      }),
    ),
  );

  it.effect.skipIf(!symlinksSupported)(
    "refuses a project folder that links outside the project",
    () =>
      withUploads((uploads, root) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const outside = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3-uploads-outside-",
          });
          yield* fileSystem.symlink(outside, path.join(root, "linked"));

          const error = yield* uploads
            .create({
              workspaceRoot: root,
              directory: "linked/nested",
              path: "a.txt",
              sizeBytes: 1,
            })
            .pipe(Effect.flip);
          expect(error.failure).toBe("outside-workspace");
          expect(yield* listDirectory(outside)).toEqual([]);
        }),
      ),
  );

  it.effect("writes into an absolute folder outside any project", () =>
    withUploads((uploads) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const pictures = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-uploads-abs-" });

        const created = yield* uploads.create({
          workspaceRoot: undefined,
          directory: pictures,
          path: "raw/IMG.CR3",
          sizeBytes: 2,
        });
        const result = yield* uploads.appendChunk({
          uploadId: created.uploadId,
          offset: 0,
          body: bytes("ok"),
        });
        expect(result._tag === "Accepted" && result.status.path).toBe(
          path.join(yield* realPath(pictures), "raw", "IMG.CR3"),
        );

        const missing = yield* uploads
          .create({
            workspaceRoot: undefined,
            directory: path.join(pictures, "does-not-exist"),
            path: "a.txt",
            sizeBytes: 1,
          })
          .pipe(Effect.flip);
        expect(missing.failure).toBe("not-a-directory");
      }),
    ),
  );

  it.effect("keeps the bytes a broken request delivered and resumes after them", () =>
    withUploads((uploads, root) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const created = yield* uploads.create({
          workspaceRoot: root,
          directory: "",
          path: "big.bin",
          sizeBytes: 6,
        });
        const broken = yield* uploads.appendChunk({
          uploadId: created.uploadId,
          offset: 0,
          body: Stream.concat(
            bytes("abcd"),
            Stream.fail(
              new WorkspaceUploads.WorkspaceUploadBodyError({ cause: "connection reset" }),
            ),
          ),
        });
        expect(broken).toEqual({ _tag: "Failed", status: { receivedBytes: 4, sizeBytes: 6 } });

        yield* uploads.appendChunk({ uploadId: created.uploadId, offset: 4, body: bytes("ef") });
        expect(yield* readText(path.join(root, "big.bin"))).toBe("abcdef");
      }),
    ),
  );

  it.effect("ends an upload that sends bytes past the declared size", () =>
    withUploads((uploads, root) =>
      Effect.gen(function* () {
        const created = yield* uploads.create({
          workspaceRoot: root,
          directory: "",
          path: "a.bin",
          sizeBytes: 3,
        });
        const result = yield* uploads.appendChunk({
          uploadId: created.uploadId,
          offset: 0,
          body: bytes("abcdef"),
        });
        expect(result).toEqual({ _tag: "TooLarge", status: { receivedBytes: 3, sizeBytes: 3 } });
        expect(yield* uploads.status(created.uploadId)).toBeNull();
        expect(yield* listDirectory(root)).toEqual([]);
      }),
    ),
  );

  it.effect("publishes an empty file from an empty chunk", () =>
    withUploads((uploads, root) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const created = yield* uploads.create({
          workspaceRoot: root,
          directory: "",
          path: "empty.txt",
          sizeBytes: 0,
        });
        const result = yield* uploads.appendChunk({
          uploadId: created.uploadId,
          offset: 0,
          body: Stream.empty,
        });
        expect(result._tag).toBe("Accepted");
        expect(yield* readText(path.join(root, "empty.txt"))).toBe("");
      }),
    ),
  );

  it.effect("cancel and idle expiry both remove the partial file", () =>
    withUploads((uploads, root) =>
      Effect.gen(function* () {
        const cancelled = yield* uploads.create({
          workspaceRoot: root,
          directory: "",
          path: "a.bin",
          sizeBytes: 4,
        });
        const idle = yield* uploads.create({
          workspaceRoot: root,
          directory: "",
          path: "b.bin",
          sizeBytes: 4,
        });
        expect(
          (yield* listDirectory(root)).filter((name) =>
            name.endsWith(WORKSPACE_UPLOAD_PART_SUFFIX),
          ),
        ).toHaveLength(2);

        yield* uploads.cancel(cancelled.uploadId);
        expect(yield* uploads.status(cancelled.uploadId)).toBeNull();
        expect(yield* listDirectory(root)).toHaveLength(1);

        yield* TestClock.adjust(WORKSPACE_UPLOAD_IDLE_TTL_MS);
        expect(yield* uploads.status(idle.uploadId)).toBeNull();
        expect(yield* listDirectory(root)).toEqual([]);
      }),
    ),
  );

  it.effect("removes partial files a previous server left behind", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const stateDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-uploads-state-" });
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-uploads-root-" });
      const start = Effect.flatMap(WorkspaceUploads.WorkspaceUploads, (uploads) =>
        uploads.create({ workspaceRoot: root, directory: "", path: "a.bin", sizeBytes: 4 }),
      );

      yield* start.pipe(Effect.provide(uploadsLayer(stateDir)));
      expect(yield* listDirectory(root)).toHaveLength(1);

      yield* WorkspaceUploads.WorkspaceUploads.pipe(Effect.provide(uploadsLayer(stateDir)));
      expect(yield* listDirectory(root)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("upload names", () => {
  it("numbers collisions before the extension", () => {
    expect(WorkspaceUploads.collisionName("IMG.CR3", 0)).toBe("IMG.CR3");
    expect(WorkspaceUploads.collisionName("IMG.CR3", 2)).toBe("IMG (2).CR3");
    expect(WorkspaceUploads.collisionName("Makefile", 1)).toBe("Makefile (1)");
    expect(WorkspaceUploads.collisionName(".env", 1)).toBe(".env (1)");
  });

  it("rejects segments Windows cannot store", () => {
    expect(WorkspaceUploads.isValidUploadSegment("IMG_0001.CR3", "win32")).toBe(true);
    expect(WorkspaceUploads.isValidUploadSegment("con.txt", "win32")).toBe(false);
    expect(WorkspaceUploads.isValidUploadSegment("a:b", "win32")).toBe(false);
    expect(WorkspaceUploads.isValidUploadSegment("trailing.", "win32")).toBe(false);
    expect(WorkspaceUploads.isValidUploadSegment("a:b", "linux")).toBe(true);
  });
});

const realPath = (target: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fileSystem) => fileSystem.realPath(target));
