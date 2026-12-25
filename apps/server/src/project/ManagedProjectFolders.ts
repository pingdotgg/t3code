import { CommandId, ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { GitCommandError, type GitManagerServiceError } from "@t3tools/contracts/git";
import type { ProjectScript } from "@t3tools/contracts/project";
import { VcsProcessSpawnError } from "@t3tools/contracts/vcs";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  foldLatinDiacritics,
  isUncPath,
  isWslSharePath,
  newProjectFolderName,
  normalizeProjectPathForComparison,
} from "@t3tools/shared/path";
import { namedProjectId } from "@t3tools/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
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

/** Where No project threads keep their folders, whether or not this T3 home allows them. */
export const scratchFolderRoot = (baseDir: string, path: Path.Path) =>
  path.resolve(baseDir, "scratch");

// The receipt of this command is what identifies the No project after its folder moved.
const scratchProjectCommandId = (projectId: string) =>
  CommandId.make(`scratch-project:${projectId}`);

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
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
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

export class NamedProjectParentError extends Schema.TaggedError<NamedProjectParentError>()(
  "NamedProjectParentError",
  {
    parentDirectory: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Cannot create a project in ${this.parentDirectory}. Choose an existing folder on this environment.`;
  }
}

class FolderRealPathError extends Schema.TaggedError<FolderRealPathError>()("FolderRealPathError", {
  folder: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to find where ${this.folder} is on disk.`;
  }
}

class FolderReplacedError extends Schema.TaggedError<FolderReplacedError>()("FolderReplacedError", {
  folder: Schema.String,
}) {
  override get message(): string {
    return `${this.folder} was replaced by a link or another folder.`;
  }
}

export type NamedProjectError =
  | NamedProjectFolderError
  | NamedProjectCreateError
  | NamedProjectParentError;

export class ManagedProjectFolders extends Context.Service<
  ManagedProjectFolders,
  {
    readonly scratchRoot: Effect.Effect<Option.Option<string>>;
    /** Like scratchRoot, but waits out failed Git checks until Git answers. */
    readonly settledScratchRoot: Effect.Effect<Option.Option<string>>;
    /**
     * Points the No project and its threads at today's scratch folder when the data folder was
     * moved or renamed. Settles once per process; a failed move, or one waiting for Scratch to be
     * available, is tried again by the next caller.
     */
    readonly relocateScratchProject: Effect.Effect<void>;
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
      /** An existing folder; defaults to `namedProjectsRoot`. */
      readonly parentDirectory?: string;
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

/**
 * What T3 Code keeps in its data folder, some of it only once first used. A project there would be
 * taken for the No project folder, hold later projects, or let its files be run as T3 Code's own.
 */
const DATA_FOLDER_NAMES = [
  "bin",
  "caches",
  "dev",
  "projects",
  "runtime",
  "scratch",
  "source",
  "ssh-launch",
  "tools",
  "usage-host-id",
  "userdata",
  "workflows",
  "worktrees",
];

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

const settledProbeRetry = Schedule.exponential("1 second").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.minutes(1))),
  ),
);

const isVcsProcessSpawnError = Schema.is(VcsProcessSpawnError);

const isMissingFolder = (error: FolderRealPathError) => {
  const { code } = error.cause as NodeJS.ErrnoException;
  return code === "ENOENT" || code === "ENOTDIR";
};

const fileIdentity = (info: FileSystem.File.Info) => `${info.dev}:${Option.getOrNull(info.ino)}`;

const isSamePath = (left: string, right: string) =>
  normalizeProjectPathForComparison(left) === normalizeProjectPathForComparison(right);

interface ClaimedFolder {
  readonly workspaceRoot: string;
  /** Its real path when it was made. */
  readonly target: string;
  readonly identity: string;
}

const isGitMissing = (error: GitManagerServiceError) =>
  error._tag === "GitManagerError" &&
  isVcsProcessSpawnError(error.cause) &&
  PlatformError.isPlatformError(error.cause.cause) &&
  error.cause.cause.reason._tag === "NotFound";

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const gitWorkflow = yield* GitWorkflow.GitWorkflowService;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const projects = yield* ProjectService.ProjectService;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const random = yield* SecureRandom.SecureRandom;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const resolveRealPath = yield* WorkspaceFileSystem.Realpath;

  // Non-recursive mkdir atomically claims a name; racers move on after AlreadyExists.
  const claimFreeFolder = Effect.fnUntraced(function* <A, E>(
    folderFor: (attempt: number) => Effect.Effect<Option.Option<string>, E>,
    onError: (folder: string, cause: PlatformError.PlatformError) => E,
    /**
     * Runs right after the claim; None tries the next folder. Removing a folder it does not accept
     * is up to it, because something else can be at that path by then.
     */
    accept: (folder: string) => Effect.Effect<Option.Option<A>, E>,
  ) {
    for (let attempt = 1; ; attempt++) {
      const folder = yield* folderFor(attempt);
      if (Option.isNone(folder)) return Option.none<A>();
      const claimed = yield* fileSystem.makeDirectory(folder.value).pipe(
        Effect.as(true),
        Effect.catchIf(
          (error) => error.reason._tag === "AlreadyExists",
          () => Effect.succeed(false),
        ),
        Effect.mapError((cause) => onError(folder.value, cause)),
      );
      if (!claimed) continue;
      const accepted = yield* accept(folder.value);
      if (Option.isSome(accepted)) return accepted;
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
  const rootFromProbe = (probed: Result.Result<string, ScratchUnavailableError>) =>
    Result.isSuccess(probed)
      ? scratchProjectRoot(probed.success).pipe(Effect.asSome)
      : Effect.succeedNone;
  const scratchRoot = scratchProbe.pipe(Effect.flatMap(rootFromProbe));
  const settledScratchRoot = probe.pipe(
    // oxlint-disable-next-line t3code/no-unbounded-retry -- the scratch folder can appear at any time; backs off to a minute until the scope closes
    Effect.retry({ schedule: settledProbeRetry }),
    Effect.orElseSucceed(() =>
      Result.fail(new ScratchUnavailableError({ baseDir: config.baseDir })),
    ),
    Effect.onInterrupt(() => invalidate),
    Effect.flatMap(rootFromProbe),
  );

  const makeScratchFolder = (folder: string) =>
    fileSystem
      .makeDirectory(folder, { recursive: true })
      .pipe(Effect.mapError((cause) => new ScratchFolderError({ folder, cause })));

  const isMissing = (folder: string) =>
    fileSystem.stat(folder).pipe(
      Effect.as(false),
      Effect.catch((error) => Effect.succeed(error.reason._tag === "NotFound")),
    );

  /** False when a needed move did not happen and can be tried again. */
  const relocateIfMoved = Effect.fn("ManagedProjectFolders.relocateIfMoved")(
    function* (project: ProjectStore.ProjectRow, root: string) {
      const previousRoot = project.workspaceRoot;
      if (previousRoot === root || path.basename(previousRoot) !== path.basename(root)) return true;
      const receipt = yield* receipts.getProjectByCommandId(
        scratchProjectCommandId(project.projectId),
      );
      if (!Option.exists(receipt, ({ status }) => status === "accepted")) return true;
      if (!(yield* isMissing(previousRoot))) return true;
      if (Result.isFailure(yield* scratchProbe)) return false;
      yield* makeScratchFolder(root);
      yield* projects.update({
        commandId: CommandId.make(`scratch-project-relocate:${yield* random.uuidV4()}`),
        projectId: project.projectId,
        workspaceRoot: root,
        expectedMissingWorkspaceRoot: previousRoot,
        moveThreadFolders: true,
      });
      return true;
    },
    // Another project already owns the new folder, so trying again cannot help.
    Effect.catchTags({ ProjectConflictError: () => Effect.succeed(true) }),
    Effect.catchCause((cause) =>
      Effect.logWarning("Failed to move the No project to the current data folder.", cause).pipe(
        Effect.as(false),
      ),
    ),
  );

  const [relocateOnce] = yield* Effect.cachedInvalidateWithTTL(
    projectStore.list().pipe(
      Effect.flatMap(
        Effect.forEach((project) =>
          relocateIfMoved(project, scratchFolderRoot(config.baseDir, path)),
        ),
      ),
      Effect.map((settled) => settled.every(Boolean)),
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to look for a moved No project.", cause).pipe(Effect.as(false)),
      ),
      // An interrupted caller must not leave its interruption cached for the others.
      Effect.uninterruptible,
      Effect.withSpan("ManagedProjectFolders.relocateScratchProject"),
    ),
    // A move that did not happen, remembered as done, would let a second No project in.
    Exit.match({
      onSuccess: (settled) => (settled ? Duration.infinity : Duration.zero),
      onFailure: () => Duration.zero,
    }),
  );
  const relocateScratchProject = Effect.asVoid(relocateOnce);

  const ensureScratchProject: ManagedProjectFolders["Service"]["ensureScratchProject"] = Effect.gen(
    function* () {
      const probedRoot = yield* scratchProbe.pipe(Effect.flatMap(Effect.fromResult));
      yield* makeScratchFolder(probedRoot);
      if (!(yield* relocateOnce)) {
        return yield* new ScratchProjectError({
          workspaceRoot: probedRoot,
          cause: "The existing No project could not be moved to this folder.",
        });
      }
      const workspaceRoot = yield* scratchProjectRoot(probedRoot);
      const id = yield* random
        .uuidV4()
        .pipe(Effect.mapError((cause) => new ScratchProjectError({ workspaceRoot, cause })));
      const bootstrapped = yield* projects
        .bootstrap({
          commandId: scratchProjectCommandId(id),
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
      Effect.succeedSome,
    );
  });

  const namedProjectsRoot = path.resolve(config.baseDir, "projects");

  const realPath = (folder: string) =>
    Effect.tryPromise({
      try: () => resolveRealPath(folder),
      catch: (cause) => new FolderRealPathError({ folder, cause }),
    });

  // Windows keeps a mapped drive's letter, because command prompts cannot start in the network path
  // behind it.
  const withDriveLetter = (folder: string, target: string) =>
    isUncPath(target) && !isUncPath(folder) ? folder : target;

  const resolveNamedProjectParent = Effect.fn("ManagedProjectFolders.resolveNamedProjectParent")(
    function* (parentDirectory: string) {
      // A relative path would resolve against the server's working directory.
      if (!path.isAbsolute(expandHomePath(parentDirectory, yield* HostProcess.HomeDirectory))) {
        return yield* new NamedProjectParentError({ parentDirectory });
      }
      // Registering the project would refuse it, but only after its folder and repository exist.
      if (isWslSharePath(parentDirectory) && (yield* HostProcess.isWindows)) {
        return yield* new NamedProjectParentError({ parentDirectory });
      }
      const chosen = yield* workspacePaths
        .normalizeWorkspaceRoot(parentDirectory)
        .pipe(Effect.mapError((cause) => new NamedProjectParentError({ parentDirectory, cause })));
      const target = yield* realPath(chosen).pipe(
        Effect.mapError((cause) => new NamedProjectParentError({ parentDirectory, cause })),
      );
      return { root: withDriveLetter(chosen, target), target };
    },
  );

  /** Identifies the folder at this path, and fails once a link or another location is behind it. */
  const folderIdentity = Effect.fn("ManagedProjectFolders.folderIdentity")(function* (
    folder: string,
    target: string,
  ) {
    const info = yield* fileSystem.lstat(folder);
    if (info.type !== "Directory" || !isSamePath(yield* realPath(folder), target)) {
      return yield* new FolderReplacedError({ folder });
    }
    return fileIdentity(info);
  });

  // Projects keep the path they were added with, which can reach a folder through another link or,
  // on macOS, in other letter case. A missing one does not lead to an existing folder; `whenUnsure`
  // answers for one whose real path cannot be found.
  const isOwned = Effect.fn("ManagedProjectFolders.isOwned")(function* (
    folder: Pick<ClaimedFolder, "workspaceRoot" | "target">,
    whenUnsure: (projectRoot: string) => Effect.Effect<boolean>,
  ) {
    const roots = (yield* projects.listShells()).map((project) => project.workspaceRoot);
    if (
      roots.some(
        (root) => isSamePath(root, folder.workspaceRoot) || isSamePath(root, folder.target),
      )
    ) {
      return true;
    }
    const owners = yield* Effect.forEach(
      roots,
      (root) =>
        realPath(root).pipe(
          Effect.map((target) => isSamePath(target, folder.target)),
          // An offline network drive can take minutes to answer.
          Effect.timeout("2 seconds"),
          Effect.catch((error) =>
            error._tag === "FolderRealPathError" && isMissingFolder(error)
              ? Effect.succeed(false)
              : whenUnsure(root),
          ),
        ),
      { concurrency: 8 },
    );
    return owners.includes(true);
  });

  /** Removes a claimed folder, unless something else is at its path by now. */
  const removeClaimed = Effect.fn("ManagedProjectFolders.removeClaimed")(function* (
    { workspaceRoot, target, identity }: ClaimedFolder,
    options: { readonly recursive: boolean },
  ) {
    if ((yield* folderIdentity(workspaceRoot, target)) !== identity) return;
    yield* fileSystem.remove(workspaceRoot, options);
  });

  /** Whether a path's links end in the claimed folder's name, as far as they can be read in time. */
  const linksToName = Effect.fn("ManagedProjectFolders.linksToName")(function* (
    { workspaceRoot, target }: ClaimedFolder,
    projectRoot: string,
  ) {
    let folder = projectRoot;
    yield* Effect.gen(function* () {
      for (let links = 0; links < 40; links++) {
        folder = path.resolve(path.dirname(folder), yield* fileSystem.readLink(folder));
        if (isSamePath(folder, workspaceRoot) || isSamePath(folder, target)) return;
      }
    }).pipe(Effect.timeout("2 seconds"), Effect.ignore);
    return path.basename(folder).toLowerCase() === path.basename(workspaceRoot).toLowerCase();
  });

  // Asks the file system directly, then goes by name: a path only leads to the claimed folder if it
  // ends in that name once its links are followed. Treating every project that stays unreachable as
  // the owner would let one on an offline drive block all new projects.
  const mayLeadTo = (claimed: ClaimedFolder) => (projectRoot: string) =>
    fileSystem.stat(projectRoot).pipe(
      Effect.map((info) => fileIdentity(info) === claimed.identity),
      Effect.timeout("2 seconds"),
      Effect.catch(() => linksToName(claimed, projectRoot)),
    );

  const acceptNamedFolder = Effect.fn("ManagedProjectFolders.acceptNamedFolder")(function* (
    folder: ClaimedFolder,
  ) {
    const owned = yield* isOwned(folder, mayLeadTo(folder));
    // Looking up owners can take seconds. After a swap, the next name would be made elsewhere too.
    if ((yield* folderIdentity(folder.workspaceRoot, folder.target)) !== folder.identity) {
      return yield* new FolderReplacedError({ folder: folder.workspaceRoot });
    }
    return owned ? Option.none() : Option.some(folder);
  });

  const claimNamedFolder = Effect.fn("ManagedProjectFolders.claimNamedFolder")(function* (
    name: string,
    parentDirectory: string | undefined,
  ) {
    const { root, target: rootTarget } =
      parentDirectory === undefined
        ? yield* fileSystem.makeDirectory(namedProjectsRoot, { recursive: true }).pipe(
            Effect.andThen(realPath(namedProjectsRoot)),
            Effect.map((target) => ({ root: namedProjectsRoot, target })),
            Effect.mapError(
              (cause) => new NamedProjectFolderError({ folder: namedProjectsRoot, cause }),
            ),
          )
        : yield* resolveNamedProjectParent(parentDirectory);
    const folderName = newProjectFolderName(name);
    // Real paths count too, because two drive letters can lead to the same data folder.
    const isReserved =
      DATA_FOLDER_NAMES.includes(folderName) &&
      (yield* realPath(config.baseDir).pipe(
        Effect.map((baseDir) =>
          [root, rootTarget].some(
            (parent) => isSamePath(parent, baseDir) || isSamePath(parent, config.baseDir),
          ),
        ),
        Effect.orElseSucceed(() => true),
      ));
    const claimed = yield* claimFreeFolder(
      (attempt) => {
        const number = isReserved ? attempt + 1 : attempt;
        return Effect.succeed(
          number > MAX_NAMED_FOLDER_ATTEMPTS
            ? Option.none()
            : Option.some(path.join(root, number === 1 ? folderName : `${folderName}-${number}`)),
        );
      },
      (folder, cause) => new NamedProjectFolderError({ folder, cause }),
      // A project whose folder was removed from disk still owns its path. Checked after the claim
      // because only an existing folder can be compared.
      (workspaceRoot) =>
        Effect.gen(function* () {
          const target = path.join(rootTarget, path.basename(workspaceRoot));
          const identity = yield* folderIdentity(workspaceRoot, target);
          const folder: ClaimedFolder = { workspaceRoot, target, identity };
          return yield* acceptNamedFolder(folder).pipe(
            Effect.onExit((exit) =>
              Exit.isSuccess(exit) && Option.isSome(exit.value)
                ? Effect.void
                : removeClaimed(folder, { recursive: false }).pipe(Effect.ignoreCause),
            ),
          );
        }).pipe(
          Effect.mapError((cause) => new NamedProjectFolderError({ folder: workspaceRoot, cause })),
        ),
    );
    if (Option.isSome(claimed)) return claimed.value;
    return yield* new NamedProjectFolderError({
      folder: path.join(root, folderName),
      cause: `Every folder name for "${folderName}" is taken.`,
    });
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

  const createNamedProject: ManagedProjectFolders["Service"]["createNamedProject"] = Effect.fn(
    "ManagedProjectFolders.createNamedProject",
  )(function* (input) {
    const claimed = yield* claimNamedFolder(input.name, input.parentDirectory);
    const { workspaceRoot } = claimed;
    // By now a project can own the folder. Keep it when that cannot be ruled out.
    const removeFolder = isOwned(claimed, () => Effect.succeed(true)).pipe(
      Effect.flatMap((owned) =>
        owned ? Effect.void : removeClaimed(claimed, { recursive: true }),
      ),
      Effect.ignoreCause,
    );
    const prepared = yield* Effect.all([
      scaffoldRepository(workspaceRoot, input.name).pipe(
        Effect.mapError((cause) => new NamedProjectFolderError({ folder: workspaceRoot, cause })),
      ),
      random
        .uuidV4()
        .pipe(Effect.mapError((cause) => new NamedProjectCreateError({ workspaceRoot, cause }))),
    ]).pipe(Effect.onError(() => removeFolder));
    const [commitError, id] = prepared;
    const projectId = namedProjectId(id);
    const project = yield* projects
      .create({
        commandId: CommandId.make(`named-project:${id}`),
        projectId,
        title: input.name,
        workspaceRoot,
        ...(input.scripts === undefined ? {} : { scripts: input.scripts }),
      })
      .pipe(
        // Interruption after commit can leave this project, deleted or not, owning the folder.
        Effect.onExit((exit) =>
          Exit.isSuccess(exit) ||
          Option.exists(
            Cause.findErrorOption(exit.cause),
            (error) => error._tag === "ProjectConflictError",
          )
            ? Effect.void
            : projects.getById(projectId, { includeDeleted: true }).pipe(
                Effect.flatMap((created) => (Option.isNone(created) ? removeFolder : Effect.void)),
                Effect.ignoreCause,
              ),
        ),
        Effect.mapError((cause) => new NamedProjectCreateError({ workspaceRoot, cause })),
      );
    return {
      projectId: project.id,
      workspaceRoot,
      ...(commitError === undefined ? {} : { commitError }),
    };
  });

  return ManagedProjectFolders.of({
    scratchRoot,
    settledScratchRoot,
    relocateScratchProject,
    ensureScratchProject,
    isScratchProject,
    folderForThread,
    namedProjectsRoot,
    createNamedProject,
  });
});

export const layer = Layer.effect(ManagedProjectFolders, make).pipe(
  Layer.provide(Layer.merge(ProjectStore.layer, CommandReceiptStore.layer)),
);
