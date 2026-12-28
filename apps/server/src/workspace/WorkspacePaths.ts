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
interface FileProbe {
  readonly permit: Semaphore.Semaphore;
  startedAt: number | undefined;
}
const makeFileProbe = (): FileProbe => ({ permit: Semaphore.makeUnsafe(1), startedAt: undefined });

const probeWith = Effect.fnUntraced(function* <A, E, R>(
  probe: FileProbe,
  call: Effect.Effect<A, E, R>,
  settled: Effect.Effect<void>,
) {
  const timedOut = PlatformError.systemError({
    _tag: "TimedOut",
    module: "FileSystem",
    method: "projectFileProbe",
  });
  const overdue = Effect.gen(function* () {
    while (true) {
      const now = yield* Clock.currentTimeMillis;
      const remaining = (probe.startedAt ?? now) + PROJECT_FILE_TIMEOUT_MS - now;
      if (remaining <= 0) return yield* timedOut;
      yield* Effect.sleep(remaining);
    }
  });
  const held = Effect.gen(function* () {
    probe.startedAt = yield* Clock.currentTimeMillis;
    return yield* call;
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        probe.startedAt = undefined;
      }),
    ),
    Effect.uninterruptible,
    probe.permit.withPermit,
    Effect.ensuring(settled),
  );
  return yield* Effect.acquireUseRelease(
    Effect.forkDetach(held),
    (fiber) => Effect.raceFirst(Fiber.join(fiber), overdue),
    (fiber) => Effect.sync(() => fiber.interruptUnsafe()),
  );
});

const projectFiles = makeFileProbe();
export const projectFileProbe = <A, E, R>(call: Effect.Effect<A, E, R>) =>
  probeWith(projectFiles, call, Effect.void);

// The same limit per project folder, for the `stat` calls of icon lookup: a stalled folder holds one
// thread, not all four, and other folders' lookups don't wait for it. An entry lives until its
// last call returned, so a folder whose call is stuck keeps failing fast instead of starting more.
const projectFolders = new Map<string, { readonly probe: FileProbe; calls: number }>();
export const projectFolderProbe = <A, E, R>(folder: string, call: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => {
    const entry = projectFolders.get(folder) ?? { probe: makeFileProbe(), calls: 0 };
    projectFolders.set(folder, entry);
    entry.calls++;
    return probeWith(
      entry.probe,
      call,
      Effect.sync(() => {
        if (--entry.calls === 0) projectFolders.delete(folder);
      }),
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
