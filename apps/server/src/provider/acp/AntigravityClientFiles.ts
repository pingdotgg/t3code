// oxlint-disable effecttsgo/node-builtin-import -- macOS needs native realpath to resolve the stored filename spelling.
import * as NodeFS from "node:fs";
import * as NodeUtil from "node:util";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { isNetworkPath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import { parseGitfileTarget } from "../../project/worktreeContainer.ts";

const CLIENT_FILE_MAX_BYTES = 8 * 1024 * 1024;
const GIT_POINTER_MAX_BYTES = 4096;
const READ_CHUNK_MAX_BYTES = 64 * 1024;

interface VerifiedFileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

interface VerifiedClientFileRoot {
  readonly path: string;
  readonly identity: VerifiedFileIdentity;
}

function extractFileIdentity(info: FileSystem.File.Info): VerifiedFileIdentity | undefined {
  return Option.isSome(info.ino) ? { dev: info.dev, ino: info.ino.value } : undefined;
}

function sameFileIdentity(a: VerifiedFileIdentity, b: VerifiedFileIdentity | undefined): boolean {
  return b !== undefined && a.dev === b.dev && a.ino === b.ino;
}

const realPathNative = NodeUtil.promisify<string, string>(NodeFS.realpath.native);
const realPath = Effect.fn("AntigravityClientFiles.realPath")(function* (
  fileSystem: FileSystem.FileSystem,
  filePath: string,
) {
  if ((yield* HostProcess.Platform) !== "darwin") return yield* fileSystem.realPath(filePath);
  return yield* Effect.tryPromise({
    try: () => realPathNative(filePath),
    catch: (cause) =>
      PlatformError.systemError({
        _tag: "Unknown",
        module: "FileSystem",
        method: "realPath",
        pathOrDescriptor: filePath,
        cause,
      }),
  });
});

const statIdentity = Effect.fn("AntigravityClientFiles.statIdentity")(function* (
  fileSystem: FileSystem.FileSystem,
  filePath: string,
  type: "File" | "Directory",
) {
  const info = yield* fileSystem.lstat(filePath);
  return info.type === type ? extractFileIdentity(info) : undefined;
});

// Windows has no O_NOFOLLOW, so there this follows links and callers must bind the opened file.
const openNoFollow = (fileSystem: FileSystem.FileSystem, filePath: string) =>
  fileSystem.open(filePath, { flag: "r", noFollow: true }).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "BadArgument",
      () => fileSystem.open(filePath, { flag: "r" }),
    ),
  );

/**
 * Read at most `maxBytes + 1` bytes in chunks sized to the observed file size, so a growing file is
 * never buffered whole and a small file never allocates a buffer sized for the limit.
 */
const readBoundedBytes = Effect.fn("AntigravityClientFiles.readBoundedBytes")(function* (
  file: FileSystem.File,
  maxBytes: number,
  expectedSize: number,
) {
  const chunks: Array<Uint8Array> = [];
  let total = 0;
  let chunkSize = Math.min(expectedSize + 1, READ_CHUNK_MAX_BYTES);
  while (total <= maxBytes) {
    const chunk = yield* file.readAlloc(Math.min(chunkSize, maxBytes + 1 - total));
    if (Option.isNone(chunk)) break;
    chunks.push(chunk.value);
    total += chunk.value.length;
    chunkSize = Math.min(
      expectedSize > total ? expectedSize - total + 1 : chunkSize * 2,
      READ_CHUNK_MAX_BYTES,
    );
  }
  if (total > maxBytes) return undefined;
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
});

const readGitPointer = Effect.fn("AntigravityClientFiles.readGitPointer")(function* (
  fileSystem: FileSystem.FileSystem,
  filePath: string,
  lstatInfo: FileSystem.File.Info,
) {
  const lstatId = extractFileIdentity(lstatInfo);
  if (
    lstatInfo.type !== "File" ||
    Number(lstatInfo.size) > GIT_POINTER_MAX_BYTES ||
    lstatId === undefined
  ) {
    return undefined;
  }
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const file = yield* openNoFollow(fileSystem, filePath);
      const fdInfo = yield* file.stat;
      if (
        fdInfo.type !== "File" ||
        Number(fdInfo.size) > GIT_POINTER_MAX_BYTES ||
        !sameFileIdentity(lstatId, extractFileIdentity(fdInfo))
      ) {
        return undefined;
      }
      const bytes = yield* readBoundedBytes(file, GIT_POINTER_MAX_BYTES, Number(fdInfo.size));
      if (bytes === undefined) return undefined;
      const contents = yield* Effect.try({
        try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        catch: () => undefined,
      }).pipe(Effect.option);
      return Option.isSome(contents) ? { contents: contents.value, identity: lstatId } : undefined;
    }),
  );
});

// Git strips only trailing line terminators, so pathname spaces are part of the path.
const lineValue = (contents: string | undefined) => contents?.match(/^([^\r\n]+)[\r\n]*$/u)?.[1];

const readMetadataLine = (fileSystem: FileSystem.FileSystem, filePath: string) =>
  fileSystem.lstat(filePath).pipe(
    Effect.flatMap((info) => readGitPointer(fileSystem, filePath, info)),
    Effect.map((pointer) => lineValue(pointer?.contents)),
  );

const isVerifiedRootIntact = Effect.fn("AntigravityClientFiles.isVerifiedRootIntact")(
  function* (fileSystem: FileSystem.FileSystem, root: VerifiedClientFileRoot) {
    if ((yield* realPath(fileSystem, root.path)) !== root.path) return false;
    return sameFileIdentity(root.identity, yield* statIdentity(fileSystem, root.path, "Directory"));
  },
  Effect.orElseSucceed(() => false),
);

/**
 * Find the linked worktree's backing directory when it contains the requested file. Git pointers
 * must be bounded single-line regular files, the backing directory must sit under its common
 * directory's `worktrees`, and its `gitdir` backlink must name this checkout's exact `.git` file.
 */
const resolveGitWorktreeDirectory = Effect.fn("AntigravityClientFiles.resolveGitWorktreeDirectory")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly cwd?: string | null;
    readonly filePath: string;
  }) {
    const { fileSystem, path, cwd, filePath } = input;
    if (!cwd?.trim()) return undefined;
    // Looking up a network path can authenticate to its host before realpath returns.
    const resolveMetadataPath = (base: string, target: string, knownPath: string) => {
      const resolved = path.resolve(base, target);
      return isNetworkPath(resolved) && !isInsideRoot(path, resolved, knownPath)
        ? Effect.undefined
        : realPath(fileSystem, resolved);
    };
    // Walk the canonical parents, so a workspace symlinked into a worktree still finds its `.git`.
    let dir = yield* realPath(fileSystem, path.resolve(cwd));
    while (true) {
      const dotGit = path.join(dir, ".git");
      const info = yield* fileSystem.lstat(dotGit).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.undefined,
        ),
      );
      if (info === undefined) {
        const parent = path.dirname(dir);
        if (parent === dir) return undefined;
        dir = parent;
        continue;
      }
      const pointer = yield* readGitPointer(fileSystem, dotGit, info);
      const gitdir = lineValue(parseGitfileTarget(pointer?.contents ?? ""));
      if (pointer === undefined || gitdir === undefined) return undefined;

      const gitDirectory = yield* resolveMetadataPath(dir, gitdir, filePath);
      if (gitDirectory === undefined || !isInsideRoot(path, gitDirectory, filePath)) {
        return undefined;
      }
      const gitDirIdentity = yield* statIdentity(fileSystem, gitDirectory, "Directory");
      if (gitDirIdentity === undefined) return undefined;

      const commonDir = yield* readMetadataLine(fileSystem, path.join(gitDirectory, "commondir"));
      if (!commonDir) return undefined;
      const realCommonDir = yield* resolveMetadataPath(gitDirectory, commonDir, gitDirectory);
      if (
        realCommonDir === undefined ||
        path.dirname(gitDirectory) !== path.join(realCommonDir, "worktrees")
      ) {
        return undefined;
      }

      const backlink = yield* readMetadataLine(fileSystem, path.join(gitDirectory, "gitdir"));
      if (!backlink) return undefined;
      const realTarget = yield* resolveMetadataPath(gitDirectory, backlink, dotGit);
      if (realTarget !== dotGit) return undefined;
      const targetIdentity = yield* statIdentity(fileSystem, realTarget, "File");
      if (!sameFileIdentity(pointer.identity, targetIdentity)) return undefined;

      const root: VerifiedClientFileRoot = { path: gitDirectory, identity: gitDirIdentity };
      return (yield* isVerifiedRootIntact(fileSystem, root)) ? root : undefined;
    }
  },
  Effect.orElseSucceed(() => undefined),
);

function isInsideRoot(path: Path.Path, root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

const outsideWorkspace = (requestPath: string) =>
  EffectAcpErrors.AcpRequestError.invalidParams(
    `Path '${requestPath}' is outside the session workspace.`,
  );

/** Resolve all symlinks, including the final component, before checking workspace containment. */
const resolveClientFilePath = Effect.fn("AntigravityClientFiles.resolveClientFilePath")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly cwd?: string | null;
    readonly allowedRoots: ReadonlyArray<string>;
    readonly requestPath: string;
  }) {
    const { fileSystem, path } = input;
    let resolved: string;
    if (path.isAbsolute(input.requestPath)) {
      resolved = path.resolve(input.requestPath);
    } else if (input.cwd !== null && input.cwd !== undefined) {
      resolved = path.resolve(input.cwd, input.requestPath);
    } else {
      return yield* outsideWorkspace(input.requestPath);
    }
    // Canonicalize the deepest existing ancestor, so a link above missing directories cannot escape.
    let candidate = resolved;
    const missingSuffix: Array<string> = [];
    let real: string;
    while (true) {
      const canonical = yield* realPath(fileSystem, candidate).pipe(Effect.option);
      if (Option.isSome(canonical)) {
        real = path.join(canonical.value, ...missingSuffix);
        break;
      }
      // Walk up only past missing entries, never dangling or unreadable links.
      const entryExists = yield* fileSystem.readLink(candidate).pipe(
        Effect.as(true),
        Effect.catch(() => fileSystem.exists(candidate)),
        Effect.orElseSucceed(() => true),
      );
      const parent = path.dirname(candidate);
      if (entryExists || parent === candidate) return yield* outsideWorkspace(input.requestPath);
      missingSuffix.unshift(path.basename(candidate));
      candidate = parent;
    }
    for (const root of input.allowedRoots) {
      const realRoot = yield* realPath(fileSystem, root).pipe(Effect.orElseSucceed(() => root));
      if (isInsideRoot(path, realRoot, real)) return { filePath: real, verifiedRoot: undefined };
    }
    const verifiedRoot = yield* resolveGitWorktreeDirectory({ ...input, filePath: real });
    if (verifiedRoot === undefined) return yield* outsideWorkspace(input.requestPath);
    return { filePath: real, verifiedRoot };
  },
);

export const readAntigravityClientTextFile = Effect.fn("AntigravityClientFiles.readTextFile")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly cwd?: string | null;
    readonly allowedRoots: ReadonlyArray<string>;
    readonly request: EffectAcpSchema.ReadTextFileRequest;
  }): Effect.fn.Return<EffectAcpSchema.ReadTextFileResponse, EffectAcpErrors.AcpError> {
    const { fileSystem } = input;
    const { filePath, verifiedRoot } = yield* resolveClientFilePath({
      ...input,
      requestPath: input.request.path,
    });
    const notFound = () =>
      EffectAcpErrors.AcpRequestError.resourceNotFound(`File '${input.request.path}' not found.`);
    const notText = () =>
      EffectAcpErrors.AcpRequestError.invalidParams(
        `File '${input.request.path}' is not a readable text file under ${CLIENT_FILE_MAX_BYTES} bytes.`,
      );
    const unreadable = () =>
      EffectAcpErrors.AcpRequestError.internalError(`Could not read '${input.request.path}'.`);
    // Checked before opening so a FIFO is refused instead of blocking the open.
    const info = yield* fileSystem.stat(filePath).pipe(Effect.mapError(notFound));
    if (info.type !== "File" || Number(info.size) > CLIENT_FILE_MAX_BYTES) {
      return yield* notText();
    }
    const bytes = yield* Effect.scoped(
      Effect.gen(function* () {
        const file = yield* openNoFollow(fileSystem, filePath).pipe(
          Effect.catch((error) =>
            error.reason._tag === "NotFound"
              ? Effect.fail(notFound())
              : fileSystem.lstat(filePath).pipe(
                  Effect.option,
                  Effect.flatMap((entry) =>
                    Effect.fail(
                      Option.isSome(entry) && entry.value.type === "SymbolicLink"
                        ? outsideWorkspace(input.request.path)
                        : unreadable(),
                    ),
                  ),
                ),
          ),
        );
        const fdInfo = yield* file.stat.pipe(Effect.mapError(unreadable));
        if (fdInfo.type !== "File" || Number(fdInfo.size) > CLIENT_FILE_MAX_BYTES) {
          return yield* notText();
        }
        const read = yield* readBoundedBytes(file, CLIENT_FILE_MAX_BYTES, Number(fdInfo.size)).pipe(
          Effect.mapError(unreadable),
        );
        if (read === undefined) return yield* notText();
        if (verifiedRoot !== undefined) {
          const fdIdentity = extractFileIdentity(fdInfo);
          const stillInside = yield* Effect.gen(function* () {
            if (fdIdentity === undefined) return false;
            if (!(yield* isVerifiedRootIntact(fileSystem, verifiedRoot))) return false;
            if ((yield* realPath(fileSystem, filePath)) !== filePath) return false;
            return sameFileIdentity(fdIdentity, yield* statIdentity(fileSystem, filePath, "File"));
          }).pipe(Effect.orElseSucceed(() => false));
          if (!stillInside) return yield* outsideWorkspace(input.request.path);
        }
        return read;
      }),
    );
    const text = yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      catch: () =>
        EffectAcpErrors.AcpRequestError.invalidParams(
          `File '${input.request.path}' is not a UTF-8 text file.`,
        ),
    });
    if (text.includes("\0")) {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `File '${input.request.path}' contains binary data.`,
      );
    }
    const line = input.request.line ?? undefined;
    const limit = input.request.limit ?? undefined;
    if (line === undefined && limit === undefined) {
      return { content: text };
    }
    // ACP lines are 1-indexed. `limit` is a line count.
    const lines = text.split("\n");
    const start = Math.max(0, (line ?? 1) - 1);
    const end = limit === undefined ? lines.length : Math.min(lines.length, start + limit);
    return { content: lines.slice(start, end).join("\n") };
  },
);
