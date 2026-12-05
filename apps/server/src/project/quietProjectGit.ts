import * as NodeOS from "node:os";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ProcessRunner from "../processRunner.ts";
import { unsetInheritedRepositoryEnv } from "../vcs/VcsProcess.ts";

export const DEFAULT_HEAVY_MEDIA_GITIGNORE = [
  "# Heavy media and render caches (ignored by default so undo snapshots and worktrees stay fast)",
  "",
  "# Video and cinema raw",
  "*.mp4",
  "*.mov",
  "*.mkv",
  "*.avi",
  "*.webm",
  "*.m4v",
  "*.wmv",
  "*.flv",
  "*.m2ts",
  "*.r3d",
  "*.braw",
  "*.mxf",
  "*.prores",
  "*.dv",
  "*.vob",
  "*.ogv",
  "*.3gp",
  "",
  "# Audio",
  "*.wav",
  "*.aiff",
  "*.aif",
  "*.flac",
  "*.mp3",
  "*.m4a",
  "*.ogg",
  "*.opus",
  "*.aac",
  "*.wma",
  "",
  "# Creative project files, render caches and large archives",
  "*.psd",
  "*.psb",
  "*.aep",
  "*.prproj",
  "*.drp",
  "*.fcpxml",
  "*.blend",
  "*.c4d",
  "*.dmg",
  "*.iso",
  "*.pkg",
  "*.zip",
  "*.tar.gz",
  "*.7z",
  "*.rar",
  "Adobe Premiere Pro Video Previews.prprev/",
  "Adobe Premiere Pro Auto-Save/",
  "CacheClip/",
  "Render Files/",
  "Transcoded Media/",
  "High Quality Media/",
  "Proxy Media/",
  "",
  "# Dependencies and build outputs",
  "node_modules/",
  ".venv/",
  "dist/",
  "build/",
  ".next/",
  ".turbo/",
  "",
  "# OS metadata",
  ".DS_Store",
  "Thumbs.db",
  "",
].join("\n");

export type QuietGitInitResult =
  | {
      readonly status: "initialized";
      readonly createdGitignore: boolean;
      readonly initialCommitCreated: boolean;
    }
  | { readonly status: "existing-repo" }
  | {
      readonly status: "skipped";
      readonly reason:
        | "missing-directory"
        | "unsafe-root"
        | "contains-nested-repo"
        | "probe-failed"
        | "git-unavailable"
        | "init-failed";
    };

const DEFAULT_GITIGNORE_MARKER =
  "# Heavy media and render caches (ignored by default so undo snapshots and worktrees stay fast)";

const isNotGitRepositoryError = (stderr: string) => /not a git repository/i.test(stderr);

const isMissingIdentityError = (stderr: string) =>
  /identity unknown|tell me who you are|no (name|email) was given/i.test(stderr);

/**
 * Quietly initializes a plain project folder as a Git repository with a default heavy-media
 * `.gitignore` and baseline commit so undo snapshots and parallel worktrees work out of the box.
 * Existing Git repositories (including folders nested inside an ancestor repo) are left untouched.
 */
export const makeEnsureQuietGitRepository = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const platform = yield* HostProcess.Platform;
  const env = {
    ...unsetInheritedRepositoryEnv(process.env, platform),
    LC_ALL: "C",
  };

  const realPath = (target: string) => fileSystem.realPath(target).pipe(Effect.option);

  const resolveUnsafeRoots = Effect.gen(function* () {
    const candidates = [NodeOS.homedir(), NodeOS.tmpdir()];
    const roots = new Set<string>();
    for (const candidate of candidates) {
      if (!candidate) continue;
      roots.add(path.resolve(candidate));
      const resolved = yield* realPath(candidate);
      if (resolved._tag === "Some") roots.add(resolved.value);
    }
    return roots;
  });

  const unsafeRoots = yield* resolveUnsafeRoots;

  const exists = (target: string) =>
    fileSystem.exists(target).pipe(Effect.orElseSucceed(() => false));

  const isBareRepoDir = Effect.fnUntraced(function* (dir: string) {
    const [hasHead, hasObjects, hasRefs] = yield* Effect.all([
      exists(path.join(dir, "HEAD")),
      exists(path.join(dir, "objects")),
      exists(path.join(dir, "refs")),
    ]);
    return hasHead && hasObjects && hasRefs;
  });

  const hasNestedGitRepo = Effect.fnUntraced(function* (rootDir: string, maxDepth: number) {
    const queue: Array<{ readonly dir: string; readonly depth: number }> = [
      { dir: rootDir, depth: 1 },
    ];
    while (queue.length > 0) {
      const current = queue.shift();
      if (current === undefined || current.depth > maxDepth) continue;
      const entries = yield* fileSystem
        .readDirectory(current.dir)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      for (const entry of entries) {
        if (entry === ".git" || entry === "node_modules") continue;
        const childPath = path.join(current.dir, entry);
        const childStat = yield* fileSystem
          .stat(childPath)
          .pipe(Effect.orElseSucceed(() => undefined));
        if (childStat === undefined || childStat.type !== "Directory") continue;
        if ((yield* exists(path.join(childPath, ".git"))) || (yield* isBareRepoDir(childPath))) {
          return true;
        }
        if (current.depth < maxDepth) {
          queue.push({ dir: childPath, depth: current.depth + 1 });
        }
      }
    }
    return false;
  });

  const runGit = (cwd: string, args: ReadonlyArray<string>, timeout = 15_000) =>
    processRunner.run({
      command: "git",
      args: ["-C", cwd, ...args],
      env,
      timeout,
      timeoutBehavior: "timedOutResult",
    });

  return Effect.fn("ProjectService.ensureQuietGitRepository")(function* (
    workspaceRoot: string,
  ): Effect.fn.Return<QuietGitInitResult> {
    const stat = yield* fileSystem.stat(workspaceRoot).pipe(Effect.orElseSucceed(() => undefined));
    if (stat === undefined || stat.type !== "Directory") {
      return { status: "skipped", reason: "missing-directory" };
    }

    const resolvedOption = yield* realPath(workspaceRoot);
    const resolvedRoot =
      resolvedOption._tag === "Some" ? resolvedOption.value : path.resolve(workspaceRoot);
    if (path.parse(resolvedRoot).root === resolvedRoot || unsafeRoots.has(resolvedRoot)) {
      return { status: "skipped", reason: "unsafe-root" };
    }

    const dotGitExists = yield* exists(path.join(resolvedRoot, ".git"));
    if (dotGitExists) {
      return { status: "existing-repo" };
    }

    const insideRepo = yield* runGit(resolvedRoot, ["rev-parse", "--git-dir"], 5_000).pipe(
      Effect.map((result) => {
        if (result.timedOut) return "probe-failed" as const;
        if (result.code === 0) return "existing" as const;
        if (result.code === 128 && isNotGitRepositoryError(result.stderr)) {
          return "plain" as const;
        }
        return "probe-failed" as const;
      }),
      Effect.orElseSucceed(() => "unavailable" as const),
    );
    if (insideRepo === "unavailable") {
      return { status: "skipped", reason: "git-unavailable" };
    }
    if (insideRepo === "probe-failed") {
      yield* Effect.logWarning("Quiet git probe failed for project folder", {
        workspaceRoot: resolvedRoot,
      });
      return { status: "skipped", reason: "probe-failed" };
    }
    if (insideRepo === "existing") {
      return { status: "existing-repo" };
    }

    if (yield* hasNestedGitRepo(resolvedRoot, 2)) {
      return { status: "skipped", reason: "contains-nested-repo" };
    }

    const defaultBranch = yield* runGit(
      resolvedRoot,
      ["config", "--get", "init.defaultBranch"],
      5_000,
    ).pipe(
      Effect.map((result) =>
        result.code === 0 && !result.timedOut && result.stdout.trim().length > 0
          ? result.stdout.trim()
          : "main",
      ),
      Effect.orElseSucceed(() => "main"),
    );

    const initialized = yield* runGit(
      resolvedRoot,
      ["init", "--quiet", `--initial-branch=${defaultBranch}`],
      10_000,
    ).pipe(
      Effect.map((result) => result.code === 0 && !result.timedOut),
      Effect.orElseSucceed(() => false),
    );
    if (!initialized) {
      yield* Effect.logWarning("Quiet git init failed for project folder", {
        workspaceRoot: resolvedRoot,
      });
      return { status: "skipped", reason: "init-failed" };
    }

    const gitignorePath = path.join(resolvedRoot, ".gitignore");
    const hasGitignore = yield* fileSystem
      .exists(gitignorePath)
      .pipe(Effect.orElseSucceed(() => true));
    let createdGitignore = false;
    let gitignoreReady = false;
    if (!hasGitignore) {
      createdGitignore = yield* fileSystem
        .writeFileString(gitignorePath, DEFAULT_HEAVY_MEDIA_GITIGNORE)
        .pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
      gitignoreReady = createdGitignore;
    } else {
      const isSymlink = yield* fileSystem.readLink(gitignorePath).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (isSymlink) {
        yield* Effect.logWarning(
          "Quiet git skipped baseline commit because .gitignore is a symbolic link",
          { workspaceRoot: resolvedRoot },
        );
      } else {
        const existingIgnore = yield* fileSystem
          .readFileString(gitignorePath)
          .pipe(Effect.orElseSucceed(() => undefined));
        if (existingIgnore === undefined) {
          yield* Effect.logWarning("Quiet git failed to read existing .gitignore", {
            workspaceRoot: resolvedRoot,
          });
        } else if (existingIgnore.includes(DEFAULT_GITIGNORE_MARKER)) {
          gitignoreReady = true;
        } else {
          const mergedIgnore =
            existingIgnore.length === 0
              ? DEFAULT_HEAVY_MEDIA_GITIGNORE
              : `${DEFAULT_HEAVY_MEDIA_GITIGNORE}\n${existingIgnore}`;
          gitignoreReady = yield* fileSystem.writeFileString(gitignorePath, mergedIgnore).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
        }
      }
    }

    if (!gitignoreReady) {
      yield* Effect.logWarning(
        "Quiet git skipped baseline commit because default .gitignore exclusions could not be applied",
        { workspaceRoot: resolvedRoot },
      );
      return { status: "initialized", createdGitignore, initialCommitCreated: false };
    }

    const staged = yield* runGit(
      resolvedRoot,
      ["-c", "core.safecrlf=false", "add", "-A"],
      15_000,
    ).pipe(
      Effect.map((result) => result.code === 0 && !result.timedOut),
      Effect.orElseSucceed(() => false),
    );
    if (!staged) {
      yield* Effect.logWarning("Quiet git staging failed for project folder", {
        workspaceRoot: resolvedRoot,
      });
      return { status: "initialized", createdGitignore, initialCommitCreated: false };
    }

    const commitArgs = [
      "commit",
      "--quiet",
      "--allow-empty",
      "--no-verify",
      "--no-gpg-sign",
      "--message",
      "Initial commit",
    ];
    const firstCommit = yield* runGit(resolvedRoot, commitArgs, 15_000).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    if (firstCommit !== undefined && firstCommit.code === 0 && !firstCommit.timedOut) {
      return { status: "initialized", createdGitignore, initialCommitCreated: true };
    }

    if (firstCommit !== undefined && isMissingIdentityError(firstCommit.stderr)) {
      const fallbackCommit = yield* runGit(
        resolvedRoot,
        ["-c", "user.name=Wrapper", "-c", "user.email=wrapper@local", ...commitArgs],
        15_000,
      ).pipe(Effect.orElseSucceed(() => undefined));
      if (fallbackCommit !== undefined && fallbackCommit.code === 0 && !fallbackCommit.timedOut) {
        return { status: "initialized", createdGitignore, initialCommitCreated: true };
      }
    }

    yield* Effect.logWarning("Quiet git baseline commit failed for project folder", {
      workspaceRoot: resolvedRoot,
    });
    return { status: "initialized", createdGitignore, initialCommitCreated: false };
  });
});
