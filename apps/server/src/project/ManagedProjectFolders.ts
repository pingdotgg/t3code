// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";

import {
  CommandId,
  GitCommandError,
  type GitManagerServiceError,
  ProjectId,
  type ProjectScript,
  type ThreadId,
  VcsProcessSpawnError,
} from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  foldLatinDiacritics,
  isNetworkPath,
  isWindowsAbsolutePath,
  newProjectFolderName,
} from "@t3tools/shared/path";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import { resolveLocalDirectory } from "../workspace/resolveLocalDirectory.ts";
import * as ProjectService from "./ProjectService.ts";

export class ScratchUnavailableError extends Schema.TaggedError<ScratchUnavailableError>()(
  "ScratchUnavailableError",
  {
    baseDir: Schema.String,
    repositoryRoot: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    if (this.repositoryRoot === undefined) {
      return "Threads without a project are not available on this environment.";
    }
    return `Threads without a project are off because the T3 home ${this.baseDir} is inside the Git repository ${this.repositoryRoot}. If that repository was created by mistake, move ${this.repositoryRoot}/.git out of the way; otherwise point T3CODE_HOME (or --base-dir) at a folder outside it. Then restart T3 Code.`;
  }
}

export class ScratchFolderError extends Schema.TaggedError<ScratchFolderError>()(
  "ScratchFolderError",
  {
    folder: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to create the folder for threads without a project.";
  }
}

export class ScratchProjectError extends Schema.TaggedError<ScratchProjectError>()(
  "ScratchProjectError",
  {
    workspaceRoot: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to create the project for threads without a project.";
  }
}

/** How long a failed create may spend proving its folder has no other owner. */
const ROLLBACK_OWNERSHIP_TIMEOUT = Duration.seconds(2);
/** How long a failed create waits for its rollback before returning. The rollback runs on. */
const ROLLBACK_WAIT_TIMEOUT = Duration.seconds(5);

/** Where No project threads keep their folders, whether or not this T3 home allows them. */
export const scratchFolderRoot = (baseDir: string, path: Path.Path) =>
  path.resolve(baseDir, "scratch");

export type ScratchError = ScratchUnavailableError | ScratchFolderError | ScratchProjectError;

// The spawner checks cwd before spawning, so NotFound from spawn itself means a missing executable.
const isMissingExecutable = (cause: unknown) =>
  PlatformError.isPlatformError(cause) &&
  cause.reason._tag === "NotFound" &&
  cause.reason.method === "spawn";

const isGitCommandError = Schema.is(GitCommandError);

export class NamedProjectFolderError extends Schema.TaggedError<NamedProjectFolderError>()(
  "NamedProjectFolderError",
  {
    folder: Schema.String,
    parentFailure: Schema.optional(
      Schema.Literals([
        "windows_path_unsupported",
        "network_path",
        "relative_path",
        "missing",
        "not_directory",
        "stat_failed",
      ]),
    ),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.parentFailure) {
      case "windows_path_unsupported":
        return "Windows-style paths are not supported on this host.";
      case "network_path":
        return "Network paths are not supported for new projects.";
      case "relative_path":
        return "Enter an absolute folder path.";
      case "missing":
        return "The selected parent folder does not exist.";
      case "not_directory":
        return "The selected project destination is not a directory.";
      case "stat_failed":
        return "Could not access the selected parent folder.";
    }
    return isGitCommandError(this.cause) && isMissingExecutable(this.cause.cause)
      ? "Git isn't installed on this machine. Install Git to create a project."
      : "Failed to create the project folder.";
  }
}

export class NamedProjectCreateError extends Schema.TaggedError<NamedProjectCreateError>()(
  "NamedProjectCreateError",
  {
    workspaceRoot: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to create the project.";
  }
}

export type NamedProjectError = NamedProjectFolderError | NamedProjectCreateError;

export class ManagedProjectFolders extends Context.Service<
  ManagedProjectFolders,
  {
    readonly scratchRoot: Effect.Effect<Option.Option<string>>;
    readonly ensureScratchProject: Effect.Effect<{ readonly projectId: ProjectId }, ScratchError>;
    readonly isScratchProject: (projectId: ProjectId) => Effect.Effect<boolean>;
    readonly folderForThread: (input: {
      readonly projectId: ProjectId;
      readonly threadId: ThreadId;
      readonly text: string;
    }) => Effect.Effect<Option.Option<string>, ScratchFolderError>;
    readonly namedProjectsRoot: string;
    /** Removes failed/cancelled creations' folders only while no project owns them. */
    readonly createNamedProject: (input: {
      readonly name: string;
      readonly parentPath?: string | undefined;
      readonly scripts?: readonly ProjectScript[];
    }) => Effect.Effect<
      {
        readonly projectId: ProjectId;
        readonly workspaceRoot: string;
        readonly commitError?: string;
      },
      NamedProjectError
    >;
  }
>()("t3/project/ManagedProjectFolders") {}

const folderWords = (text: string) =>
  foldLatinDiacritics(text)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .slice(0, 5)
    .join("-")
    .slice(0, 48)
    .replace(/-+$/, "");

const ICON_BACKGROUNDS = [
  "#dc2626",
  "#ea580c",
  "#d97706",
  "#16a34a",
  "#059669",
  "#0d9488",
  "#0891b2",
  "#0284c7",
  "#2563eb",
  "#4f46e5",
  "#7c3aed",
  "#9333ea",
  "#c026d3",
  "#db2777",
  "#e11d48",
] as const;

const MAX_NAMED_FOLDER_ATTEMPTS = 100;

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// ProjectFaviconResolver finds assets/icon.svg on every clone.
function namedProjectIconSvg(name: string): string {
  const words = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const initials =
    words
      .slice(0, 2)
      .map((word) => Array.from(word)[0] ?? "")
      .join("")
      .toUpperCase() ||
    Array.from(name.trim())[0] ||
    "?";
  let hash = 0;
  for (const char of name) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  const background = ICON_BACKGROUNDS[hash % ICON_BACKGROUNDS.length];
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">`,
    `  <rect width="64" height="64" rx="14" fill="${background}"/>`,
    `  <text x="32" y="32" dy="0.35em" text-anchor="middle" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif" font-size="${initials.length > 1 ? 26 : 32}" font-weight="600" fill="#ffffff">${escapeXml(initials)}</text>`,
    `</svg>`,
    "",
  ].join("\n");
}

function namedProjectReadme(name: string): string {
  return [
    `<img src="assets/icon.svg" width="64" height="64" alt="">`,
    "",
    `# ${name}`,
    "",
    "Created in [T3 Code](https://t3.codes).",
    "",
  ].join("\n");
}

function describeCommitFailure(stderr: string): string {
  if (/identity unknown|tell me who you are|no (name|email) was given/i.test(stderr)) {
    return "Git has no name or email on this machine. Set user.name and user.email, then commit.";
  }
  const lines = stderr
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.at(-1) ?? "Git could not make the first commit.";
}

const isVcsProcessSpawnError = Schema.is(VcsProcessSpawnError);

const isGitMissing = (error: GitManagerServiceError) =>
  error._tag === "GitManagerError" &&
  isVcsProcessSpawnError(error.cause) &&
  PlatformError.isPlatformError(error.cause.cause) &&
  error.cause.cause.reason._tag === "NotFound";

const make = Effect.gen(function* () {
  const scope = yield* Effect.scope;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const gitWorkflow = yield* GitWorkflow.GitWorkflowService;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const projects = yield* ProjectService.ProjectService;
  const random = yield* SecureRandom.SecureRandom;

  // Non-recursive mkdir atomically claims a name; racers move on after AlreadyExists.
  const claimFreeFolder = Effect.fnUntraced(function* <E>(
    folderFor: (attempt: number) => Effect.Effect<Option.Option<string>, E>,
    onError: (folder: string, cause: PlatformError.PlatformError) => E,
  ) {
    for (let attempt = 1; ; attempt++) {
      const folder = yield* folderFor(attempt);
      if (Option.isNone(folder)) return folder;
      const claimed = yield* fileSystem.makeDirectory(folder.value).pipe(
        Effect.as(true),
        Effect.catchIf(
          (error) => error.reason._tag === "AlreadyExists",
          () => Effect.succeed(false),
        ),
        Effect.mapError((cause) => onError(folder.value, cause)),
      );
      if (claimed) return folder;
    }
  });

  // Scratch inside a checkout would inherit its git status and checkpoints; require a data dir outside work trees.
  const [probe, invalidate] = yield* Effect.cachedInvalidateWithTTL(
    gitWorkflow.repositoryRoot(config.baseDir).pipe(
      Effect.catchIf(isGitMissing, () => Effect.succeed(null)),
      Effect.flatMap(
        (repositoryRoot): Effect.Effect<Result.Result<string, ScratchUnavailableError>> => {
          if (repositoryRoot === null) {
            return Effect.succeed(Result.succeed(scratchFolderRoot(config.baseDir, path)));
          }
          const unavailable = new ScratchUnavailableError({
            baseDir: config.baseDir,
            repositoryRoot,
          });
          return Effect.logWarning(unavailable.message).pipe(Effect.as(Result.fail(unavailable)));
        },
      ),
    ),
    // A failed git check (say, a timeout on a busy machine) is not an answer; ask again next time.
    Exit.match({ onSuccess: () => Duration.infinity, onFailure: () => Duration.zero }),
  );
  const scratchProbe = probe.pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterrupts(cause)
        ? Effect.interrupt
        : Effect.succeed(Result.fail(new ScratchUnavailableError({ baseDir: config.baseDir }))),
    ),
    Effect.onInterrupt(() => invalidate),
  );
  // A symlinked scratch folder lets the No project live at either the link or its target.
  const scratchProjectRoot = (root: string) =>
    fileSystem.realPath(root).pipe(
      Effect.flatMap((target) =>
        target === root
          ? Effect.succeed(root)
          : projects
              .getByWorkspaceRoot(target)
              .pipe(Effect.map((project) => (Option.isSome(project) ? target : root))),
      ),
      Effect.orElseSucceed(() => root),
    );
  const scratchRoot = scratchProbe.pipe(
    Effect.flatMap((probed) =>
      Result.isSuccess(probed)
        ? scratchProjectRoot(probed.success).pipe(Effect.asSome)
        : Effect.succeedNone,
    ),
  );

  const makeScratchFolder = (folder: string) =>
    fileSystem
      .makeDirectory(folder, { recursive: true })
      .pipe(Effect.mapError((cause) => new ScratchFolderError({ folder, cause })));

  const ensureScratchProject: ManagedProjectFolders["Service"]["ensureScratchProject"] = Effect.gen(
    function* () {
      const probedRoot = yield* scratchProbe.pipe(Effect.flatMap(Effect.fromResult));
      yield* makeScratchFolder(probedRoot);
      const workspaceRoot = yield* scratchProjectRoot(probedRoot);
      const id = yield* random
        .uuidV4()
        .pipe(Effect.mapError((cause) => new ScratchProjectError({ workspaceRoot, cause })));
      const bootstrapped = yield* projects
        .bootstrap({
          commandId: CommandId.make(`scratch-project:${id}`),
          projectId: ProjectId.make(id),
          title: "No project",
          workspaceRoot,
        })
        .pipe(
          // bootstrap reads before locking; racing creates return the winner in a conflict.
          Effect.catchTags({
            ProjectConflictError: (conflict) =>
              Effect.succeed({
                project: { id: conflict.conflictingProjectId },
                created: false,
              }),
          }),
          Effect.mapError((cause) => new ScratchProjectError({ workspaceRoot, cause })),
        );
      if (bootstrapped.created) {
        // Set once at create, so a user's own icon choice is never overwritten.
        yield* projects
          .update({
            commandId: CommandId.make(`scratch-project-icon:${id}`),
            projectId: bootstrapped.project.id,
            projectIcon: { kind: "lucide", name: "message-square-dashed", color: "gray" },
          })
          .pipe(Effect.mapError((cause) => new ScratchProjectError({ workspaceRoot, cause })));
      }
      return { projectId: bootstrapped.project.id };
    },
  );

  const isScratchRoot = (projectId: ProjectId, root: string) =>
    projects.getById(projectId).pipe(
      Effect.map(
        Option.exists((project) => path.resolve(project.workspaceRoot) === path.resolve(root)),
      ),
      Effect.orElseSucceed(() => false),
    );

  const isScratchProject: ManagedProjectFolders["Service"]["isScratchProject"] = (projectId) =>
    scratchRoot.pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeed(false),
          onSome: (root) => isScratchRoot(projectId, root),
        }),
      ),
    );

  const folderForThread: ManagedProjectFolders["Service"]["folderForThread"] = Effect.fn(
    "ManagedProjectFolders.folderForThread",
  )(function* (input) {
    const root = yield* scratchRoot;
    if (Option.isNone(root)) return Option.none();
    if (!(yield* isScratchRoot(input.projectId, root.value))) return Option.none();
    const date = DateTime.formatIso(yield* DateTime.now).slice(0, 10);
    const words = folderWords(input.text);
    const id = input.threadId.toLowerCase().replace(/[^a-z0-9]/g, "");
    const folderFor = (idPart: string) =>
      path.join(root.value, [date, words, idPart].filter(Boolean).join("-"));
    yield* makeScratchFolder(root.value);
    const fullFolder = folderFor(id);
    return yield* claimFreeFolder(
      (attempt) =>
        attempt === 1
          ? Effect.succeedSome(folderFor(id.slice(-8)))
          : attempt === 2
            ? Effect.succeedSome(fullFolder)
            : random.uuidV4().pipe(
                Effect.map((uuid) => Option.some(`${fullFolder}-${uuid.slice(0, 8)}`)),
                Effect.mapError((cause) => new ScratchFolderError({ folder: fullFolder, cause })),
              ),
      (folder, cause) => new ScratchFolderError({ folder, cause }),
    );
  });

  const namedProjectsRoot = path.resolve(config.baseDir, "projects");

  const namedFolderError = (folder: string, cause?: unknown) =>
    new NamedProjectFolderError({ folder, cause });
  const namedParentError = (
    folder: string,
    parentFailure: NonNullable<NamedProjectFolderError["parentFailure"]>,
    cause?: unknown,
  ) => new NamedProjectFolderError({ folder, parentFailure, cause });

  const resolveNamedProjectsParent = Effect.fn("ManagedProjectFolders.resolveNamedProjectsParent")(
    function* (parentPath: string) {
      const expanded = expandHomePath(parentPath, yield* HostProcess.HomeDirectory);
      if ((yield* HostProcess.Platform) !== "win32" && isWindowsAbsolutePath(expanded)) {
        return yield* namedParentError(parentPath, "windows_path_unsupported");
      }
      if (isNetworkPath(expanded)) {
        return yield* namedParentError(parentPath, "network_path");
      }
      if (!path.isAbsolute(expanded)) {
        return yield* namedParentError(parentPath, "relative_path");
      }
      const folder = path.resolve(expanded);
      const localParent = yield* resolveLocalDirectory(folder, path, fileSystem).pipe(
        Effect.mapError((cause) =>
          namedParentError(
            folder,
            cause.reason._tag === "NotFound" ? "missing" : "stat_failed",
            cause,
          ),
        ),
      );
      if (localParent.kind !== "local") {
        return yield* namedParentError(
          folder,
          localParent.kind === "network" ? "network_path" : "not_directory",
        );
      }
      const realParent = yield* fileSystem
        .realPath(localParent.path)
        .pipe(Effect.mapError((cause) => namedParentError(folder, "stat_failed", cause)));
      if (isNetworkPath(realParent)) {
        return yield* namedParentError(folder, "network_path");
      }
      return realParent;
    },
  );

  const claimNamedFolder = Effect.fn("ManagedProjectFolders.claimNamedFolder")(function* (
    name: string,
    parentPath: string | undefined,
  ) {
    const root =
      parentPath === undefined ? namedProjectsRoot : yield* resolveNamedProjectsParent(parentPath);
    if (parentPath === undefined) {
      yield* fileSystem
        .makeDirectory(root, { recursive: true })
        .pipe(Effect.mapError((cause) => namedFolderError(root, cause)));
    }
    const canonicalParent =
      parentPath !== undefined
        ? root
        : yield* fileSystem
            .realPath(root)
            .pipe(Effect.mapError((cause) => namedFolderError(root, cause)));
    const folderName = newProjectFolderName(name);
    const claimed = yield* claimFreeFolder(
      (attempt) =>
        Effect.succeed(
          attempt > MAX_NAMED_FOLDER_ATTEMPTS
            ? Option.none()
            : Option.some(path.join(root, attempt === 1 ? folderName : `${folderName}-${attempt}`)),
        ),
      namedFolderError,
    );
    if (Option.isNone(claimed)) {
      return yield* namedFolderError(
        path.join(root, folderName),
        `Every folder name for "${folderName}" is taken.`,
      );
    }
    const workspaceRoot = claimed.value;
    const identity = yield* fileSystem
      .lstat(workspaceRoot)
      .pipe(Effect.mapError((cause) => namedFolderError(workspaceRoot, cause)));
    if (identity.type !== "Directory") {
      return yield* namedFolderError(workspaceRoot);
    }
    return { workspaceRoot, canonicalParent, identity };
  });

  const scaffoldRepository = Effect.fn("ManagedProjectFolders.scaffoldRepository")(function* (
    cwd: string,
    name: string,
  ) {
    const branch =
      (yield* git
        .readConfigValue(cwd, "init.defaultBranch")
        .pipe(Effect.orElseSucceed(() => null))) ?? "main";
    yield* git.execute({
      operation: "ManagedProjectFolders.init",
      cwd,
      args: ["init", `--initial-branch=${branch}`],
      timeoutMs: 10_000,
    });
    yield* fileSystem.writeFileString(path.join(cwd, "README.md"), namedProjectReadme(name));
    yield* fileSystem.makeDirectory(path.join(cwd, "assets"));
    yield* fileSystem.writeFileString(
      path.join(cwd, "assets", "icon.svg"),
      namedProjectIconSvg(name),
    );
    // Force explicit filenames so global ignore rules cannot drop them, and keep
    // core.safecrlf=true from refusing the LF files under CRLF conversion.
    yield* git.execute({
      operation: "ManagedProjectFolders.add",
      cwd,
      args: ["-c", "core.safecrlf=false", "add", "--force", "--", "README.md", "assets/icon.svg"],
      timeoutMs: 10_000,
    });
    return yield* git
      .execute({
        operation: "ManagedProjectFolders.commit",
        cwd,
        args: ["commit", "--message", "Initial commit"],
        allowNonZeroExit: true,
        timeoutMs: 30_000,
      })
      .pipe(
        Effect.map((result) =>
          result.exitCode === 0 ? undefined : describeCommitFailure(result.stderr),
        ),
        Effect.catch((error) => Effect.succeed(error.message)),
      );
  });

  const removeClaimedTree = Effect.fn("ManagedProjectFolders.removeClaimedTree")(function* (
    target: string,
    device: bigint,
    claimedInode?: bigint,
  ): Effect.fn.Return<void, PlatformError.PlatformError> {
    const entry = yield* fileSystem.lstat(target);
    if (
      entry.dev !== device ||
      (claimedInode !== undefined &&
        (entry.type !== "Directory" || !Option.contains(entry.ino, claimedInode)))
    ) {
      return yield* PlatformError.systemError({
        _tag: "BadResource",
        module: "FileSystem",
        method: "removeClaimedTree",
        pathOrDescriptor: target,
      });
    }
    if (entry.type !== "Directory") return yield* fileSystem.remove(target);
    // Recursive fs.rm can report a child error while other child deletes are still running.
    const children = yield* fileSystem.readDirectory(target);
    for (const child of children) {
      yield* removeClaimedTree(path.join(target, child), device);
    }
    // rmdir only removes an empty directory; fs.rm without recursion rejects directories.
    yield* Effect.tryPromise({
      try: () => NodeFSP.rmdir(target),
      catch: (cause) =>
        PlatformError.systemError({
          _tag: "Unknown",
          module: "FileSystem",
          method: "rmdir",
          pathOrDescriptor: target,
          cause,
        }),
    });
  });

  const rollbackNamedFolder = Effect.fn("ManagedProjectFolders.rollbackNamedFolder")(function* ({
    workspaceRoot,
    canonicalParent,
    identity,
  }: Effect.Success<ReturnType<typeof claimNamedFolder>>) {
    const canonicalRoot = path.join(canonicalParent, path.basename(workspaceRoot));
    const isUnowned = Effect.gen(function* () {
      const parent = yield* resolveLocalDirectory(path.dirname(workspaceRoot), path, fileSystem);
      if (parent.kind !== "local") return false;
      const realParent = yield* fileSystem.realPath(parent.path);
      if (path.relative(canonicalParent, realParent) !== "") return false;
      if (Option.isSome(yield* projects.getByWorkspaceRoot(canonicalRoot))) return false;
      if (
        workspaceRoot !== canonicalRoot &&
        Option.isSome(yield* projects.getByWorkspaceRoot(workspaceRoot))
      ) {
        return false;
      }
      const registeredFolders = (yield* projects.snapshot).projects.flatMap((project) => [
        project.workspaceRoot,
        ...(project.trackedFolders ?? [])
          .filter((folder) => folder.discovered !== true)
          .map((folder) => folder.path),
      ]);
      for (const folder of registeredFolders) {
        if (
          isWithinRoot(path, folder, canonicalRoot) ||
          isWithinRoot(path, folder, workspaceRoot)
        ) {
          return false;
        }
        const target = yield* resolveLocalDirectory(folder, path, fileSystem).pipe(
          Effect.catchIf(
            (error) => error.reason._tag === "NotFound",
            () => Effect.succeed({ kind: "not_directory" } as const),
          ),
        );
        if (target.kind !== "local") continue;
        const resolved = yield* fileSystem.realPath(target.path);
        if (isWithinRoot(path, resolved, canonicalRoot)) return false;
      }
      return true;
    });
    // Another project's root on a hung mount must not hold the lock (and the original error)
    // forever. Ownership that cannot be settled in time, or at all, keeps the folder.
    const removeUnownedFolder = isUnowned.pipe(
      Effect.timeoutOption(ROLLBACK_OWNERSHIP_TIMEOUT),
      Effect.flatMap((unowned) => {
        const inode = Option.getOrUndefined(identity.ino);
        return Option.contains(unowned, true) && inode !== undefined && inode !== 0n
          ? removeClaimedTree(canonicalRoot, identity.dev, inode)
          : Effect.void;
      }),
    );
    // Registrations in this tree wait until the deletes settle; the caller only stops waiting.
    const rollback = yield* projects
      .withWorkspaceRemoval({ canonicalRoot, workspaceRoot }, removeUnownedFolder)
      .pipe(Effect.ignore, Effect.forkIn(scope));
    yield* Fiber.await(rollback).pipe(Effect.timeoutOption(ROLLBACK_WAIT_TIMEOUT));
  });

  const createNamedProject: ManagedProjectFolders["Service"]["createNamedProject"] = Effect.fn(
    "ManagedProjectFolders.createNamedProject",
  )(function* (input) {
    return yield* Effect.acquireUseRelease(
      claimNamedFolder(input.name, input.parentPath),
      ({ workspaceRoot }) =>
        Effect.gen(function* () {
          const [commitError, id] = yield* Effect.all([
            scaffoldRepository(workspaceRoot, input.name).pipe(
              Effect.mapError((cause) => namedFolderError(workspaceRoot, cause)),
            ),
            random
              .uuidV4()
              .pipe(
                Effect.mapError((cause) => new NamedProjectCreateError({ workspaceRoot, cause })),
              ),
          ]);
          const project = yield* projects
            .create({
              commandId: CommandId.make(`named-project:${id}`),
              projectId: ProjectId.make(id),
              title: input.name,
              workspaceRoot,
              ...(input.scripts === undefined ? {} : { scripts: input.scripts }),
            })
            .pipe(
              Effect.mapError((cause) => new NamedProjectCreateError({ workspaceRoot, cause })),
            );
          return {
            projectId: project.id,
            workspaceRoot,
            ...(commitError === undefined ? {} : { commitError }),
          };
        }),
      (claim, exit) => (Exit.isSuccess(exit) ? Effect.void : rollbackNamedFolder(claim)),
    );
  });

  return ManagedProjectFolders.of({
    scratchRoot,
    ensureScratchProject,
    isScratchProject,
    folderForThread,
    namedProjectsRoot,
    createNamedProject,
  });
});

export const layer = Layer.effect(ManagedProjectFolders, make);
