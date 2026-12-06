import {
  CommandId,
  GitCommandError,
  ProjectId,
  type ProjectScript,
  type ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { foldLatinDiacritics, newProjectFolderName } from "@t3tools/shared/path";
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
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ProjectService from "./ProjectService.ts";

export class ScratchUnavailableError extends Schema.TaggedError<ScratchUnavailableError>()(
  "ScratchUnavailableError",
  {
    baseDir: Schema.String,
    tried: Schema.Array(Schema.Struct({ path: Schema.String, reason: Schema.String })),
    transientPath: Schema.optional(Schema.String),
    detail: Schema.optional(Schema.String),
    repositoryRoot: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    if (this.transientPath !== undefined) {
      return !this.detail
        ? `mTalk couldn't check whether ${this.transientPath} is inside a Git repository. Try again.`
        : `Git couldn't check whether ${this.transientPath} is inside a repository: ${this.detail}`;
    }
    const reasons = this.tried.map((candidate) => `• ${candidate.path}: ${candidate.reason}`);
    const advice =
      this.repositoryRoot !== undefined
        ? "Move that repository's .git out of the way, or point MTALK_HOME (on Linux, XDG_DATA_HOME) outside it and restart mTalk."
        : "Check that mTalk can create these folders.";
    return [
      "Threads without a project are off on this machine. mTalk tried:",
      ...reasons,
      advice,
    ].join("\n");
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

/** The default root, preserved for existing mTalk homes. */
export const scratchFolderRoot = (baseDir: string, path: Path.Path) =>
  path.resolve(baseDir, "scratch");

// Only tells mTalk homes apart; it is not a security boundary.
const fnv1a = (text: string) => {
  let hash = 0x811c9dc5;
  for (const char of text) hash = Math.imul(hash ^ (char.codePointAt(0) ?? 0), 0x01000193) >>> 0;
  return hash.toString(16).padStart(8, "0");
};

export const scratchRootName = (baseDir: string, path: Path.Path) =>
  `scratch-${fnv1a(path.resolve(baseDir))}`;

export const scratchRootCandidates = (
  input: {
    readonly baseDir: string;
    readonly home: string;
    readonly platform: NodeJS.Platform;
    readonly env: NodeJS.ProcessEnv;
    readonly darwinUserDir?: string;
  },
  path: Path.Path,
): ReadonlyArray<string> => {
  const roots = [scratchFolderRoot(input.baseDir, path)];
  const suffix = scratchRootName(input.baseDir, path);
  const xdg = input.env.XDG_DATA_HOME;
  const dataDir =
    input.platform === "linux" && xdg && path.isAbsolute(xdg)
      ? path.join(xdg, "mtalk")
      : input.platform === "darwin"
        ? path.join(input.home, "Library", "Application Support", "mTalk Scratch")
        : input.platform === "linux"
          ? path.join(input.home, ".local", "share", "mtalk")
          : input.platform === "win32" && input.env.LOCALAPPDATA
            ? path.join(input.env.LOCALAPPDATA, "mTalk")
            : undefined;
  if (dataDir !== undefined) roots.push(path.resolve(dataDir, suffix));
  if (input.platform === "darwin" && input.darwinUserDir) {
    roots.push(path.resolve(input.darwinUserDir, "mTalk", suffix));
  }
  return [...new Set(roots)];
};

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

export type NamedProjectError = NamedProjectFolderError | NamedProjectCreateError;

export class ManagedProjectFolders extends Context.Service<
  ManagedProjectFolders,
  {
    readonly scratchRoot: Effect.Effect<Option.Option<string>>;
    readonly subscribeScratchRootChanges: Effect.Effect<Stream.Stream<string>, never, Scope.Scope>;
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
    "Created in [mTalk](https://github.com/markwai/t3code).",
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

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const vcs = yield* GitVcsDriver.makeVcsDriver;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const processRunner = yield* ProcessRunner.ProcessRunner;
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

  const home = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;
  const uid = yield* HostProcess.UserId;
  // Only an answer is kept; a failed or timed-out lookup is asked again on the next probe.
  let knownDarwinUserDir: string | undefined;
  const candidatesWithSystemRoot = Effect.fn("ManagedProjectFolders.candidates")(function* (
    persistedRoots: ReadonlyArray<string>,
  ) {
    const lookedUp =
      platform === "darwin" && knownDarwinUserDir === undefined
        ? yield* processRunner
            .run({ command: "getconf", args: ["DARWIN_USER_DIR"], timeout: "2 seconds" })
            .pipe(
              Effect.map((result) =>
                result.code === 0 && !result.timedOut
                  ? result.stdout.trim() || undefined
                  : undefined,
              ),
              Effect.orElseSucceed(() => undefined),
            )
        : knownDarwinUserDir;
    knownDarwinUserDir = lookedUp;
    // Without an answer, a No project already in the system folder still counts, so it can't move.
    const name = scratchRootName(config.baseDir, path);
    const persisted = persistedRoots.find(
      (root) => path.basename(root) === name && path.basename(path.dirname(root)) === "mTalk",
    );
    const darwinUserDir =
      lookedUp ??
      (platform === "darwin" && persisted !== undefined
        ? path.dirname(path.dirname(persisted))
        : undefined);
    return {
      candidates: scratchRootCandidates(
        {
          baseDir: config.baseDir,
          home,
          platform,
          env,
          ...(darwinUserDir ? { darwinUserDir } : {}),
        },
        path,
      ),
      systemScratchRoot: darwinUserDir ? path.resolve(darwinUserDir, "mTalk", name) : undefined,
    };
  });
  const rootChanges = yield* PubSub.unbounded<string>();
  const subscribeScratchRootChanges = PubSub.subscribe(rootChanges).pipe(
    Effect.map((subscription) => Stream.fromSubscription(subscription)),
  );
  let lastWarning: string | undefined;
  let loggedRoot = false;
  let probeFailed = false;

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

  const prepareCandidate = Effect.fn("ManagedProjectFolders.prepareCandidate")(function* (
    candidate: string,
    systemScratchRoot: string | undefined,
  ) {
    if (candidate === systemScratchRoot) {
      const privateDir = path.dirname(candidate);
      const systemDir = path.dirname(privateDir);
      const systemInfo = yield* fileSystem.lstat(systemDir);
      if (
        uid === undefined ||
        systemInfo.type !== "Directory" ||
        Option.getOrUndefined(systemInfo.uid) !== uid ||
        (systemInfo.mode & 0o022) !== 0
      ) {
        return "not a private folder owned by you";
      }
      yield* fileSystem.makeDirectory(privateDir, { mode: 0o700 }).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "AlreadyExists",
          () => Effect.void,
        ),
      );
      const info = yield* fileSystem.lstat(privateDir);
      if (info.type !== "Directory" || Option.getOrUndefined(info.uid) !== uid) {
        return "not a private folder owned by you";
      }
      if ((info.mode & 0o7777) !== 0o700) yield* fileSystem.chmod(privateDir, 0o700);
    }
    yield* fileSystem.makeDirectory(candidate, { recursive: true, mode: 0o700 });
    return undefined;
  });

  // A timeout is not evidence about a location: stop rather than moving the root.
  const [probe, invalidate] = yield* Effect.cachedInvalidateWithTTL(
    Effect.gen(function* () {
      // An unreadable project list is not an empty one: fail so the next probe asks again.
      const activeProjects = (yield* projects.snapshot).projects.filter(
        (project) => project.deletedAt === null,
      );
      const { candidates, systemScratchRoot } = yield* candidatesWithSystemRoot(
        activeProjects.map((project) => path.resolve(project.workspaceRoot)),
      );
      const preferred: Array<{ candidate: string; createdAt: string }> = [];
      for (const candidate of candidates) {
        const realRoot = yield* fileSystem
          .realPath(candidate)
          .pipe(Effect.orElseSucceed(() => candidate));
        for (const project of activeProjects) {
          const root = path.resolve(project.workspaceRoot);
          if (root === candidate || root === realRoot)
            preferred.push({ candidate, createdAt: project.createdAt });
        }
      }
      preferred.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      let repositoryRoot: string | undefined;
      const tried: Array<{ path: string; reason: string }> = [];
      for (const candidate of new Set([
        ...preferred.map((entry) => entry.candidate),
        ...candidates,
      ])) {
        const preparation = yield* prepareCandidate(candidate, systemScratchRoot).pipe(
          Effect.catch((error) => Effect.succeed(`could not be created (${error.reason._tag})`)),
        );
        if (preparation !== undefined) {
          tried.push({ path: candidate, reason: preparation });
          continue;
        }
        const checked = yield* vcs.detectRepository(candidate).pipe(Effect.result);
        if (Result.isFailure(checked)) {
          return Result.fail(
            new ScratchUnavailableError({
              baseDir: config.baseDir,
              tried: [
                ...tried,
                { path: candidate, reason: "could not check for a Git repository" },
              ],
              transientPath: candidate,
              ...(checked.failure._tag === "VcsProcessTimeoutError"
                ? {}
                : {
                    detail: ("detail" in checked.failure
                      ? checked.failure.detail
                      : checked.failure.message
                    )
                      .trim()
                      .split("\n")[0],
                  }),
              ...(repositoryRoot === undefined ? {} : { repositoryRoot }),
            }),
          );
        }
        if (checked.success !== null) {
          repositoryRoot ??= checked.success.rootPath;
          tried.push({
            path: candidate,
            reason: `inside the Git repository ${checked.success.rootPath}`,
          });
          continue;
        }
        const root = yield* scratchProjectRoot(candidate);
        if (candidate !== candidates[0] && !loggedRoot) {
          yield* Effect.logInfo("Threads without a project use a folder outside the mTalk home", {
            scratchRoot: root,
          });
          loggedRoot = true;
        }
        yield* PubSub.publish(rootChanges, root);
        return Result.succeed(candidate);
      }
      const unavailable = new ScratchUnavailableError({
        baseDir: config.baseDir,
        tried,
        ...(repositoryRoot === undefined ? {} : { repositoryRoot }),
      });
      if (lastWarning !== unavailable.message) {
        yield* Effect.logWarning(unavailable.message);
        lastWarning = unavailable.message;
      }
      return Result.fail(unavailable);
    }).pipe(
      Effect.tap((result) =>
        Effect.sync(() => {
          probeFailed = Result.isFailure(result);
        }),
      ),
    ),
    Exit.match({
      onSuccess: (result) =>
        Result.isSuccess(result)
          ? Duration.infinity
          : result.failure.transientPath !== undefined
            ? Duration.zero
            : Duration.seconds(30),
      onFailure: () => Duration.zero,
    }),
  );
  const scratchProbe = probe.pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterrupts(cause)
        ? Effect.interrupt
        : Effect.succeed(
            Result.fail(
              new ScratchUnavailableError({
                baseDir: config.baseDir,
                tried: [],
                transientPath: scratchFolderRoot(config.baseDir, path),
              }),
            ),
          ),
    ),
    Effect.onInterrupt(() => invalidate),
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
      .makeDirectory(folder, { recursive: true, mode: 0o700 })
      .pipe(Effect.mapError((cause) => new ScratchFolderError({ folder, cause })));

  const ensureScratchProject: ManagedProjectFolders["Service"]["ensureScratchProject"] = Effect.gen(
    function* () {
      if (probeFailed) yield* invalidate;
      const probedRoot = yield* scratchProbe.pipe(Effect.flatMap(Effect.fromResult));
      yield* makeScratchFolder(probedRoot);
      const workspaceRoot = yield* scratchProjectRoot(probedRoot);
      yield* PubSub.publish(rootChanges, workspaceRoot);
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

  const claimNamedFolder = Effect.fn("ManagedProjectFolders.claimNamedFolder")(function* (
    name: string,
  ) {
    yield* fileSystem
      .makeDirectory(namedProjectsRoot, { recursive: true })
      .pipe(
        Effect.mapError(
          (cause) => new NamedProjectFolderError({ folder: namedProjectsRoot, cause }),
        ),
      );
    const folderName = newProjectFolderName(name);
    const claimed = yield* claimFreeFolder(
      (attempt) =>
        Effect.succeed(
          attempt > MAX_NAMED_FOLDER_ATTEMPTS
            ? Option.none()
            : Option.some(
                path.join(
                  namedProjectsRoot,
                  attempt === 1 ? folderName : `${folderName}-${attempt}`,
                ),
              ),
        ),
      (folder, cause) => new NamedProjectFolderError({ folder, cause }),
    );
    if (Option.isSome(claimed)) return claimed.value;
    return yield* new NamedProjectFolderError({
      folder: path.join(namedProjectsRoot, folderName),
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
    const workspaceRoot = yield* claimNamedFolder(input.name);
    const removeFolder = fileSystem.remove(workspaceRoot, { recursive: true }).pipe(Effect.ignore);
    const prepared = yield* Effect.all([
      scaffoldRepository(workspaceRoot, input.name).pipe(
        Effect.mapError((cause) => new NamedProjectFolderError({ folder: workspaceRoot, cause })),
      ),
      random
        .uuidV4()
        .pipe(Effect.mapError((cause) => new NamedProjectCreateError({ workspaceRoot, cause }))),
    ]).pipe(Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : removeFolder)));
    const [commitError, id] = prepared;
    const project = yield* projects
      .create({
        commandId: CommandId.make(`named-project:${id}`),
        projectId: ProjectId.make(id),
        title: input.name,
        workspaceRoot,
        ...(input.scripts === undefined ? {} : { scripts: input.scripts }),
      })
      .pipe(
        // Re-check ownership before deleting rejected creations; interruption after commit or conflicts can leave an owner.
        Effect.tapError((error) =>
          error._tag === "ProjectConflictError"
            ? Effect.void
            : projects.getByWorkspaceRoot(workspaceRoot).pipe(
                Effect.flatMap((owner) => (Option.isNone(owner) ? removeFolder : Effect.void)),
                Effect.ignore,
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
    subscribeScratchRootChanges,
    ensureScratchProject,
    isScratchProject,
    folderForThread,
    namedProjectsRoot,
    createNamedProject,
  });
});

export const layer = Layer.effect(ManagedProjectFolders, make);
