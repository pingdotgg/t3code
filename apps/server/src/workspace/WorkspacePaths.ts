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

// A started file call can't be cancelled: in a folder that stopped answering it holds one of libuv's
// 4 threads until the OS returns. Icon lookups and folder scans together leave one thread free.
const FOLDER_CALLS = 3;
const folderPermits = Semaphore.makeUnsafe(FOLDER_CALLS);
const folderCalls = new Set<{ readonly startedAt: number }>();
export const folderCall = Effect.fnUntraced(
  function* <A, E, R>(call: Effect.Effect<A, E, R>) {
    const entry = { startedAt: yield* Clock.currentTimeMillis };
    folderCalls.add(entry);
    return yield* call.pipe(Effect.ensuring(Effect.sync(() => folderCalls.delete(entry))));
  },
  Effect.uninterruptible,
  folderPermits.withPermit,
);

const PROJECT_FILE_TIMEOUT_MS = 10_000;
// A project runs one at a time, failing only its own calls while one is overdue. Two projects at once
// leave a thread for WorkspaceFolders, because turns wait for its scans. The limit counts from when a
// call starts.
const PROJECT_FILE_CALLS = 2;
const projectFilePermits = Semaphore.makeUnsafe(PROJECT_FILE_CALLS);
interface ProjectFileLane {
  readonly permit: Semaphore.Semaphore;
  users: number;
  startedAt: number | undefined;
}
const projectFileLanes = new Map<string, ProjectFileLane>();

/** `owner` is the project root, or the file itself when it lies outside the project. */
export const projectFileProbe = Effect.fnUntraced(function* <A, E, R>(
  owner: string,
  call: Effect.Effect<A, E, R>,
) {
  const timedOut = PlatformError.systemError({
    _tag: "TimedOut",
    module: "FileSystem",
    method: "projectFileProbe",
  });
  // A waiting call has no chance once every call ahead of it is overdue.
  const blockedSince = (lane: ProjectFileLane, now: number) => {
    if (lane.startedAt !== undefined) return lane.startedAt;
    const projects = Array.from(projectFileLanes.values()).flatMap(
      (other) => other.startedAt ?? [],
    );
    const all = Array.from(folderCalls, (other) => other.startedAt);
    return Math.min(
      projects.length < PROJECT_FILE_CALLS ? now : Math.max(...projects),
      all.length < FOLDER_CALLS ? now : Math.max(...all),
    );
  };
  const overdue = Effect.fnUntraced(function* (lane: ProjectFileLane) {
    while (true) {
      const now = yield* Clock.currentTimeMillis;
      const remaining = blockedSince(lane, now) + PROJECT_FILE_TIMEOUT_MS - now;
      if (remaining <= 0) return yield* timedOut;
      yield* Effect.sleep(remaining);
    }
  });
  const held = Effect.fnUntraced(
    function* (lane: ProjectFileLane) {
      lane.startedAt = yield* Clock.currentTimeMillis;
      return yield* call;
    },
    (effect, lane) =>
      effect.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            lane.startedAt = undefined;
          }),
        ),
        Effect.uninterruptible,
        folderCall,
        projectFilePermits.withPermit,
        lane.permit.withPermit,
      ),
  );
  const start = Effect.suspend(() => {
    const lane: ProjectFileLane = projectFileLanes.get(owner) ?? {
      permit: Semaphore.makeUnsafe(1),
      users: 0,
      startedAt: undefined,
    };
    lane.users += 1;
    projectFileLanes.set(owner, lane);
    return Effect.forkDetach(held(lane)).pipe(
      Effect.map((fiber) => {
        fiber.addObserver(() => {
          lane.users -= 1;
          if (lane.users === 0) projectFileLanes.delete(owner);
        });
        return { fiber, lane };
      }),
    );
  });
  return yield* Effect.acquireUseRelease(
    start,
    ({ fiber, lane }) => Effect.raceFirst(Fiber.join(fiber), overdue(lane)),
    ({ fiber }) => Effect.sync(() => fiber.interruptUnsafe()),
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
