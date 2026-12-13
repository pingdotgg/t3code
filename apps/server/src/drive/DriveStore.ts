// oxlint-disable effecttsgo/node-builtin-import -- Effect's FileSystem has no statfs for the volume size
import * as NodeFSP from "node:fs/promises";

import {
  DRIVE_LIST_MAX_FILES,
  DRIVE_TEXT_READ_MAX_BYTES,
  DRIVE_WRITE_MAX_BYTES,
  DriveError,
  type DriveDeleteFileInput,
  type DriveDeleteFileResult,
  type DriveFailure,
  type DriveFile,
  type DriveListFilesInput,
  type DriveListFilesResult,
  type DriveReadFileInput,
  type DriveReadFileResult,
  type DriveScopeSummary,
  type DriveSummaryResult,
  type DriveWriteFileInput,
  type DriveWriteFileResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";

const LIST_TEXT_MAX_BYTES = 64 * 1024;
const BINARY_SNIFF_BYTES = 8 * 1024;

/**
 * Plain folders under the state directory that threads share. Agents use the same files by path,
 * so nothing here is cached: every call reads the disk.
 */
export class DriveStore extends Context.Service<
  DriveStore,
  {
    readonly summary: Effect.Effect<DriveSummaryResult, DriveError>;
    readonly listFiles: (
      input: DriveListFilesInput,
    ) => Effect.Effect<DriveListFilesResult, DriveError>;
    readonly readFile: (
      input: DriveReadFileInput,
    ) => Effect.Effect<DriveReadFileResult, DriveError>;
    readonly writeFile: (
      input: DriveWriteFileInput,
    ) => Effect.Effect<DriveWriteFileResult, DriveError>;
    readonly deleteFile: (
      input: DriveDeleteFileInput,
    ) => Effect.Effect<DriveDeleteFileResult, DriveError>;
  }
>()("t3/drive/DriveStore") {}

const failWith = (failure: DriveFailure, message: string) => (cause: unknown) =>
  new DriveError({ failure, message, cause });

const EPOCH_ISO = "1970-01-01T00:00:00.000Z";
const isoMtime = (mtime: Option.Option<Date>) =>
  Option.match(mtime, { onNone: () => EPOCH_ISO, onSome: (date) => date.toISOString() });

const isBinary = (bytes: Uint8Array) =>
  bytes.subarray(0, BINARY_SNIFF_BYTES).some((byte) => byte === 0);

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const root = path.join(config.stateDir, "drive");

  const scopeDir = (scope: string) => path.join(root, scope);

  const resolveFile = Effect.fnUntraced(function* (scope: string, relativePath: string) {
    const segments = relativePath
      .replaceAll("\\", "/")
      .split("/")
      .filter((segment) => segment !== "" && segment !== ".");
    if (
      path.isAbsolute(relativePath) ||
      segments.length === 0 ||
      segments.some((segment) => segment === "..")
    ) {
      return yield* new DriveError({
        failure: "invalid_path",
        message: `'${relativePath}' is not a path inside the drive.`,
      });
    }
    const dir = scopeDir(scope);
    return { dir, absolute: path.join(dir, ...segments), relative: segments.join("/") };
  });

  // Links an agent left in a scope may point anywhere; only follow ones that stay inside it.
  const assertContained = Effect.fnUntraced(function* (dir: string, target: string) {
    const [realDir, realTarget] = yield* Effect.all([
      fileSystem.realPath(dir),
      fileSystem.realPath(target),
    ]).pipe(Effect.mapError(failWith("not_found", "The file does not exist.")));
    if (!isWithinRoot(path, realTarget, realDir)) {
      return yield* new DriveError({
        failure: "invalid_path",
        message: "The file links outside its drive.",
      });
    }
  });

  const walk = Effect.fn("DriveStore.walk")(function* (dir: string, prefix: string | undefined) {
    const exists = yield* fileSystem.exists(dir).pipe(Effect.orElseSucceed(() => false));
    if (!exists) return { files: [] as Array<DriveFile & { absolute: string }>, truncated: false };
    const entries = yield* fileSystem
      .readDirectory(dir, { recursive: true })
      .pipe(Effect.mapError(failWith("operation_failed", "Could not list the drive.")));
    const normalized = entries
      .map((entry) => entry.replaceAll("\\", "/"))
      .filter((entry) => prefix === undefined || entry.startsWith(`${prefix}/`))
      .toSorted();
    const realDir = yield* fileSystem.realPath(dir).pipe(Effect.orElseSucceed(() => dir));
    const files: Array<DriveFile & { absolute: string }> = [];
    for (const entry of normalized) {
      if (files.length >= DRIVE_LIST_MAX_FILES) return { files, truncated: true };
      const absolute = path.join(dir, entry);
      const info = yield* fileSystem.stat(absolute).pipe(Effect.option);
      if (Option.isNone(info) || info.value.type !== "File") continue;
      const real = yield* fileSystem.realPath(absolute).pipe(Effect.option);
      if (Option.isNone(real) || !isWithinRoot(path, real.value, realDir)) continue;
      files.push({
        path: entry,
        absolute,
        byteLength: Number(info.value.size),
        updatedAt: isoMtime(info.value.mtime),
      });
    }
    return { files, truncated: false };
  });

  const summary: DriveStore["Service"]["summary"] = Effect.gen(function* () {
    const capacityBytes = yield* Effect.promise(() =>
      NodeFSP.statfs(config.stateDir).then(
        (stats) => stats.blocks * stats.bsize,
        () => null,
      ),
    );
    const exists = yield* fileSystem.exists(root).pipe(Effect.orElseSucceed(() => false));
    if (!exists) return { rootPath: root, capacityBytes, scopes: [] };
    const names = yield* fileSystem
      .readDirectory(root)
      .pipe(Effect.mapError(failWith("operation_failed", "Could not list the drive.")));
    const scopes = yield* Effect.forEach(
      names.toSorted(),
      Effect.fnUntraced(function* (scope) {
        const dir = scopeDir(scope);
        const info = yield* fileSystem.stat(dir).pipe(Effect.option);
        if (Option.isNone(info) || info.value.type !== "Directory") return [];
        const { files } = yield* walk(dir, undefined);
        const latest = files.reduce<string | null>(
          (max, file) => (max === null || file.updatedAt > max ? file.updatedAt : max),
          null,
        );
        return [
          {
            scope,
            path: dir,
            fileCount: files.length,
            totalBytes: files.reduce((sum, file) => sum + file.byteLength, 0),
            updatedAt:
              latest ?? Option.getOrNull(Option.map(info.value.mtime, (d) => d.toISOString())),
          } satisfies DriveScopeSummary,
        ];
      }),
    );
    return { rootPath: root, capacityBytes, scopes: scopes.flat() };
  }).pipe(Effect.withSpan("DriveStore.summary"));

  const listFiles: DriveStore["Service"]["listFiles"] = Effect.fn("DriveStore.listFiles")(
    function* (input) {
      const dir = scopeDir(input.scope);
      const prefix =
        input.prefix === undefined
          ? undefined
          : (yield* resolveFile(input.scope, input.prefix)).relative;
      const { files, truncated } = yield* walk(dir, prefix);
      const withText = yield* Effect.forEach(files, ({ absolute, ...file }) =>
        input.includeText !== true || file.byteLength > LIST_TEXT_MAX_BYTES
          ? Effect.succeed(file)
          : fileSystem.readFile(absolute).pipe(
              Effect.map((bytes) =>
                isBinary(bytes) ? file : { ...file, text: new TextDecoder().decode(bytes) },
              ),
              Effect.orElseSucceed(() => file),
            ),
      );
      return { path: dir, files: withText, truncated };
    },
  );

  const readFile: DriveStore["Service"]["readFile"] = Effect.fn("DriveStore.readFile")(
    function* (input) {
      const target = yield* resolveFile(input.scope, input.path);
      yield* assertContained(target.dir, target.absolute);
      const info = yield* fileSystem
        .stat(target.absolute)
        .pipe(Effect.mapError(failWith("not_found", "The file does not exist.")));
      if (info.type !== "File") {
        return yield* new DriveError({ failure: "not_found", message: "The path is not a file." });
      }
      const bytes = yield* fileSystem
        .readFile(target.absolute)
        .pipe(Effect.mapError(failWith("operation_failed", "Could not read the file.")));
      const binary = isBinary(bytes);
      const truncated = !binary && bytes.byteLength > DRIVE_TEXT_READ_MAX_BYTES;
      return {
        path: target.relative,
        byteLength: bytes.byteLength,
        updatedAt: isoMtime(info.mtime),
        binary,
        contents: binary
          ? ""
          : new TextDecoder().decode(
              truncated ? bytes.subarray(0, DRIVE_TEXT_READ_MAX_BYTES) : bytes,
            ),
        truncated,
      };
    },
  );

  const writeFile: DriveStore["Service"]["writeFile"] = Effect.fn("DriveStore.writeFile")(
    function* (input) {
      const target = yield* resolveFile(input.scope, input.path);
      const bytes =
        input.encoding === "base64"
          ? new Uint8Array(Buffer.from(input.contents, "base64"))
          : new TextEncoder().encode(input.contents);
      if (bytes.byteLength > DRIVE_WRITE_MAX_BYTES) {
        return yield* new DriveError({
          failure: "too_large",
          message: "The file is larger than the drive accepts in one upload.",
        });
      }
      const parent = path.dirname(target.absolute);
      yield* fileSystem
        .makeDirectory(parent, { recursive: true })
        .pipe(Effect.mapError(failWith("operation_failed", "Could not create the folder.")));
      yield* assertContained(target.dir, parent);
      const exists = yield* fileSystem
        .exists(target.absolute)
        .pipe(Effect.orElseSucceed(() => false));
      if (exists && input.createOnly === true) {
        return yield* new DriveError({
          failure: "already_exists",
          message: `'${target.relative}' already exists.`,
        });
      }
      if (exists) yield* assertContained(target.dir, target.absolute);
      yield* fileSystem
        .writeFile(target.absolute, bytes)
        .pipe(Effect.mapError(failWith("operation_failed", "Could not write the file.")));
      const info = yield* fileSystem.stat(target.absolute).pipe(Effect.option);
      return {
        path: target.relative,
        byteLength: bytes.byteLength,
        updatedAt: Option.isSome(info)
          ? isoMtime(info.value.mtime)
          : DateTime.formatIso(yield* DateTime.now),
      };
    },
  );

  const deleteFile: DriveStore["Service"]["deleteFile"] = Effect.fn("DriveStore.deleteFile")(
    function* (input) {
      const target = yield* resolveFile(input.scope, input.path);
      yield* assertContained(target.dir, path.dirname(target.absolute));
      yield* fileSystem
        .remove(target.absolute)
        .pipe(Effect.mapError(failWith("not_found", "The file does not exist.")));
      // Drop folders the delete emptied, so an emptied scope reads as empty, not as clutter.
      let parent = path.dirname(target.absolute);
      while (parent !== target.dir && isWithinRoot(path, parent, target.dir)) {
        const left = yield* fileSystem.readDirectory(parent).pipe(Effect.orElseSucceed(() => [""]));
        if (left.length > 0) break;
        yield* fileSystem.remove(parent).pipe(Effect.ignore);
        parent = path.dirname(parent);
      }
      return {};
    },
  );

  return DriveStore.of({ summary, listFiles, readFile, writeFile, deleteFile });
});

export const layer = Layer.effect(DriveStore, make);
