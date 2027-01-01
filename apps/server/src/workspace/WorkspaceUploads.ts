// @effect-diagnostics nodeBuiltinImport:off
/**
 * WorkspaceUploads - streams files from clients into folders on the environment.
 *
 * An upload is a server-held session named by a random id; the id in the URL is
 * the credential, like a signed asset URL. Bytes arrive in ordered chunks and land
 * in a hidden part file beside the destination, so publishing is a same-directory
 * link or rename. A name that already exists keeps both files.
 *
 * @module WorkspaceUploads
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";

import {
  ProjectUploadError,
  WORKSPACE_UPLOAD_CHUNK_BYTES,
  WORKSPACE_UPLOAD_IDLE_TTL_MS,
  WORKSPACE_UPLOAD_PART_SUFFIX,
  type ProjectCreateUploadResult,
  type ProjectUploadFailure,
  type WorkspaceUploadStatus,
} from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";

export const WORKSPACE_UPLOAD_ROUTE_PREFIX = "/api/workspace-uploads";
const MAX_ACTIVE_UPLOADS = 64;
const FREE_SPACE_MARGIN_BYTES = 256 * 1024 * 1024;
const MAX_NAME_COLLISIONS = 1000;
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\..*)?$/i;
const WINDOWS_INVALID_CHARACTERS = /[<>:"|?*]/;

/** The request body broke off before the chunk ended. */
export class WorkspaceUploadBodyError extends Data.TaggedError("WorkspaceUploadBodyError")<{
  readonly cause: unknown;
}> {}

class WorkspaceUploadFileError extends Data.TaggedError("WorkspaceUploadFileError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

class UploadChunkOverflow extends Data.TaggedError("UploadChunkOverflow")<{}> {}

/** Lets the next server find part files a crash or restart left behind. */
const UploadRegistryEntry = Schema.fromJsonString(Schema.Struct({ partPath: Schema.String }));
const decodeUploadRegistryEntry = Schema.decodeUnknownEffect(UploadRegistryEntry);
const encodeUploadRegistryEntry = Schema.encodeSync(UploadRegistryEntry);

interface UploadSession {
  readonly id: string;
  readonly directory: string;
  readonly fileName: string;
  readonly partPath: string;
  readonly registryPath: string;
  readonly sizeBytes: number;
  readonly identity: { readonly dev: number; readonly ino: number };
  /** Set for uploads into a project, whose file index should see the new file. */
  readonly workspaceRoot: string | undefined;
  receivedBytes: number;
  lastActivityMs: number;
  busy: boolean;
}

export type WorkspaceUploadChunkResult =
  | { readonly _tag: "Accepted"; readonly status: WorkspaceUploadStatus }
  | { readonly _tag: "NotFound" }
  /** Another chunk is in flight, or the offset is not where the file ends. */
  | { readonly _tag: "Conflict"; readonly status: WorkspaceUploadStatus }
  | { readonly _tag: "TooLarge"; readonly status: WorkspaceUploadStatus }
  | { readonly _tag: "Failed"; readonly status: WorkspaceUploadStatus };

export class WorkspaceUploads extends Context.Service<
  WorkspaceUploads,
  {
    /**
     * Reserves a part file for one upload. Relative directories need
     * `workspaceRoot` and must stay inside it, symlinks included. Absolute
     * directories are written in place, as absolute reads are.
     */
    readonly create: (input: {
      readonly workspaceRoot: string | undefined;
      readonly directory: string;
      readonly path: string;
      readonly sizeBytes: number;
    }) => Effect.Effect<ProjectCreateUploadResult, ProjectUploadError>;
    readonly status: (uploadId: string) => Effect.Effect<WorkspaceUploadStatus | null>;
    /** Appends one chunk that starts at `offset`, publishing the file after the last byte. */
    readonly appendChunk: (input: {
      readonly uploadId: string;
      readonly offset: number;
      readonly body: Stream.Stream<Uint8Array, WorkspaceUploadBodyError>;
    }) => Effect.Effect<WorkspaceUploadChunkResult>;
    readonly cancel: (uploadId: string) => Effect.Effect<void>;
  }
>()("t3/workspace/WorkspaceUploads") {}

const uploadError = (failure: ProjectUploadFailure, message: string, cause?: unknown) =>
  new ProjectUploadError({ failure, message, ...(cause === undefined ? {} : { cause }) });

/** One folder or file name from a client: no separators, traversal, or names Windows refuses. */
export function isValidUploadSegment(segment: string, platform: NodeJS.Platform): boolean {
  if (segment === "" || segment === "." || segment === "..") return false;
  if (Buffer.byteLength(segment) > 255) return false;
  if (/[/\\\p{Cc}]/u.test(segment)) return false;
  if (platform === "win32") {
    if (WINDOWS_INVALID_CHARACTERS.test(segment)) return false;
    if (WINDOWS_RESERVED_NAME.test(segment) || /[. ]$/.test(segment)) return false;
  }
  return true;
}

/** `photo.cr3` → `photo (1).cr3`; names without an extension take the suffix at the end. */
export function collisionName(fileName: string, attempt: number): string {
  if (attempt === 0) return fileName;
  const dot = fileName.lastIndexOf(".");
  const hasExtension = dot > 0;
  const base = hasExtension ? fileName.slice(0, dot) : fileName;
  const extension = hasExtension ? fileName.slice(dot) : "";
  return `${base} (${attempt})${extension}`;
}

const errorCode = (cause: unknown) =>
  typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined;

export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
  const platform = yield* HostProcessPlatform;
  const registryDir = path.join(config.stateDir, "workspace-uploads");
  const sessions = new Map<string, UploadSession>();

  const removeQuietly = (filePath: string) =>
    fileSystem.remove(filePath, { force: true }).pipe(Effect.ignore);

  const discard = (session: UploadSession) => {
    sessions.delete(session.id);
    return Effect.all([removeQuietly(session.partPath), removeQuietly(session.registryPath)], {
      discard: true,
    });
  };

  // No session survives a restart, so every registered part file is an orphan.
  yield* fileSystem.readDirectory(registryDir).pipe(
    Effect.flatMap((names) =>
      Effect.forEach(
        names.filter((name) => name.endsWith(".json")),
        (name) => {
          const registryPath = path.join(registryDir, name);
          return fileSystem.readFileString(registryPath).pipe(
            Effect.flatMap(decodeUploadRegistryEntry),
            Effect.flatMap(({ partPath }) =>
              partPath.endsWith(WORKSPACE_UPLOAD_PART_SUFFIX)
                ? removeQuietly(partPath)
                : Effect.void,
            ),
            Effect.ignore,
            Effect.andThen(removeQuietly(registryPath)),
          );
        },
        { discard: true },
      ),
    ),
    Effect.ignore,
  );

  const sweepIdle = Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const idle = [...sessions.values()].filter(
      (session) => !session.busy && nowMs - session.lastActivityMs >= WORKSPACE_UPLOAD_IDLE_TTL_MS,
    );
    yield* Effect.forEach(idle, discard, { discard: true });
  });

  const statusOf = (session: UploadSession): WorkspaceUploadStatus => ({
    receivedBytes: session.receivedBytes,
    sizeBytes: session.sizeBytes,
  });

  const realPathWithin = (root: string, target: string) => {
    const relative = path.relative(root, target);
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  };

  /** The nearest directory at or above `target` that exists, canonicalised. */
  const canonicalExistingAncestor = Effect.fn("WorkspaceUploads.canonicalExistingAncestor")(
    function* (target: string) {
      let current = target;
      while (true) {
        if (yield* fileSystem.exists(current)) return yield* fileSystem.realPath(current);
        const parent = path.dirname(current);
        if (parent === current) return current;
        current = parent;
      }
    },
  );

  const resolveDirectory = Effect.fn("WorkspaceUploads.resolveDirectory")(function* (input: {
    readonly workspaceRoot: string | undefined;
    readonly directory: string;
    readonly subdirectories: ReadonlyArray<string>;
  }) {
    if (path.isAbsolute(input.directory)) {
      const base = path.normalize(input.directory);
      const info = yield* fileSystem
        .stat(base)
        .pipe(
          Effect.mapError((cause) =>
            uploadError("not-a-directory", `Folder '${base}' does not exist.`, cause),
          ),
        );
      if (info.type !== "Directory") {
        return yield* uploadError("not-a-directory", `'${base}' is not a folder.`);
      }
      const target = path.join(base, ...input.subdirectories);
      yield* fileSystem.makeDirectory(target, { recursive: true });
      return { directory: yield* fileSystem.realPath(target), workspaceRoot: undefined };
    }

    if (input.workspaceRoot === undefined) {
      return yield* uploadError(
        "workspace-not-found",
        "A project or thread is required to upload into a relative folder.",
      );
    }
    const workspaceRoot = yield* workspacePaths
      .normalizeWorkspaceRoot(input.workspaceRoot)
      .pipe(
        Effect.mapError((cause) =>
          uploadError("workspace-not-found", "The project folder is not available.", cause),
        ),
      );
    const relative = [input.directory, ...input.subdirectories].filter(Boolean).join("/");
    const lexical =
      relative === ""
        ? workspaceRoot
        : (yield* workspacePaths
            .resolveRelativePathWithinRoot({ workspaceRoot, relativePath: relative })
            .pipe(
              Effect.mapError((cause) =>
                uploadError("outside-workspace", `'${relative}' is outside the project.`, cause),
              ),
            )).absolutePath;
    // Containment follows symlinks: check the part that exists before creating the rest,
    // then check the created folder again in case a link appeared in between.
    const canonicalRoot = yield* fileSystem.realPath(workspaceRoot);
    const outside = uploadError("outside-workspace", `'${relative}' is outside the project.`);
    if (!realPathWithin(canonicalRoot, yield* canonicalExistingAncestor(lexical))) {
      return yield* outside;
    }
    yield* fileSystem.makeDirectory(lexical, { recursive: true });
    const directory = yield* fileSystem.realPath(lexical);
    if (!realPathWithin(canonicalRoot, directory)) return yield* outside;
    return { directory, workspaceRoot };
  });

  const create: WorkspaceUploads["Service"]["create"] = Effect.fn("WorkspaceUploads.create")(
    function* (input) {
      yield* sweepIdle;
      if (sessions.size >= MAX_ACTIVE_UPLOADS) {
        return yield* uploadError("too-many-uploads", "Too many uploads are in progress.");
      }
      const segments = input.path.split("/");
      if (!segments.every((segment) => isValidUploadSegment(segment, platform))) {
        return yield* uploadError("invalid-path", `'${input.path}' is not a valid file path.`);
      }
      const fileName = segments.at(-1)!;
      const resolved = yield* resolveDirectory({
        workspaceRoot: input.workspaceRoot,
        directory: input.directory,
        subdirectories: segments.slice(0, -1),
      });

      const freeBytes = yield* Effect.tryPromise({
        try: () => NodeFSP.statfs(resolved.directory),
        catch: (cause) => new WorkspaceUploadFileError({ message: "statfs failed", cause }),
      }).pipe(
        Effect.map((stats) => stats.bavail * stats.bsize),
        // Some filesystems cannot report free space; the write itself still fails cleanly.
        Effect.orElseSucceed(() => Number.POSITIVE_INFINITY),
      );
      if (freeBytes < input.sizeBytes + FREE_SPACE_MARGIN_BYTES) {
        return yield* uploadError(
          "insufficient-space",
          `Not enough free space in '${resolved.directory}' for '${fileName}'.`,
        );
      }

      const id = NodeCrypto.randomBytes(32).toString("base64url");
      const partPath = path.join(
        resolved.directory,
        `.${fileName.slice(0, 200)}.${id.slice(0, 12)}${WORKSPACE_UPLOAD_PART_SUFFIX}`,
      );
      const registryPath = path.join(registryDir, `${id}.json`);
      yield* fileSystem.makeDirectory(registryDir, { recursive: true });
      yield* fileSystem.writeFileString(registryPath, encodeUploadRegistryEntry({ partPath }));
      const info = yield* Effect.scoped(
        Effect.flatMap(fileSystem.open(partPath, { flag: "wx" }), (file) => file.stat),
      ).pipe(Effect.tapError(() => removeQuietly(registryPath)));

      sessions.set(id, {
        id,
        directory: resolved.directory,
        fileName,
        partPath,
        registryPath,
        sizeBytes: input.sizeBytes,
        identity: { dev: info.dev, ino: Option.getOrElse(info.ino, () => 0) },
        workspaceRoot: resolved.workspaceRoot,
        receivedBytes: 0,
        lastActivityMs: yield* Clock.currentTimeMillis,
        busy: false,
      });
      return {
        uploadId: id,
        relativeUrl: `${WORKSPACE_UPLOAD_ROUTE_PREFIX}/${id}`,
        chunkSizeBytes: WORKSPACE_UPLOAD_CHUNK_BYTES,
      };
    },
    Effect.catchTag("PlatformError", (cause) =>
      Effect.fail(uploadError("filesystem", "Could not prepare the upload.", cause)),
    ),
  );

  /** Links the part file to the first free name, so an existing file is never replaced. */
  const publish = Effect.fn("WorkspaceUploads.publish")(function* (session: UploadSession) {
    for (let attempt = 0; attempt < MAX_NAME_COLLISIONS; attempt++) {
      const finalPath = path.join(session.directory, collisionName(session.fileName, attempt));
      const linked = yield* Effect.tryPromise({
        try: () => NodeFSP.link(session.partPath, finalPath).then(() => "linked" as const),
        catch: (cause) => new WorkspaceUploadFileError({ message: "link failed", cause }),
      }).pipe(
        Effect.catch((error) =>
          errorCode(error.cause) === "EEXIST"
            ? Effect.succeed("taken" as const)
            : // exFAT, FAT, and some network shares have no hard links.
              Effect.succeed("unsupported" as const),
        ),
      );
      if (linked === "linked") {
        yield* removeQuietly(session.partPath);
        return finalPath;
      }
      if (linked === "unsupported" && !(yield* fileSystem.exists(finalPath))) {
        yield* fileSystem.rename(session.partPath, finalPath);
        return finalPath;
      }
    }
    return yield* new WorkspaceUploadFileError({
      message: `No free name for '${session.fileName}'.`,
    });
  });

  const writeChunk = Effect.fn("WorkspaceUploads.writeChunk")(function* (
    session: UploadSession,
    body: Stream.Stream<Uint8Array, WorkspaceUploadBodyError>,
  ) {
    const limit = Math.min(WORKSPACE_UPLOAD_CHUNK_BYTES, session.sizeBytes - session.receivedBytes);
    const file = yield* fileSystem.open(session.partPath, { flag: "r+" });
    const info = yield* file.stat;
    if (
      info.dev !== session.identity.dev ||
      Option.getOrElse(info.ino, () => 0) !== session.identity.ino
    ) {
      return yield* new WorkspaceUploadFileError({
        message: "The partial upload file was replaced.",
      });
    }
    yield* file.seek(BigInt(session.receivedBytes), "start");
    let written = 0;
    const result = yield* Stream.runForEach(body, (chunk) => {
      const room = limit - written;
      const accepted = chunk.byteLength > room ? chunk.subarray(0, room) : chunk;
      const write =
        accepted.byteLength === 0
          ? Effect.void
          : file.writeAll(accepted).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  written += accepted.byteLength;
                }),
              ),
            );
      return chunk.byteLength > room
        ? write.pipe(Effect.andThen(Effect.fail(new UploadChunkOverflow())))
        : write;
    }).pipe(Effect.result);
    // Bytes that reached disk are the next part of the file, even when the
    // request broke off; drop anything a failed write left past them.
    session.receivedBytes += written;
    yield* file.truncate(session.receivedBytes);
    if (session.receivedBytes === session.sizeBytes) yield* file.sync;
    if (result._tag === "Success") return "ok" as const;
    return result.failure._tag === "UploadChunkOverflow"
      ? ("overflow" as const)
      : ("interrupted" as const);
  }, Effect.scoped);

  const appendChunk: WorkspaceUploads["Service"]["appendChunk"] = Effect.fn(
    "WorkspaceUploads.appendChunk",
  )(function* (input) {
    yield* sweepIdle;
    const session = sessions.get(input.uploadId);
    if (!session) return { _tag: "NotFound" } as const;
    if (session.busy || input.offset !== session.receivedBytes) {
      return { _tag: "Conflict", status: statusOf(session) } as const;
    }
    session.busy = true;
    return yield* Effect.gen(function* () {
      const outcome = yield* writeChunk(session, input.body);
      session.lastActivityMs = yield* Clock.currentTimeMillis;
      if (outcome === "overflow") {
        // More bytes than declared means the client lost track of the file; start over.
        yield* discard(session);
        return { _tag: "TooLarge", status: statusOf(session) } as const;
      }
      if (session.receivedBytes < session.sizeBytes) {
        return outcome === "ok"
          ? ({ _tag: "Accepted", status: statusOf(session) } as const)
          : ({ _tag: "Failed", status: statusOf(session) } as const);
      }
      const finalPath = yield* publish(session);
      sessions.delete(session.id);
      yield* removeQuietly(session.registryPath);
      if (session.workspaceRoot !== undefined) {
        yield* workspaceEntries.refresh(session.workspaceRoot);
      }
      return { _tag: "Accepted", status: { ...statusOf(session), path: finalPath } } as const;
    }).pipe(
      // Errors end the upload; an interrupted request leaves it resumable.
      Effect.catch((cause) =>
        Effect.logError("Workspace upload failed.", { uploadId: session.id, cause }).pipe(
          Effect.andThen(discard(session)),
          Effect.as({ _tag: "Failed", status: statusOf(session) } as const),
        ),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          session.busy = false;
        }),
      ),
    );
  });

  const status: WorkspaceUploads["Service"]["status"] = (uploadId) =>
    Effect.gen(function* () {
      yield* sweepIdle;
      const session = sessions.get(uploadId);
      return session ? statusOf(session) : null;
    });

  const cancel: WorkspaceUploads["Service"]["cancel"] = (uploadId) =>
    Effect.suspend(() => {
      const session = sessions.get(uploadId);
      return session ? discard(session) : Effect.void;
    });

  return WorkspaceUploads.of({ create, status, appendChunk, cancel });
});

export const layer = Layer.effect(WorkspaceUploads, make);
