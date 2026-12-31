import * as NodeOS from "node:os";
import {
  type SakubanCheckpointInput,
  type SakubanCheckpointResult,
  type SakubanCommit,
  type SakubanCompileContextInput,
  type SakubanCompileContextResult,
  type SakubanDeleteChapterInput,
  type SakubanDeleteChapterResult,
  type SakubanGetSectionHistoryInput,
  type SakubanGetThreadProposalsInput,
  type SakubanGetThreadSpecDiffInput,
  type SakubanGetThreadTelemetryInput,
  type SakubanGetWorkspaceInput,
  type SakubanGitState,
  SakubanOperationError,
  type SakubanPrepareLaunchInput,
  type SakubanPrepareLaunchResult,
  type SakubanProposalFile,
  type SakubanRenameChapterInput,
  type SakubanRenameChapterResult,
  type SakubanSectionHistoryResult,
  type SakubanSectionVersion,
  type SakubanSpecFile,
  type SakubanThreadProposalsResult,
  type SakubanThreadRunTelemetry,
  type SakubanThreadSpecDiffResult,
  type SakubanThreadTelemetryResult,
  type SakubanWorkspaceSnapshot,
  type SakubanWriteChapterInput,
  type SakubanWriteChapterResult,
} from "@t3tools/contracts/sakuban";
import {
  buildWorkspace,
  chapterKeyOf,
  comparePaths,
  compileContext as compileSakubanContext,
  diffCompiledContextBlocks,
  diffCompiledContexts,
  getSection,
  hashText,
  parseChapter,
  parseCompiledContextPrompt,
  renamedChapterName,
  resolveStoredRef,
  rewriteLinkChapters,
  sectionInChapter,
  sectionSource,
  splitRef,
} from "@t3tools/shared/sakuban";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";

const DEFAULT_SPEC_DIR = "spec";
const CONFIG_FILE_NAME = "sakuban.config.json";
const HISTORY_LIMIT = 40;
const GIT_TIMEOUT = "30 seconds";

const SakubanConfigSchema = Schema.Struct({
  specDir: Schema.optional(Schema.String),
});
const decodeSakubanConfig = Schema.decodeUnknownOption(Schema.fromJsonString(SakubanConfigSchema));

const SNAPSHOT_AUTHOR_ENV: NodeJS.ProcessEnv = {
  GIT_AUTHOR_NAME: "T3 Code",
  GIT_AUTHOR_EMAIL: "t3@local",
  GIT_COMMITTER_NAME: "T3 Code",
  GIT_COMMITTER_EMAIL: "t3@local",
};

export class SakubanService extends Context.Service<
  SakubanService,
  {
    readonly getWorkspace: (
      input: SakubanGetWorkspaceInput,
    ) => Effect.Effect<SakubanWorkspaceSnapshot, SakubanOperationError>;
    readonly writeChapter: (
      input: SakubanWriteChapterInput,
    ) => Effect.Effect<SakubanWriteChapterResult, SakubanOperationError>;
    readonly deleteChapter: (
      input: SakubanDeleteChapterInput,
    ) => Effect.Effect<SakubanDeleteChapterResult, SakubanOperationError>;
    readonly renameChapter: (
      input: SakubanRenameChapterInput,
    ) => Effect.Effect<SakubanRenameChapterResult, SakubanOperationError>;
    readonly compileContext: (
      input: SakubanCompileContextInput,
    ) => Effect.Effect<SakubanCompileContextResult, SakubanOperationError>;
    readonly prepareLaunch: (
      input: SakubanPrepareLaunchInput,
    ) => Effect.Effect<SakubanPrepareLaunchResult, SakubanOperationError>;
    readonly getThreadProposals: (
      input: SakubanGetThreadProposalsInput,
    ) => Effect.Effect<SakubanThreadProposalsResult, SakubanOperationError>;
    readonly getThreadSpecDiff: (
      input: SakubanGetThreadSpecDiffInput,
    ) => Effect.Effect<SakubanThreadSpecDiffResult, SakubanOperationError>;
    readonly getThreadTelemetry: (
      input: SakubanGetThreadTelemetryInput,
    ) => Effect.Effect<SakubanThreadTelemetryResult, SakubanOperationError>;
    readonly getSectionHistory: (
      input: SakubanGetSectionHistoryInput,
    ) => Effect.Effect<SakubanSectionHistoryResult, SakubanOperationError>;
    readonly checkpoint: (
      input: SakubanCheckpointInput,
    ) => Effect.Effect<SakubanCheckpointResult, SakubanOperationError>;
  }
>()("t3/sakuban/SakubanService") {}

function toPosixPath(value: string): string {
  return value.replaceAll("\\", "/");
}

function normalizeSpecDir(raw: string): string | null {
  const trimmed = toPosixPath(raw.trim()).replace(/^\/+|\/+$/g, "");
  if (!trimmed || trimmed.startsWith("/")) return null;
  const segments = trimmed.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === ".." || seg.startsWith("."))) {
    return null;
  }
  return segments.join("/");
}

function validateChapterRelPath(raw: string): string | null {
  const normalized = toPosixPath(raw.trim());
  if (!normalized || normalized.startsWith("/") || !normalized.endsWith(".md")) {
    return null;
  }
  const segments = normalized.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === ".." || seg.startsWith("."))) {
    return null;
  }
  return segments.join("/");
}

function isContainedIn(path: Path.Path, root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function parsePorcelainPath(line: string): string | null {
  if (line.length < 4) return null;
  let rest = line.slice(3).trim();
  const arrow = rest.lastIndexOf(" -> ");
  if (arrow !== -1) rest = rest.slice(arrow + 4).trim();
  if (rest.startsWith('"') && rest.endsWith('"')) {
    rest = rest.slice(1, -1);
  }
  return rest ? toPosixPath(rest) : null;
}

function toSpecRelPath(repoRelPath: string, specDir: string): string {
  const prefix = `${specDir}/`;
  return repoRelPath.startsWith(prefix) ? repoRelPath.slice(prefix.length) : repoRelPath;
}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const secureRandom = yield* SecureRandom.SecureRandom;
  const hostResources = yield* Effect.serviceOption(HostResources.HostResources);

  const runGit = Effect.fnUntraced(function* (
    cwd: string,
    args: ReadonlyArray<string>,
    env?: NodeJS.ProcessEnv,
  ) {
    return yield* processRunner
      .run({
        command: "git",
        args,
        cwd,
        timeout: GIT_TIMEOUT,
        ...(env === undefined ? {} : { env }),
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new SakubanOperationError({
              message: "Failed to execute git command.",
              code: "git_error",
              cause,
            }),
        ),
      );
  });

  const resolveProjectRoot = Effect.fnUntraced(function* (
    projectId: SakubanGetWorkspaceInput["projectId"],
  ) {
    const project = yield* projects.getById(projectId).pipe(
      Effect.mapError(
        (cause) =>
          new SakubanOperationError({
            message: "Failed to load project.",
            code: "project_lookup_failed",
            cause,
          }),
      ),
    );
    if (Option.isNone(project)) {
      return yield* new SakubanOperationError({
        message: `Project ${projectId} was not found.`,
        code: "project_not_found",
      });
    }
    return project.value.workspaceRoot;
  });

  const readSpecDir = Effect.fnUntraced(function* (workspaceRoot: string) {
    const configPath = path.join(workspaceRoot, CONFIG_FILE_NAME);
    const raw = yield* fileSystem.readFileString(configPath).pipe(Effect.orElseSucceed(() => null));
    if (raw === null) return DEFAULT_SPEC_DIR;
    const decoded = decodeSakubanConfig(raw);
    if (Option.isSome(decoded) && decoded.value.specDir !== undefined) {
      const normalized = normalizeSpecDir(decoded.value.specDir);
      if (normalized !== null) return normalized;
    }
    return DEFAULT_SPEC_DIR;
  });

  const realPathOrFallback = Effect.fnUntraced(function* (target: string) {
    return yield* fileSystem
      .realPath(target)
      .pipe(Effect.orElseSucceed(() => path.resolve(target)));
  });

  const nearestExistingRealPath = Effect.fnUntraced(function* (target: string) {
    let current = path.resolve(target);
    while (true) {
      const exists = yield* fileSystem.exists(current).pipe(Effect.orElseSucceed(() => false));
      if (exists) {
        return yield* realPathOrFallback(current);
      }
      const parent = path.dirname(current);
      if (parent === current) return current;
      current = parent;
    }
  });

  const resolveContainedSpecPath = Effect.fnUntraced(function* (
    workspaceRoot: string,
    specDir: string,
    rawRelPath: string,
  ) {
    const relPath = validateChapterRelPath(rawRelPath);
    if (relPath === null) {
      return yield* new SakubanOperationError({
        message: `Invalid chapter path '${rawRelPath}'.`,
        code: "invalid_path",
      });
    }
    const specRoot = path.resolve(workspaceRoot, specDir);
    const absPath = path.resolve(specRoot, relPath);
    if (!isContainedIn(path, specRoot, absPath)) {
      return yield* new SakubanOperationError({
        message: `Chapter path '${rawRelPath}' escapes the spec directory.`,
        code: "invalid_path",
      });
    }
    const realWorkspace = yield* realPathOrFallback(workspaceRoot);
    const specRootExists = yield* fileSystem
      .exists(specRoot)
      .pipe(Effect.orElseSucceed(() => false));
    const realSpecRoot = specRootExists
      ? yield* realPathOrFallback(specRoot)
      : path.resolve(realWorkspace, specDir);
    if (!isContainedIn(path, realWorkspace, realSpecRoot)) {
      return yield* new SakubanOperationError({
        message: "Spec directory escapes the workspace root.",
        code: "invalid_path",
      });
    }
    const targetExists = yield* fileSystem.exists(absPath).pipe(Effect.orElseSucceed(() => false));
    const checkedReal = targetExists
      ? yield* realPathOrFallback(absPath)
      : yield* nearestExistingRealPath(path.dirname(absPath));
    const containmentRoot = specRootExists ? realSpecRoot : realWorkspace;
    if (!isContainedIn(path, containmentRoot, checkedReal)) {
      return yield* new SakubanOperationError({
        message: `Chapter path '${rawRelPath}' escapes the spec directory via symlink.`,
        code: "invalid_path",
      });
    }
    return { relPath, specRoot, absPath };
  });

  const readSpecFile = Effect.fnUntraced(function* (
    absPath: string,
    relPath: string,
  ): Effect.fn.Return<SakubanSpecFile | null, SakubanOperationError> {
    const exists = yield* fileSystem.exists(absPath).pipe(Effect.orElseSucceed(() => false));
    if (!exists) return null;
    const [content, info] = yield* Effect.all([
      fileSystem.readFileString(absPath),
      fileSystem.stat(absPath),
    ]).pipe(
      Effect.mapError(
        (cause) =>
          new SakubanOperationError({
            message: `Failed to read chapter '${relPath}'.`,
            code: "io_error",
            cause,
          }),
      ),
    );
    const mtimeMs = Option.match(info.mtime, {
      onNone: () => 0,
      onSome: (date) => date.getTime(),
    });
    return {
      path: relPath,
      content,
      hash: hashText(content),
      mtimeMs,
    };
  });

  const writeFileAtomic = Effect.fnUntraced(function* (absPath: string, content: string) {
    const dir = path.dirname(absPath);
    yield* fileSystem.makeDirectory(dir, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new SakubanOperationError({
            message: "Failed to create chapter directory.",
            code: "io_error",
            cause,
          }),
      ),
    );
    const tmpPath = `${absPath}.tmp-${yield* secureRandom.uuidV4()}`;
    yield* fileSystem.writeFileString(tmpPath, content).pipe(
      Effect.andThen(fileSystem.rename(tmpPath, absPath)),
      Effect.onError(() => fileSystem.remove(tmpPath).pipe(Effect.ignore)),
      Effect.mapError(
        (cause) =>
          new SakubanOperationError({
            message: "Failed to write chapter file.",
            code: "io_error",
            cause,
          }),
      ),
    );
  });

  const collectSpecFiles = Effect.fnUntraced(function* (
    specRoot: string,
  ): Effect.fn.Return<Array<SakubanSpecFile>, SakubanOperationError> {
    const exists = yield* fileSystem.exists(specRoot).pipe(Effect.orElseSucceed(() => false));
    if (!exists) return [];
    const realSpecRoot = yield* realPathOrFallback(specRoot);
    const visitedDirs = new Set<string>([realSpecRoot]);
    const results: Array<SakubanSpecFile> = [];
    const walk = Effect.fnUntraced(function* (
      dir: string,
      relPrefix: string,
    ): Effect.fn.Return<void, SakubanOperationError> {
      const entries = yield* fileSystem.readDirectory(dir).pipe(
        Effect.mapError(
          (cause) =>
            new SakubanOperationError({
              message: "Failed to read spec directory.",
              code: "io_error",
              cause,
            }),
        ),
      );
      for (const entry of entries) {
        if (entry.startsWith(".")) continue;
        const absEntry = path.join(dir, entry);
        const relEntry = relPrefix ? `${relPrefix}/${entry}` : entry;
        const realEntry = yield* realPathOrFallback(absEntry);
        if (!isContainedIn(path, realSpecRoot, realEntry)) continue;
        const stat = yield* fileSystem.lstat(absEntry).pipe(Effect.orElseSucceed(() => null));
        if (stat === null || stat.type === "SymbolicLink") continue;
        if (stat.type === "Directory") {
          if (visitedDirs.has(realEntry)) continue;
          visitedDirs.add(realEntry);
          yield* walk(absEntry, relEntry);
        } else if (stat.type === "File" && entry.endsWith(".md")) {
          const file = yield* readSpecFile(absEntry, toPosixPath(relEntry));
          if (file !== null) results.push(file);
        }
      }
    });
    yield* walk(specRoot, "");
    results.sort((a, b) => comparePaths(a.path, b.path));
    return results;
  });

  const inspectGitState = Effect.fnUntraced(function* (
    workspaceRoot: string,
    specDir: string,
  ): Effect.fn.Return<{ readonly hasGit: boolean; readonly git: SakubanGitState | null }> {
    const inside = yield* runGit(workspaceRoot, ["rev-parse", "--is-inside-work-tree"]).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (inside === null || inside.code !== 0 || inside.stdout.trim() !== "true") {
      return { hasGit: false, git: null };
    }
    const [branchOut, headOut, statusOut] = yield* Effect.all([
      runGit(workspaceRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]).pipe(
        Effect.orElseSucceed(() => null),
      ),
      runGit(workspaceRoot, ["rev-parse", "--verify", "--quiet", "HEAD"]).pipe(
        Effect.orElseSucceed(() => null),
      ),
      runGit(workspaceRoot, ["status", "--porcelain", "-uall", "--", specDir]).pipe(
        Effect.orElseSucceed(() => null),
      ),
    ]);
    const branch =
      branchOut !== null && branchOut.code === 0 && branchOut.stdout.trim()
        ? branchOut.stdout.trim()
        : null;
    const head =
      headOut !== null && headOut.code === 0 && headOut.stdout.trim()
        ? headOut.stdout.trim()
        : null;
    const dirtySpecFiles: Array<string> = [];
    if (statusOut !== null && statusOut.code === 0) {
      for (const line of statusOut.stdout.split(/\r?\n/)) {
        const parsed = parsePorcelainPath(line);
        if (parsed !== null && parsed.endsWith(".md")) {
          dirtySpecFiles.push(toSpecRelPath(parsed, specDir));
        }
      }
    }
    dirtySpecFiles.sort(comparePaths);
    return {
      hasGit: true,
      git: {
        branch,
        head,
        dirtySpecFiles,
      },
    };
  });

  const readGitSpecMap = Effect.fnUntraced(function* (
    workspaceRoot: string,
    specDir: string,
    ref: string,
  ): Effect.fn.Return<Map<string, string>, SakubanOperationError> {
    const map = new Map<string, string>();
    const ls = yield* runGit(workspaceRoot, [
      "ls-tree",
      "-r",
      "-z",
      "--name-only",
      ref,
      "--",
      specDir,
    ]).pipe(Effect.orElseSucceed(() => null));
    if (ls === null || ls.code !== 0) return map;
    const repoPaths = ls.stdout.split("\0").filter((line) => line.endsWith(".md"));
    for (const repoPath of repoPaths) {
      const shown = yield* runGit(workspaceRoot, ["show", `${ref}:./${repoPath}`]).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (shown !== null && shown.code === 0) {
        map.set(toSpecRelPath(toPosixPath(repoPath), specDir), shown.stdout);
      }
    }
    return map;
  });

  const createSnapshotCommit = Effect.fn("SakubanService.createSnapshotCommit")(function* (
    workspaceRoot: string,
    specDir: string,
    headCommit: string,
    files: ReadonlyArray<SakubanSpecFile>,
  ) {
    const tmpIndex = path.join(NodeOS.tmpdir(), `t3-sakuban-index-${yield* secureRandom.uuidV4()}`);
    const indexEnv: NodeJS.ProcessEnv = {
      ...SNAPSHOT_AUTHOR_ENV,
      GIT_INDEX_FILE: tmpIndex,
    };
    return yield* Effect.gen(function* () {
      const readTree = yield* runGit(workspaceRoot, ["read-tree", headCommit], indexEnv);
      if (readTree.code !== 0) {
        return yield* new SakubanOperationError({
          message: "Failed to initialize temporary git index for spec snapshot.",
          code: "git_error",
        });
      }

      const trackedOut = yield* runGit(workspaceRoot, [
        "ls-tree",
        "-r",
        "-z",
        headCommit,
        "--",
        specDir,
      ]);
      const trackedRegularFiles = new Set<string>();
      if (trackedOut.code === 0) {
        for (const entry of trackedOut.stdout.split("\0")) {
          if (!entry) continue;
          const tabIndex = entry.indexOf("\t");
          if (tabIndex === -1) continue;
          const mode = entry.slice(0, entry.indexOf(" "));
          // Preserve symlinks (120000) and non-regular entries that chapter collection skips.
          if (mode !== "100644" && mode !== "100755") continue;
          const repoPath = toPosixPath(entry.slice(tabIndex + 1));
          if (repoPath) trackedRegularFiles.add(repoPath);
        }
      }

      const currentRepoPaths = new Set<string>();
      for (const file of files) {
        const repoRelPath = `${specDir}/${file.path}`;
        const absPath = path.resolve(workspaceRoot, specDir, file.path);
        currentRepoPaths.add(repoRelPath);
        const hashed = yield* runGit(workspaceRoot, ["hash-object", "-w", "--", absPath], indexEnv);
        const blobSha = hashed.stdout.trim();
        if (hashed.code !== 0 || !blobSha) {
          return yield* new SakubanOperationError({
            message: `Failed to hash spec file '${file.path}' for snapshot.`,
            code: "git_error",
          });
        }
        const updated = yield* runGit(
          workspaceRoot,
          ["update-index", "--add", "--cacheinfo", `100644,${blobSha},${repoRelPath}`],
          indexEnv,
        );
        if (updated.code !== 0) {
          return yield* new SakubanOperationError({
            message: `Failed to stage spec file '${file.path}' in snapshot index.`,
            code: "git_error",
          });
        }
      }

      for (const tracked of trackedRegularFiles) {
        if (currentRepoPaths.has(tracked)) continue;
        // Only remove tracked regular files eligible for chapter collection; leave assets, symlinks, dot-paths, and non-lowercase .md untouched.
        if (
          !tracked.startsWith(`${specDir}/`) ||
          validateChapterRelPath(tracked.slice(specDir.length + 1)) === null
        ) {
          continue;
        }
        const removed = yield* runGit(
          workspaceRoot,
          ["update-index", "--force-remove", "--", tracked],
          indexEnv,
        );
        if (removed.code !== 0) {
          return yield* new SakubanOperationError({
            message: `Failed to remove deleted spec file '${tracked}' from snapshot index.`,
            code: "git_error",
          });
        }
      }

      const treeOut = yield* runGit(workspaceRoot, ["write-tree"], indexEnv);
      const treeSha = treeOut.stdout.trim();
      if (treeOut.code !== 0 || !treeSha) {
        return yield* new SakubanOperationError({
          message: "Failed to write git tree for spec snapshot.",
          code: "git_error",
        });
      }

      const commitOut = yield* runGit(
        workspaceRoot,
        ["commit-tree", treeSha, "-p", headCommit, "-m", "t3: sakuban spec snapshot"],
        indexEnv,
      );
      const commitSha = commitOut.stdout.trim();
      if (commitOut.code !== 0 || !commitSha) {
        return yield* new SakubanOperationError({
          message: "Failed to create spec snapshot commit.",
          code: "git_error",
        });
      }

      const shortId = `${commitSha.slice(0, 8)}-${(yield* secureRandom.uuidV4()).slice(0, 8)}`;
      const snapshotRef = `refs/t3/sakuban-snapshots/${shortId}`;
      const updateRef = yield* runGit(workspaceRoot, ["update-ref", snapshotRef, commitSha]);
      if (updateRef.code !== 0) {
        return yield* new SakubanOperationError({
          message: "Failed to record spec snapshot ref.",
          code: "git_error",
        });
      }

      return { snapshotRef, commitSha };
    }).pipe(Effect.ensuring(fileSystem.remove(tmpIndex).pipe(Effect.ignore)));
  });

  const getWorkspace: SakubanService["Service"]["getWorkspace"] = Effect.fn(
    "SakubanService.getWorkspace",
  )(function* (input) {
    const workspaceRoot = yield* resolveProjectRoot(input.projectId);
    const specDir = yield* readSpecDir(workspaceRoot);
    const specRoot = path.resolve(workspaceRoot, specDir);
    const [files, gitInfo] = yield* Effect.all([
      collectSpecFiles(specRoot),
      inspectGitState(workspaceRoot, specDir),
    ]);
    return {
      projectId: input.projectId,
      specDir,
      hasGit: gitInfo.hasGit,
      git: gitInfo.git,
      files,
    };
  });

  const writeChapter: SakubanService["Service"]["writeChapter"] = Effect.fn(
    "SakubanService.writeChapter",
  )(function* (input) {
    const workspaceRoot = yield* resolveProjectRoot(input.projectId);
    const specDir = yield* readSpecDir(workspaceRoot);
    const { relPath, absPath } = yield* resolveContainedSpecPath(
      workspaceRoot,
      specDir,
      input.path,
    );
    const current = yield* readSpecFile(absPath, relPath);
    if (current === null) {
      if (input.baseHash !== null) {
        return { status: "conflict", current: null };
      }
    } else if (input.baseHash !== current.hash) {
      return { status: "conflict", current };
    }
    yield* writeFileAtomic(absPath, input.content);
    const written = yield* readSpecFile(absPath, relPath);
    if (written === null) {
      return yield* new SakubanOperationError({
        message: `Written chapter '${relPath}' could not be read back.`,
        code: "io_error",
      });
    }
    return { status: "ok", file: written };
  });

  const deleteChapter: SakubanService["Service"]["deleteChapter"] = Effect.fn(
    "SakubanService.deleteChapter",
  )(function* (input) {
    const workspaceRoot = yield* resolveProjectRoot(input.projectId);
    const specDir = yield* readSpecDir(workspaceRoot);
    const { relPath, absPath } = yield* resolveContainedSpecPath(
      workspaceRoot,
      specDir,
      input.path,
    );
    const current = yield* readSpecFile(absPath, relPath);
    if (current === null) {
      return { status: "conflict", current: null };
    }
    if (current.hash !== input.baseHash) {
      return { status: "conflict", current };
    }
    yield* fileSystem.remove(absPath).pipe(
      Effect.mapError(
        (cause) =>
          new SakubanOperationError({
            message: `Failed to delete chapter '${relPath}'.`,
            code: "io_error",
            cause,
          }),
      ),
    );
    return { status: "ok" };
  });

  const renameChapter: SakubanService["Service"]["renameChapter"] = Effect.fn(
    "SakubanService.renameChapter",
  )(function* (input) {
    const workspaceRoot = yield* resolveProjectRoot(input.projectId);
    const specDir = yield* readSpecDir(workspaceRoot);
    const from = yield* resolveContainedSpecPath(workspaceRoot, specDir, input.fromPath);
    const to = yield* resolveContainedSpecPath(workspaceRoot, specDir, input.toPath);
    if (from.relPath === to.relPath) {
      return yield* new SakubanOperationError({
        message: "Source and destination chapter paths are identical.",
        code: "invalid_path",
      });
    }
    const [fromExists, toExists] = yield* Effect.all([
      fileSystem.exists(from.absPath).pipe(Effect.orElseSucceed(() => false)),
      fileSystem.exists(to.absPath).pipe(Effect.orElseSucceed(() => false)),
    ]);
    if (!fromExists) {
      return yield* new SakubanOperationError({
        message: `Chapter '${from.relPath}' does not exist.`,
        code: "not_found",
      });
    }
    if (toExists) {
      return yield* new SakubanOperationError({
        message: `Chapter '${to.relPath}' already exists.`,
        code: "already_exists",
      });
    }
    yield* fileSystem.makeDirectory(path.dirname(to.absPath), { recursive: true }).pipe(
      Effect.andThen(fileSystem.rename(from.absPath, to.absPath)),
      Effect.mapError(
        (cause) =>
          new SakubanOperationError({
            message: `Failed to rename chapter '${from.relPath}' to '${to.relPath}'.`,
            code: "io_error",
            cause,
          }),
      ),
    );

    const files = yield* collectSpecFiles(from.specRoot);
    const fromKey = chapterKeyOf(from.relPath);
    const toKey = chapterKeyOf(to.relPath);
    const oldKeys = files.map((file) =>
      file.path === to.relPath ? fromKey : chapterKeyOf(file.path),
    );
    const rewrittenPaths: Array<string> = [];
    const updatedFiles: Array<SakubanSpecFile> = [];

    for (const file of files) {
      const rewritten = rewriteLinkChapters(file.content, (name) =>
        renamedChapterName(oldKeys, name, fromKey, toKey),
      );
      if (rewritten !== file.content) {
        const abs = path.resolve(from.specRoot, file.path);
        yield* writeFileAtomic(abs, rewritten);
        const refreshed = yield* readSpecFile(abs, file.path);
        updatedFiles.push(refreshed ?? { ...file, content: rewritten, hash: hashText(rewritten) });
        rewrittenPaths.push(file.path);
      } else {
        updatedFiles.push(file);
      }
    }

    return {
      files: updatedFiles,
      rewrittenPaths,
    };
  });

  const compileContext: SakubanService["Service"]["compileContext"] = Effect.fn(
    "SakubanService.compileContext",
  )(function* (input) {
    const snapshot = yield* getWorkspace({ projectId: input.projectId });
    const ws = buildWorkspace([...snapshot.files]);
    const compiled = compileSakubanContext(ws, input.sectionRef, input.scope, {
      specDir: snapshot.specDir,
    });
    if (compiled === null) {
      return yield* new SakubanOperationError({
        message: `Section '${input.sectionRef}' was not found.`,
        code: "section_not_found",
      });
    }
    const section = getSection(ws, input.sectionRef);
    return {
      targetRef: compiled.targetRef,
      sectionTitle: section?.title ?? compiled.targetRef,
      scope: compiled.scope,
      revision: compiled.revision,
      text: compiled.text,
      chars: compiled.chars,
      parts: compiled.parts,
      includedRefs: compiled.includedRefs,
      coveredRefs: compiled.coveredRefs,
    };
  });

  const prepareLaunch: SakubanService["Service"]["prepareLaunch"] = Effect.fn(
    "SakubanService.prepareLaunch",
  )(function* (input) {
    const workspaceRoot = yield* resolveProjectRoot(input.projectId);
    const snapshot = yield* getWorkspace({ projectId: input.projectId });
    const ws = buildWorkspace([...snapshot.files]);
    const compiled = compileSakubanContext(ws, input.sectionRef, input.scope, {
      specDir: snapshot.specDir,
    });
    if (compiled === null) {
      return yield* new SakubanOperationError({
        message: `Section '${input.sectionRef}' was not found.`,
        code: "section_not_found",
      });
    }
    if (input.expectedRevision !== undefined && compiled.revision !== input.expectedRevision) {
      return yield* new SakubanOperationError({
        message: "Specification revision changed since context was compiled.",
        code: "revision_mismatch",
      });
    }
    const sectionTitle = getSection(ws, input.sectionRef)?.title ?? compiled.targetRef;

    let baseRef: string | null = null;
    let baseCommit: string | null = null;
    let snapshotRef: string | null = null;

    if (snapshot.hasGit && snapshot.git?.head) {
      if (snapshot.git.dirtySpecFiles.length === 0) {
        baseRef = snapshot.git.branch ?? snapshot.git.head;
        baseCommit = snapshot.git.head;
      } else {
        const created = yield* createSnapshotCommit(
          workspaceRoot,
          snapshot.specDir,
          snapshot.git.head,
          snapshot.files,
        );
        baseRef = created.snapshotRef;
        baseCommit = created.commitSha;
        snapshotRef = created.snapshotRef;
      }
    }

    return {
      baseRef,
      baseCommit,
      snapshotRef,
      revision: compiled.revision,
      sectionRef: compiled.targetRef,
      sectionTitle,
      scope: compiled.scope,
      promptText: compiled.text,
      chars: compiled.chars,
      coveredRefs: compiled.coveredRefs,
    };
  });

  const getThreadProposals: SakubanService["Service"]["getThreadProposals"] = Effect.fn(
    "SakubanService.getThreadProposals",
  )(function* (input) {
    const workspaceRoot = yield* resolveProjectRoot(input.projectId);
    const specDir = yield* readSpecDir(workspaceRoot);
    const thread = yield* threads.getThreadShell(input.threadId).pipe(
      Effect.mapError(
        (cause) =>
          new SakubanOperationError({
            message: `Failed to load thread ${input.threadId}.`,
            code: "thread_lookup_failed",
            cause,
          }),
      ),
    );
    if (thread === null || thread.projectId !== input.projectId) {
      return yield* new SakubanOperationError({
        message: `Thread ${input.threadId} was not found in project ${input.projectId}.`,
        code: "thread_not_found",
      });
    }

    const worktreeExists =
      thread.worktreePath !== null &&
      (yield* fileSystem.exists(thread.worktreePath).pipe(Effect.orElseSucceed(() => false)));
    if (!worktreeExists) {
      const resolvedBranch =
        thread.branch === null
          ? null
          : yield* runGit(workspaceRoot, [
              "rev-parse",
              "--verify",
              "--quiet",
              `${thread.branch}^{commit}`,
            ]).pipe(Effect.orElseSucceed(() => null));
      // Without a checkout to read, every chapter would look deleted, and accepting that would
      // erase the spec.
      if (resolvedBranch?.code !== 0) return { threadId: input.threadId, specDir, files: [] };
    }

    const baseCommit = thread.specOrigin?.baseCommit ?? null;
    const baseMap =
      baseCommit !== null
        ? yield* readGitSpecMap(workspaceRoot, specDir, baseCommit)
        : new Map<string, string>();

    const proposedMap = new Map<string, string>();
    if (worktreeExists && thread.worktreePath !== null) {
      const worktreeFiles = yield* collectSpecFiles(path.resolve(thread.worktreePath, specDir));
      for (const file of worktreeFiles) proposedMap.set(file.path, file.content);
    } else if (thread.branch !== null) {
      const branchMap = yield* readGitSpecMap(workspaceRoot, specDir, thread.branch);
      for (const [filePath, content] of branchMap) proposedMap.set(filePath, content);
    }

    const currentFiles = yield* collectSpecFiles(path.resolve(workspaceRoot, specDir));
    const currentMap = new Map(currentFiles.map((file) => [file.path, file.content]));

    const allPaths = [...new Set([...baseMap.keys(), ...proposedMap.keys()])].sort(comparePaths);
    const files: Array<SakubanProposalFile> = [];
    for (const filePath of allPaths) {
      const baseContent = baseMap.get(filePath) ?? null;
      const proposedContent = proposedMap.get(filePath) ?? null;
      if (baseContent === proposedContent) continue;
      files.push({
        path: filePath,
        baseContent,
        proposedContent,
        currentContent: currentMap.get(filePath) ?? null,
      });
    }

    return {
      threadId: input.threadId,
      specDir,
      files,
    };
  });

  const getThreadSpecDiff: SakubanService["Service"]["getThreadSpecDiff"] = Effect.fn(
    "SakubanService.getThreadSpecDiff",
  )(function* (input) {
    const workspaceRoot = yield* resolveProjectRoot(input.projectId);
    const specDir = yield* readSpecDir(workspaceRoot);
    const thread = yield* threads.getThreadShell(input.threadId).pipe(
      Effect.mapError(
        (cause) =>
          new SakubanOperationError({
            message: `Failed to load thread ${input.threadId}.`,
            code: "thread_lookup_failed",
            cause,
          }),
      ),
    );
    if (thread === null || thread.projectId !== input.projectId) {
      return yield* new SakubanOperationError({
        message: `Thread ${input.threadId} was not found in project ${input.projectId}.`,
        code: "thread_not_found",
      });
    }

    const origin = thread.specOrigin;
    if (!origin) {
      return {
        threadId: input.threadId,
        sectionRef: "",
        scope: "slice",
        baselineAvailable: false,
        targetMissing: false,
        changes: [],
      };
    }

    const currentSnapshot = yield* getWorkspace({ projectId: input.projectId });
    const currentWs = buildWorkspace([...currentSnapshot.files]);

    const baseCommit = origin.baseCommit ?? null;
    if (baseCommit !== null) {
      const verified = yield* runGit(workspaceRoot, [
        "rev-parse",
        "--verify",
        "--quiet",
        `${baseCommit}^{commit}`,
      ]).pipe(Effect.orElseSucceed(() => null));
      if (verified !== null && verified.code === 0) {
        const baseMap = yield* readGitSpecMap(workspaceRoot, specDir, baseCommit);
        const baseFiles = [...baseMap.entries()].map(([filePath, content]) => ({
          path: filePath,
          content,
          hash: hashText(content),
          mtimeMs: 0,
        }));
        const baseWs = buildWorkspace(baseFiles);
        const baseCompiled = compileSakubanContext(baseWs, origin.sectionRef, origin.scope, {
          specDir,
        });
        if (baseCompiled !== null && baseCompiled.revision === origin.revision) {
          const diff = diffCompiledContexts(baseWs, currentWs, origin.sectionRef, origin.scope);
          return {
            threadId: input.threadId,
            sectionRef: diff.resolvedSectionRef ?? origin.sectionRef,
            scope: origin.scope,
            baselineAvailable: true,
            targetMissing: diff.targetMissing,
            changes: [...diff.changes],
          };
        }
      }
    }

    const records = yield* threads
      .getThreadRecords(input.threadId, ["messages"], { messageRoles: ["user"] })
      .pipe(Effect.orElseSucceed(() => null));
    const earliestUserMessage = records?.messages.reduce<(typeof records.messages)[number] | null>(
      (earliest, candidate) =>
        earliest === null || candidate.createdAt < earliest.createdAt ? candidate : earliest,
      null,
    );
    const firstUserText = earliestUserMessage?.text ?? null;
    const parsed = firstUserText ? parseCompiledContextPrompt(firstUserText) : null;
    if (parsed !== null && parsed.revision === origin.revision) {
      const diff = diffCompiledContextBlocks(
        parsed.blocks,
        currentWs,
        origin.sectionRef,
        origin.scope,
      );
      return {
        threadId: input.threadId,
        sectionRef: diff.resolvedSectionRef ?? origin.sectionRef,
        scope: origin.scope,
        baselineAvailable: true,
        targetMissing: diff.targetMissing,
        changes: [...diff.changes],
      };
    }

    return {
      threadId: input.threadId,
      sectionRef: origin.sectionRef,
      scope: origin.scope,
      baselineAvailable: false,
      targetMissing:
        (getSection(currentWs, origin.sectionRef) ??
          resolveStoredRef(currentWs, origin.sectionRef)) === null,
      changes: [],
    };
  });

  const getThreadTelemetry: SakubanService["Service"]["getThreadTelemetry"] = Effect.fn(
    "SakubanService.getThreadTelemetry",
  )(function* (input) {
    const uniqueThreadIds = [...new Set(input.threadIds)];
    if (uniqueThreadIds.length === 0) {
      return { entries: [] };
    }

    const agentUsage = Option.isSome(hostResources)
      ? yield* hostResources.value.readAgentUsage.pipe(Effect.orElseSucceed(() => []))
      : [];
    const usageByThreadId = new Map<string, { memoryBytes: number; cpuCores: number | null }>();
    for (const entry of agentUsage) {
      if (entry.threadId === null) continue;
      const prev = usageByThreadId.get(entry.threadId);
      if (prev === undefined) {
        usageByThreadId.set(entry.threadId, {
          memoryBytes: entry.memoryBytes,
          cpuCores: entry.cpuCores,
        });
      } else {
        prev.memoryBytes += entry.memoryBytes;
        if (entry.cpuCores !== null) {
          prev.cpuCores = (prev.cpuCores ?? 0) + entry.cpuCores;
        }
      }
    }

    const entries: Array<SakubanThreadRunTelemetry> = [];
    for (const threadId of uniqueThreadIds) {
      const shell = yield* threads.getThreadShell(threadId).pipe(
        Effect.mapError(
          (cause) =>
            new SakubanOperationError({
              message: `Failed to load thread ${threadId}.`,
              code: "thread_lookup_failed",
              cause,
            }),
        ),
      );
      if (shell === null || shell.projectId !== input.projectId) {
        continue;
      }

      const resource = usageByThreadId.get(threadId) ?? null;
      const latestRunId = shell.latestRunId;
      if (latestRunId === null) {
        entries.push({
          threadId,
          runId: null,
          startedAt: shell.latestRunStartedAt ? DateTime.formatIso(shell.latestRunStartedAt) : null,
          completedAt: shell.latestRunCompletedAt
            ? DateTime.formatIso(shell.latestRunCompletedAt)
            : null,
          usageStatus: null,
          inputTokens: null,
          outputTokens: null,
          cachedInputTokens: null,
          reasoningTokens: null,
          cpuCores: resource?.cpuCores ?? null,
          memoryBytes: resource === null ? null : Math.max(0, Math.round(resource.memoryBytes)),
          latestAssistantPreview: null,
        });
        continue;
      }

      const runRecords = yield* threads
        .getThreadRecords(threadId, ["runs", "attempts"], {
          runIds: [latestRunId],
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new SakubanOperationError({
                message: `Failed to load telemetry records for thread ${threadId}.`,
                code: "thread_lookup_failed",
                cause,
              }),
          ),
        );

      const latestRun =
        runRecords.runs.find((run) => run.id === latestRunId) ?? runRecords.runs.at(-1) ?? null;
      const attemptIds = runRecords.attempts
        .filter((attempt) => attempt.runId === latestRunId)
        .map((attempt) => attempt.id);
      const attemptIdSet = new Set(attemptIds);

      const { providerTurns, messages } =
        attemptIds.length > 0
          ? yield* threads
              .getThreadRecords(threadId, ["providerTurns", "messages"], {
                providerTurnAttemptIds: attemptIds,
                messageRoles: ["assistant"],
                messageRunIds: [latestRunId],
                recentMessageLimit: 5,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new SakubanOperationError({
                      message: `Failed to load telemetry records for thread ${threadId}.`,
                      code: "thread_lookup_failed",
                      cause,
                    }),
                ),
              )
          : {
              providerTurns: [],
              messages: (yield* threads
                .getThreadRecords(threadId, ["messages"], {
                  messageRoles: ["assistant"],
                  messageRunIds: [latestRunId],
                  recentMessageLimit: 5,
                })
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new SakubanOperationError({
                        message: `Failed to load telemetry records for thread ${threadId}.`,
                        code: "thread_lookup_failed",
                        cause,
                      }),
                  ),
                )).messages,
            };

      const runTurns = providerTurns.filter(
        (turn) => turn.runAttemptId !== null && attemptIdSet.has(turn.runAttemptId),
      );

      let sawUsable = false;
      let sawPartial = false;
      let sawUnavailable = false;
      let inputTokensSum = 0;
      let outputTokensSum = 0;
      let cachedInputTokensSum = 0;
      let sawCached = false;
      let reasoningTokensSum = 0;
      let sawReasoning = false;

      for (const turn of runTurns) {
        const usage = turn.turnTokenUsage;
        if (usage === undefined) continue;
        if (usage.usageStatus === "unavailable") {
          sawUnavailable = true;
          continue;
        }
        const hasCounts = usage.inputTokens !== undefined || usage.outputTokens !== undefined;
        if (!hasCounts) {
          sawUnavailable = true;
          continue;
        }
        sawUsable = true;
        if (usage.usageStatus === "partial") {
          sawPartial = true;
        }
        inputTokensSum += usage.inputTokens ?? 0;
        outputTokensSum += usage.outputTokens ?? 0;
        if (usage.cachedInputTokens !== undefined) {
          cachedInputTokensSum += usage.cachedInputTokens;
          sawCached = true;
        }
        if (usage.reasoningTokens !== undefined) {
          reasoningTokensSum += usage.reasoningTokens;
          sawReasoning = true;
        }
      }

      const usageStatus: SakubanThreadRunTelemetry["usageStatus"] = sawUsable
        ? sawPartial || sawUnavailable
          ? "partial"
          : "complete"
        : sawUnavailable
          ? "unavailable"
          : null;

      let latestAssistantPreview: string | null = null;
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const message = messages[i];
        if (message?.role !== "assistant" || message.runId !== latestRunId) continue;
        const normalized = message.text.replace(/\s+/g, " ").trim();
        if (!normalized) continue;
        latestAssistantPreview =
          normalized.length > 400 ? `${normalized.slice(0, 399)}…` : normalized;
        break;
      }

      const startedAtDate = latestRun?.startedAt ?? shell.latestRunStartedAt ?? null;
      const completedAtDate = latestRun?.completedAt ?? shell.latestRunCompletedAt ?? null;

      entries.push({
        threadId,
        runId: latestRun?.id ?? latestRunId,
        startedAt: startedAtDate === null ? null : DateTime.formatIso(startedAtDate),
        completedAt: completedAtDate === null ? null : DateTime.formatIso(completedAtDate),
        usageStatus,
        inputTokens: sawUsable ? inputTokensSum : null,
        outputTokens: sawUsable ? outputTokensSum : null,
        cachedInputTokens: sawUsable && sawCached ? cachedInputTokensSum : null,
        reasoningTokens: sawUsable && sawReasoning ? reasoningTokensSum : null,
        cpuCores: resource?.cpuCores ?? null,
        memoryBytes: resource === null ? null : Math.max(0, Math.round(resource.memoryBytes)),
        latestAssistantPreview,
      });
    }

    return { entries };
  });

  const getSectionHistory: SakubanService["Service"]["getSectionHistory"] = Effect.fn(
    "SakubanService.getSectionHistory",
  )(function* (input) {
    const workspaceRoot = yield* resolveProjectRoot(input.projectId);
    const specDir = yield* readSpecDir(workspaceRoot);
    const { chapterKey, sectionId } = splitRef(input.sectionRef);
    if (!sectionId) {
      return yield* new SakubanOperationError({
        message: `Invalid section ref '${input.sectionRef}'.`,
        code: "invalid_ref",
      });
    }
    const { relPath, absPath } = yield* resolveContainedSpecPath(
      workspaceRoot,
      specDir,
      `${chapterKey}.md`,
    );
    const repoRelPath = `${specDir}/${relPath}`;

    const versions: Array<SakubanSectionVersion> = [];
    const gitInfo = yield* inspectGitState(workspaceRoot, specDir);

    if (gitInfo.hasGit && gitInfo.git?.head) {
      const logOut = yield* runGit(workspaceRoot, [
        "log",
        `--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s`,
        "-n",
        String(HISTORY_LIMIT),
        "--",
        repoRelPath,
      ]).pipe(Effect.orElseSucceed(() => null));

      if (logOut !== null && logOut.code === 0) {
        let lastSource: string | null = null;
        for (const line of logOut.stdout.split(/\r?\n/)) {
          if (!line.trim()) continue;
          const [sha, shortSha, author, date, subject] = line.split("\x1f");
          if (!sha || !shortSha) continue;
          const shown = yield* runGit(workspaceRoot, ["show", `${sha}:${repoRelPath}`]).pipe(
            Effect.orElseSucceed(() => null),
          );
          if (shown === null || shown.code !== 0) continue;
          const chapter = parseChapter({ path: relPath, content: shown.stdout });
          const section = sectionInChapter(chapter, sectionId);
          if (section === null) continue;
          const source = sectionSource(chapter, section);
          if (source === lastSource) continue;
          lastSource = source;
          const commit: SakubanCommit = {
            sha,
            shortSha,
            author: author ?? "",
            date: date ?? "",
            subject: subject ?? "",
          };
          versions.push({ commit, title: section.title, source });
        }
      }
    }

    const workingFile = yield* readSpecFile(absPath, relPath);
    if (workingFile !== null) {
      const chapter = parseChapter(workingFile);
      const section = sectionInChapter(chapter, sectionId);
      if (section !== null) {
        const source = sectionSource(chapter, section);
        if (versions.length === 0 || versions[0]?.source !== source) {
          versions.unshift({ commit: null, title: section.title, source });
        }
      }
    }

    return { versions };
  });

  const checkpoint: SakubanService["Service"]["checkpoint"] = Effect.fn(
    "SakubanService.checkpoint",
  )(function* (input) {
    const workspaceRoot = yield* resolveProjectRoot(input.projectId);
    const specDir = yield* readSpecDir(workspaceRoot);
    const gitInfo = yield* inspectGitState(workspaceRoot, specDir);
    if (!gitInfo.hasGit) {
      return yield* new SakubanOperationError({
        message: "Cannot checkpoint spec: workspace is not a git repository.",
        code: "not_a_git_repo",
      });
    }
    const addOut = yield* runGit(workspaceRoot, ["add", "-A", "--", specDir]);
    if (addOut.code !== 0) {
      return yield* new SakubanOperationError({
        message: "Failed to stage spec directory.",
        code: "git_error",
      });
    }
    const commitOut = yield* runGit(workspaceRoot, ["commit", "-m", input.message, "--", specDir]);
    if (commitOut.code !== 0) {
      return yield* new SakubanOperationError({
        message: "Failed to commit spec checkpoint.",
        code: "git_error",
      });
    }
    const [shaOut, subjectOut] = yield* Effect.all([
      runGit(workspaceRoot, ["rev-parse", "HEAD"]),
      runGit(workspaceRoot, ["log", "-1", "--format=%s", "HEAD"]),
    ]);
    const sha = shaOut.stdout.trim();
    if (shaOut.code !== 0 || !sha) {
      return yield* new SakubanOperationError({
        message: "Failed to read checkpoint commit hash.",
        code: "git_error",
      });
    }
    return {
      sha,
      subject: subjectOut.code === 0 ? subjectOut.stdout.trim() : input.message,
    };
  });

  return SakubanService.of({
    getWorkspace,
    writeChapter,
    deleteChapter,
    renameChapter,
    compileContext,
    prepareLaunch,
    getThreadProposals,
    getThreadSpecDiff,
    getThreadTelemetry,
    getSectionHistory,
    checkpoint,
  });
});

export const layer = Layer.effect(SakubanService, make);
