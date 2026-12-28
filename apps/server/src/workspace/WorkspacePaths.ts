import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as CliError from "effect/cli/CliError";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { routineSpan } from "@t3tools/shared/observability";

/**
 * A `stat` failure that leaves nothing to work in: the folder is gone, or its drive is. Windows
 * reports a disconnected mapped drive as UNKNOWN or a socket error, which Effect tags `Unknown`.
 */
export const isUnreachableFolder = (error: PlatformError.PlatformError) =>
  error.reason._tag === "NotFound" || error.reason._tag === "Unknown";

export class WorkspaceRootNotExistsError extends Schema.TaggedError<WorkspaceRootNotExistsError>()(
  "WorkspaceRootNotExistsError",
  {
    workspaceRoot: Schema.String,
    normalizedWorkspaceRoot: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace root does not exist: ${this.normalizedWorkspaceRoot}`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class WorkspaceRootCreateFailedError extends Schema.TaggedError<WorkspaceRootCreateFailedError>()(
  "WorkspaceRootCreateFailedError",
  {
    workspaceRoot: Schema.String,
    normalizedWorkspaceRoot: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to create workspace root: ${this.normalizedWorkspaceRoot}`;
  }
}

export class WorkspaceRootStatFailedError extends Schema.TaggedError<WorkspaceRootStatFailedError>()(
  "WorkspaceRootStatFailedError",
  {
    workspaceRoot: Schema.String,
    normalizedWorkspaceRoot: Schema.String,
    phase: Schema.Literals(["validate-existing", "verify-created"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to stat workspace root '${this.normalizedWorkspaceRoot}' during '${this.phase}'.`;
  }
}

export class WorkspaceRootNotDirectoryError extends Schema.TaggedError<WorkspaceRootNotDirectoryError>()(
  "WorkspaceRootNotDirectoryError",
  {
    workspaceRoot: Schema.String,
    normalizedWorkspaceRoot: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace root is not a directory: ${this.normalizedWorkspaceRoot}`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class WorkspacePathOutsideRootError extends Schema.TaggedError<WorkspacePathOutsideRootError>()(
  "WorkspacePathOutsideRootError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace file path must be relative to the project root: ${this.relativePath}`;
  }
}

export const WorkspacePathsError = Schema.Union([
  WorkspaceRootNotExistsError,
  WorkspaceRootCreateFailedError,
  WorkspaceRootStatFailedError,
  WorkspaceRootNotDirectoryError,
  WorkspacePathOutsideRootError,
]);
export type WorkspacePathsError = typeof WorkspacePathsError.Type;

export class WorkspacePaths extends Context.Service<
  WorkspacePaths,
  {
    readonly normalizeWorkspaceRoot: (
      workspaceRoot: string,
      options?: { readonly createIfMissing?: boolean },
    ) => Effect.Effect<
      string,
      | WorkspaceRootNotExistsError
      | WorkspaceRootCreateFailedError
      | WorkspaceRootStatFailedError
      | WorkspaceRootNotDirectoryError
    >;
    readonly resolveRelativePathWithinRoot: (input: {
      workspaceRoot: string;
      relativePath: string;
    }) => Effect.Effect<
      { absolutePath: string; relativePath: string },
      WorkspacePathOutsideRootError
    >;
  }
>()("t3/workspace/WorkspacePaths") {}

const PROJECT_FILE_TIMEOUT_MS = 10_000;
// A started file call can't be cancelled: in a folder macOS blocks it holds one of libuv's 4 threads.
// So one runs at a time and keeps the permit until it returns, also after its caller gave up. The
// limit counts from when a call gets the permit: slow calls queue, all fail while one is overdue.
// WorkspaceFolders limits its scans apart from this, because turns wait for those.
const projectFilePermit = Semaphore.makeUnsafe(1);
let projectFileCallStartedAt: number | undefined;
export const projectFileProbe = Effect.fnUntraced(function* <A, E, R>(
  call: Effect.Effect<A, E, R>,
) {
  const timedOut = PlatformError.systemError({
    _tag: "TimedOut",
    module: "FileSystem",
    method: "projectFileProbe",
  });
  const overdue = Effect.gen(function* () {
    while (true) {
      const now = yield* Clock.currentTimeMillis;
      const remaining = (projectFileCallStartedAt ?? now) + PROJECT_FILE_TIMEOUT_MS - now;
      if (remaining <= 0) return yield* timedOut;
      yield* Effect.sleep(remaining);
    }
  });
  const held = Effect.gen(function* () {
    projectFileCallStartedAt = yield* Clock.currentTimeMillis;
    return yield* call;
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        projectFileCallStartedAt = undefined;
      }),
    ),
    Effect.uninterruptible,
    projectFilePermit.withPermit,
  );
  return yield* Effect.acquireUseRelease(
    Effect.forkDetach(held),
    (fiber) => Effect.raceFirst(Fiber.join(fiber), overdue),
    (fiber) => Effect.sync(() => fiber.interruptUnsafe()),
  );
});

const FUSE_MOUNTS_TTL_MS = 10_000;
const fuseMountReads = new WeakMap<
  FileSystem.FileSystem,
  { readonly expiresAt: number; readonly mountPoints: Fiber.Fiber<ReadonlyArray<string>> }
>();

// A line is `<id> <parent> <dev> <root> <mount point> <options> - <type> <source> <options>`,
// with space, tab, newline and backslash in the mount point written as octal escapes.
const fuseMountPoints = (mountInfo: string) =>
  mountInfo.split("\n").flatMap((line) => {
    const [mount, fileSystemFields] = line.split(" - ");
    const mountPoint = mount?.split(" ")[4];
    const type = fileSystemFields?.split(" ")[0];
    if (mountPoint === undefined || (type !== "fuse" && !type?.startsWith("fuse."))) return [];
    return [
      mountPoint.replace(/\\([0-7]{3})/g, (_, octal: string) =>
        String.fromCharCode(Number.parseInt(octal, 8)),
      ),
    ];
  });

// A file call into a FUSE mount (rclone, sshfs) waits in the kernel for its daemon and can't be
// cancelled or frozen: a stalled one holds a libuv thread and fails every suspend. So optional work
// asks this first. It matches by name, and reads the mount table at most once per ten seconds; the
// kernel answers that itself. `fuseblk` (NTFS, exFAT) is a local disk. Untraced: a map read.
export const isOnFuseMount = Effect.fnUntraced(function* (target: string) {
  if ((yield* HostProcess.Platform) !== "linux") return false;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const now = yield* Clock.currentTimeMillis;
  let read = fuseMountReads.get(fileSystem);
  if (read === undefined || read.expiresAt <= now) {
    read = {
      expiresAt: now + FUSE_MOUNTS_TTL_MS,
      mountPoints: yield* Effect.forkDetach(
        fileSystem.readFileString("/proc/self/mountinfo").pipe(
          Effect.map(fuseMountPoints),
          Effect.orElseSucceed((): ReadonlyArray<string> => []),
        ),
      ),
    };
    fuseMountReads.set(fileSystem, read);
  }
  const mountPoints = yield* Fiber.join(read.mountPoints);
  const resolved = path.resolve(expandHomePath(target, yield* HostProcess.HomeDirectory));
  return mountPoints.some(
    (mountPoint) =>
      resolved === mountPoint ||
      resolved.startsWith(mountPoint.endsWith("/") ? mountPoint : `${mountPoint}/`),
  );
});

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const statWorkspaceRoot = Effect.fn("WorkspacePaths.statWorkspaceRoot")(function* (
    workspaceRoot: string,
    normalizedWorkspaceRoot: string,
    phase: WorkspaceRootStatFailedError["phase"],
  ) {
    return yield* fileSystem.stat(normalizedWorkspaceRoot).pipe(
      Effect.matchEffect({
        onFailure: (cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.succeed(null)
            : Effect.fail(
                new WorkspaceRootStatFailedError({
                  workspaceRoot,
                  normalizedWorkspaceRoot,
                  phase,
                  cause,
                }),
              ),
        onSuccess: Effect.succeed,
      }),
    );
  });

  const normalizeWorkspaceRoot: WorkspacePaths["Service"]["normalizeWorkspaceRoot"] = Effect.fn(
    "WorkspacePaths.normalizeWorkspaceRoot",
  )(function* (workspaceRoot, options) {
    const normalizedWorkspaceRoot = path.resolve(
      expandHomePath(workspaceRoot, yield* HostProcess.HomeDirectory),
    );
    let workspaceStat = yield* statWorkspaceRoot(
      workspaceRoot,
      normalizedWorkspaceRoot,
      "validate-existing",
    );
    if (!workspaceStat && options?.createIfMissing) {
      yield* fileSystem.makeDirectory(normalizedWorkspaceRoot, { recursive: true }).pipe(
        Effect.mapError(
          (cause) =>
            new WorkspaceRootCreateFailedError({
              workspaceRoot,
              normalizedWorkspaceRoot,
              cause,
            }),
        ),
      );
      workspaceStat = yield* statWorkspaceRoot(
        workspaceRoot,
        normalizedWorkspaceRoot,
        "verify-created",
      );
    }
    if (!workspaceStat) {
      return yield* new WorkspaceRootNotExistsError({
        workspaceRoot,
        normalizedWorkspaceRoot,
      });
    }
    if (workspaceStat.type !== "Directory") {
      return yield* new WorkspaceRootNotDirectoryError({
        workspaceRoot,
        normalizedWorkspaceRoot,
      });
    }
    return normalizedWorkspaceRoot;
  });

  const resolveRelativePathWithinRoot: WorkspacePaths["Service"]["resolveRelativePathWithinRoot"] =
    Effect.fn("WorkspacePaths.resolveRelativePathWithinRoot", { attributes: routineSpan })(
      function* (input) {
        if (path.isAbsolute(input.relativePath)) {
          return yield* new WorkspacePathOutsideRootError({
            workspaceRoot: input.workspaceRoot,
            relativePath: input.relativePath,
          });
        }

        const absolutePath = path.resolve(input.workspaceRoot, input.relativePath);
        // Only the host separator becomes `/`: on POSIX `\` is a file name character.
        const relativeToRoot = path
          .relative(input.workspaceRoot, absolutePath)
          .replaceAll(path.sep, "/");
        if (
          relativeToRoot.length === 0 ||
          relativeToRoot === "." ||
          relativeToRoot.startsWith("../") ||
          relativeToRoot === ".." ||
          path.isAbsolute(relativeToRoot)
        ) {
          return yield* new WorkspacePathOutsideRootError({
            workspaceRoot: input.workspaceRoot,
            relativePath: input.relativePath,
          });
        }

        return {
          absolutePath,
          relativePath: relativeToRoot,
        };
      },
    );

  return WorkspacePaths.of({ normalizeWorkspaceRoot, resolveRelativePathWithinRoot });
});

export const layer = Layer.effect(WorkspacePaths, make);
