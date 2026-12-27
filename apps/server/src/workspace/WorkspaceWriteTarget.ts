// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";

import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as WorkspacePaths from "./WorkspacePaths.ts";

// NTFS reaches .git through trailing dots/spaces, stream suffixes and GIT~1; compare uppercased names.
const isGitMetadataName = (segment: string) => {
  const name = (segment.split(":")[0] ?? "").replace(/[. ]+$/, "").toUpperCase();
  return name === ".GIT" || name === "GIT~1";
};

/** Both paths must already be real paths. */
export const isInsideRealRoot = (
  path: Path.Path,
  realWorkspaceRoot: string,
  realPath: string,
): boolean => {
  const relative = path.relative(realWorkspaceRoot, realPath);
  return !(relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative));
};

// Reject Git folders, including renamed bare repos whose config/hooks can execute; paths must be normalized.
// Stop at linked worktrees' .git files since worktrees can sit inside bare repos.
const isInGitFolder = async (path: Path.Path, absolutePath: string): Promise<boolean> => {
  if (absolutePath.split(path.sep).some(isGitMetadataName)) return true;
  let createdChild = path.basename(absolutePath);
  for (let folder = path.dirname(absolutePath); ; folder = path.dirname(folder)) {
    const [head, commondir, objects, refs, dotGit] = await Promise.all(
      ["HEAD", "commondir", "objects", "refs", ".git"].map((name) =>
        NodeFSP.lstat(path.join(folder, name)).catch((error: NodeJS.ErrnoException) => {
          // Any other failure leaves the folder unknown, so the write is refused.
          if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
          throw error;
        }),
      ),
    );
    const hasHead = head !== null || createdChild === "HEAD";
    const hasCommondir = commondir !== null || createdChild === "commondir";
    const hasObjects = objects !== null || createdChild === "objects";
    const hasRefs = refs !== null || createdChild === "refs";
    // Git recognizes HEAD with commondir or objects/refs as a repository.
    if (hasHead && (hasCommondir || (hasObjects && hasRefs))) return true;
    if (dotGit?.isFile() || path.dirname(folder) === folder) return false;
    createdChild = path.basename(folder);
  }
};

export class WorkspaceFileSystemOperationError extends Schema.TaggedError<WorkspaceFileSystemOperationError>()(
  "WorkspaceFileSystemOperationError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
    operationPath: Schema.String,
    operation: Schema.Literals([
      "realpath-workspace-root",
      "realpath-target",
      "open",
      "stat",
      "read",
      "close",
      "make-directory",
      "write-file",
    ]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Workspace file operation '${this.operation}' failed at '${this.operationPath}' for resolved path '${this.resolvedPath}' (requested as '${this.relativePath}' in '${this.workspaceRoot}').`;
  }
}

export class WorkspaceFilePathEscapeError extends Schema.TaggedError<WorkspaceFilePathEscapeError>()(
  "WorkspaceFilePathEscapeError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedWorkspaceRoot: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace file '${this.relativePath}' resolves outside workspace root '${this.workspaceRoot}': ${this.resolvedPath}`;
  }
}

export class WorkspacePathNotFileError extends Schema.TaggedError<WorkspacePathNotFileError>()(
  "WorkspacePathNotFileError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace path '${this.relativePath}' in '${this.workspaceRoot}' is not a file: ${this.resolvedPath}`;
  }
}

export class WorkspaceUploadDirectoryCollisionError extends Schema.TaggedError<WorkspaceUploadDirectoryCollisionError>()(
  "WorkspaceUploadDirectoryCollisionError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    collisionPath: Schema.String,
    collisionKind: Schema.Literals(["target-is-directory", "ancestor-not-directory"]),
  },
) {
  override get message(): string {
    return this.collisionKind === "target-is-directory"
      ? `Cannot upload file '${this.relativePath}' because a directory already exists at '${this.collisionPath}'.`
      : `Cannot upload file '${this.relativePath}' because '${this.collisionPath}' is an existing file, not a directory.`;
  }
}

export interface ResolvedWorkspaceWriteTarget {
  readonly relativePath: string;
  readonly realWorkspaceRoot: string;
  readonly realTargetPath: string;
  readonly namedTargetPath: string;
}

// Resolve existing ancestors and reject dangling links so creation cannot follow symlinks outside root.
export const makeResolveWriteTarget = (deps: {
  readonly path: Path.Path;
  readonly workspacePaths: WorkspacePaths.WorkspacePaths["Service"];
  readonly isServerInternalPath: (filePath: string) => Effect.Effect<boolean>;
}) => {
  const { path, workspacePaths, isServerInternalPath } = deps;

  const isDisallowedWritePath = Effect.fn("WorkspaceWriteTarget.isDisallowedWritePath")(function* (
    input: { readonly cwd: string; readonly relativePath: string; readonly realTargetPath: string },
    checkedPath: string,
  ) {
    if (yield* isServerInternalPath(checkedPath)) return true;
    return yield* Effect.tryPromise({
      try: () => isInGitFolder(path, checkedPath),
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: input.realTargetPath,
          operationPath: checkedPath,
          operation: "stat",
          cause,
        }),
    });
  });

  const resolveWriteTarget = Effect.fn("WorkspaceFileSystem.resolveWriteTarget")(function* (input: {
    readonly cwd: string;
    readonly relativePath: string;
  }) {
    const target = yield* workspacePaths.resolveRelativePathWithinRoot({
      workspaceRoot: input.cwd,
      relativePath: input.relativePath,
    });
    const realWorkspaceRoot = yield* Effect.tryPromise({
      // Resolve `..` in cwd the way the relative path was resolved, before following links.
      try: () => NodeFSP.realpath(path.resolve(input.cwd)),
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: target.absolutePath,
          operationPath: input.cwd,
          operation: "realpath-workspace-root",
          cause,
        }),
    });

    // Split the host path, not the display relativePath: on POSIX `\` is a file name character.
    const segments = path.relative(input.cwd, target.absolutePath).split(path.sep);
    const realTargetPath = yield* Effect.tryPromise({
      try: async () => {
        for (let depth = segments.length; depth > 0; depth--) {
          const candidate = path.join(realWorkspaceRoot, ...segments.slice(0, depth));
          try {
            return path.join(await NodeFSP.realpath(candidate), ...segments.slice(depth));
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === "ENOTDIR") continue;
            // Only a missing entry is skipped; one that exists but cannot resolve is a dangling link.
            const exists = await NodeFSP.lstat(candidate).then(
              () => true,
              () => false,
            );
            if (code !== "ENOENT" || exists) throw error;
          }
        }
        return path.join(realWorkspaceRoot, ...segments);
      },
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: target.absolutePath,
          operationPath: target.absolutePath,
          operation: "realpath-target",
          cause,
        }),
    });
    // The path as named is checked too: a `.git/config` symlink resolves away the `.git`.
    const namedTargetPath = path.join(realWorkspaceRoot, ...segments);
    const checkContext = {
      cwd: input.cwd,
      relativePath: input.relativePath,
      realTargetPath,
    };
    if (
      !isInsideRealRoot(path, realWorkspaceRoot, realTargetPath) ||
      (yield* isDisallowedWritePath(checkContext, realTargetPath)) ||
      (yield* isDisallowedWritePath(checkContext, namedTargetPath))
    ) {
      return yield* new WorkspaceFilePathEscapeError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
        resolvedWorkspaceRoot: realWorkspaceRoot,
        resolvedPath: realTargetPath,
      });
    }
    return {
      relativePath: target.relativePath,
      realWorkspaceRoot,
      realTargetPath,
      namedTargetPath,
    } satisfies ResolvedWorkspaceWriteTarget;
  });

  const inspectWriteTargetCollision = Effect.fn("WorkspaceWriteTarget.inspectCollision")(
    function* (input: { readonly cwd: string; readonly target: ResolvedWorkspaceWriteTarget }) {
      const { cwd, target } = input;
      const segments = path
        .relative(target.realWorkspaceRoot, target.realTargetPath)
        .split(path.sep)
        .filter(Boolean);

      const lstatOrNull = (checkedPath: string) =>
        Effect.tryPromise({
          try: () =>
            NodeFSP.lstat(checkedPath).catch((error: NodeJS.ErrnoException) => {
              if (error.code === "ENOENT") return null;
              throw error;
            }),
          catch: (cause) =>
            new WorkspaceFileSystemOperationError({
              workspaceRoot: cwd,
              relativePath: target.relativePath,
              resolvedPath: target.realTargetPath,
              operationPath: checkedPath,
              operation: "stat",
              cause,
            }),
        });

      for (let index = 0; index < segments.length - 1; index++) {
        const ancestorPath = path.join(target.realWorkspaceRoot, ...segments.slice(0, index + 1));
        const stat = yield* lstatOrNull(ancestorPath);
        if (stat === null) return { kind: "missing" as const };
        if (!stat.isDirectory()) {
          return yield* new WorkspaceUploadDirectoryCollisionError({
            workspaceRoot: cwd,
            relativePath: target.relativePath,
            collisionPath: segments.slice(0, index + 1).join("/"),
            collisionKind: "ancestor-not-directory",
          });
        }
      }

      const leafStat = yield* lstatOrNull(target.realTargetPath);
      if (leafStat === null) return { kind: "missing" as const };
      if (leafStat.isDirectory()) {
        return yield* new WorkspaceUploadDirectoryCollisionError({
          workspaceRoot: cwd,
          relativePath: target.relativePath,
          collisionPath: target.relativePath,
          collisionKind: "target-is-directory",
        });
      }
      if (!leafStat.isFile()) {
        return yield* new WorkspacePathNotFileError({
          workspaceRoot: cwd,
          relativePath: target.relativePath,
          resolvedPath: target.realTargetPath,
        });
      }
      return { kind: "existing-file" as const };
    },
  );

  return { resolveWriteTarget, inspectWriteTargetCollision, isDisallowedWritePath };
};
