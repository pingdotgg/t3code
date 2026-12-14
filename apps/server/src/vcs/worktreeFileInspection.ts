import {
  GitCommandError,
  type WorkspaceCheckoutIdentity,
  type WorktreeCleanupRules,
} from "@t3tools/contracts";
import { unquoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import { hasWorktreeSubmoduleFiles } from "./worktreeRemoval.ts";

const errorCode = (error: PlatformError) =>
  error.cause instanceof Error && "code" in error.cause ? error.cause.code : undefined;

const WORKTREE_SETUP_MARKER_FILES = new Set(["setup-running", "setup-done", "setup-failed"]);
// Strictly tool-owned gitignored caches/codegen whose removal cannot lose hand-authored files.
const DISPOSABLE_IGNORED_DIRECTORY_PATTERN =
  /(^|\/)(?:node_modules|\.vite-hooks|\.generated|\.expo|\.astro|\.turbo|\.next|\.nuxt|\.svelte-kit|\.tanstack|\.vite|\.vitest|\.parcel-cache|\.cxx|\.gradle|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache)(\/|$)/;
const DISPOSABLE_IGNORED_FILE_PATTERN =
  /(^|\/)(?:[^/]+\.tsbuildinfo|\.DS_Store|\.eslintcache|\.oxlintcache|\.stylelintcache)$/;

export type Gitlink = { readonly repository: string; readonly file: string };

export const makeWorktreeFileInspection = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;

  /**
   * Under `"any-local-files"`, ignore generated tooling artifacts and symlinks (such as
   * `setup-worktree`'s `.t3/setup-done` marker, `.vite-hooks/`, `.generated/`, `*.tsbuildinfo`,
   * and symlinked `.env` files) whose removal never discards unique user data.
   */
  const isDisposableIgnoredEntry = Effect.fn("StorageCleanup.isDisposableIgnoredEntry")(function* (
    cwd: string,
    entry: string,
  ) {
    if (DISPOSABLE_IGNORED_DIRECTORY_PATTERN.test(entry)) return true;
    const normalized = entry.replace(/\/+$/, "");
    if (normalized === "") return false;
    const target = path.join(cwd, normalized);
    const stat = yield* fs.lstat(target).pipe(Effect.orElseSucceed(() => null));
    if (stat === null) return false;
    if (stat.type === "SymbolicLink") return true;
    if (stat.type === "File" && DISPOSABLE_IGNORED_FILE_PATTERN.test(normalized)) return true;
    if (normalized === ".t3" && stat.type === "Directory") {
      const children = yield* fs.readDirectory(target).pipe(Effect.orElseSucceed(() => null));
      if (children === null) return false;
      for (const name of children) {
        if (!WORKTREE_SETUP_MARKER_FILES.has(name)) return false;
        const childStat = yield* fs
          .lstat(path.join(target, name))
          .pipe(Effect.orElseSucceed(() => null));
        if (childStat === null || childStat.type !== "File") return false;
      }
      return true;
    }
    if (normalized.startsWith(".t3/")) {
      const rest = normalized.slice(".t3/".length);
      return WORKTREE_SETUP_MARKER_FILES.has(rest) && stat.type === "File";
    }
    return false;
  });

  const appendGitlink = (cwd: string, gitlinks: Gitlink[], file: string) => {
    if (gitlinks.length >= 10_000) return "submodule inspection exceeded the limit";
    gitlinks.push({
      repository: cwd,
      file: file.startsWith('"') ? unquoteGitPatchPath(file) : file,
    });
    return null;
  };

  const collectGitlinks = Effect.fn("StorageCleanup.collectGitlinks")(function* (
    cwd: string,
    gitlinks: Gitlink[],
  ) {
    let overflow: string | null = null;
    yield* git.execute({
      operation: "StorageCleanup.collectGitlinks",
      cwd,
      args: ["-c", "core.quotePath=false", "ls-files", "-s"],
      maxOutputBytes: 64 * 1024,
      appendTruncationMarker: true,
      keepLineCallbacksAfterTruncation: true,
      progress: {
        onStdoutLine: (line) =>
          Effect.sync(() => {
            const match = /^160000 [0-9a-f]+ \d\t(.*)$/s.exec(line);
            if (match === null) return;
            overflow ??= appendGitlink(cwd, gitlinks, match[1]!);
          }),
      },
    });
    return overflow;
  });

  // Git status and non-forced worktree removal both skip assume-unchanged and skip-worktree files.
  const hiddenTrackedChange = Effect.fn("StorageCleanup.hiddenTrackedChange")(function* (
    cwd: string,
    gitlinks?: Gitlink[],
  ) {
    const inspect = (args: string[], stdin?: string) =>
      git.execute({
        operation: "StorageCleanup.hiddenTrackedChanges",
        cwd,
        args,
        ...(stdin === undefined ? {} : { stdin }),
        maxOutputBytes: 1024 * 1024,
      });
    const sparse = yield* inspect([
      "config",
      "--type=bool",
      "--default=false",
      "core.sparseCheckout",
    ]);
    // Sparse checkouts flag every file outside the cone; Git 2.37+ unflags those it finds on disk.
    const hiddenTag = sparse.stdout.trim() === "true" ? /^[a-z]$/ : /^(?:S|[a-z])$/;
    const flagged: Array<{ readonly mode: string; readonly id: string; readonly file: string }> =
      [];
    let overflow: string | null = null;
    yield* git.execute({
      operation: "StorageCleanup.hiddenTrackedChanges",
      cwd,
      args: ["-c", "core.quotePath=false", "ls-files", "-s", "-v"],
      maxOutputBytes: 64 * 1024,
      appendTruncationMarker: true,
      keepLineCallbacksAfterTruncation: true,
      progress: {
        onStdoutLine: (line) =>
          Effect.sync(() => {
            const match = /^(\S) (\d+) ([0-9a-f]+) \d\t(.*)$/s.exec(line);
            if (match === null) return;
            if (match[2] === "160000") {
              if (!gitlinks) return;
              overflow ??= appendGitlink(cwd, gitlinks, match[4]!);
              return;
            }
            if (!hiddenTag.test(match[1]!)) return;
            if (flagged.length < 10_000)
              flagged.push({ mode: match[2]!, id: match[3]!, file: match[4]! });
            else overflow = "hidden tracked files exceed the inspection limit";
          }),
      },
    });
    if (overflow !== null) return overflow;
    const reason = (file: string) => `has uncommitted changes hidden from git status (${file})`;
    // Quoted names (control characters, quotes, backslashes) and names that are not valid UTF-8
    // decode to text that is not the path on disk.
    const unreadable = flagged.find(({ file }) => file.startsWith('"') || file.includes("\uFFFD"));
    if (unreadable !== undefined) return reason(unreadable.file);
    const onDisk = yield* Effect.forEach(
      flagged,
      (entry) => {
        const file = path.join(cwd, entry.file);
        return fs.readLink(file).pipe(
          Effect.map((target) => ({ ...entry, type: "SymbolicLink", target })),
          Effect.catchIf(
            (error) => errorCode(error) === "EINVAL",
            () => fs.stat(file).pipe(Effect.map((info) => ({ ...entry, type: info.type }))),
          ),
          Effect.catchIf(
            (error) => errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR",
            () => Effect.succeed(null),
          ),
        );
      },
      { concurrency: 16 },
    );
    const files: Array<{ readonly id: string; readonly file: string }> = [];
    // Without core.symlinks a tracked link is a regular file holding its target, compared unfiltered.
    const linkFiles: typeof files = [];
    for (const entry of onDisk) {
      if (entry === null) continue;
      if (entry.type === "File") (entry.mode === "120000" ? linkFiles : files).push(entry);
      else if (!("target" in entry) || entry.mode !== "120000") return reason(entry.file);
      // Hashing a link's path would hash the file it points to.
      else if (
        (yield* inspect(["hash-object", "--stdin"], entry.target)).stdout.trim() !== entry.id
      )
        return reason(entry.file);
    }
    const hashPaths = (entries: ReadonlyArray<{ readonly file: string }>, flags: string[]) =>
      entries.length === 0
        ? Effect.succeed([])
        : inspect(
            ["hash-object", ...flags, "--stdin-paths"],
            entries.map(({ file }) => `${file}\n`).join(""),
          ).pipe(Effect.map((result) => result.stdout.split("\n")));
    const worktreeIds = yield* hashPaths(files, []);
    const linkIds = yield* hashPaths(linkFiles, ["--no-filters"]);
    const changed =
      files.find(({ id }, i) => worktreeIds[i] !== id) ??
      linkFiles.find(({ id }, i) => linkIds[i] !== id);
    return changed === undefined ? null : reason(changed.file);
  });

  const localChangesReason = Effect.fn("StorageCleanup.localChangesReason")(function* (
    cwd: string,
    rules: Pick<WorktreeCleanupRules, "worktreeKeepWhen">,
    /** Paths of checkouts inspected on their own; a gitlink there may differ only on disk. */
    nestedCheckouts: ReadonlySet<string> = new Set(),
    /** Reuse the streamed index listing when submodule inspection follows. */
    gitlinks?: Gitlink[],
  ) {
    const status = yield* git.execute({
      operation: "StorageCleanup.localChanges",
      cwd,
      args: [
        "status",
        "--porcelain=v1",
        "-z",
        "--ignore-submodules=none",
        rules.worktreeKeepWhen === "tracked-changes"
          ? "--untracked-files=no"
          : "--untracked-files=normal",
      ],
      maxOutputBytes: 64 * 1024,
      appendTruncationMarker: true,
    });
    if (status.stdoutTruncated) return "local changes exceed the inspection limit";
    const records = status.stdout.split("\0").filter(Boolean);
    let count = 0;
    for (let i = 0; i < records.length; i++) {
      const record = records[i]!;
      // A gitlink whose own checkout was already inspected and removed is not a working change.
      if (record[0] === " " && nestedCheckouts.has(record.slice(3))) continue;
      count++;
      if (/^[RC]|^.[RC]/.test(record)) i++;
    }
    if (count > 0) return `has uncommitted changes (${count} ${count === 1 ? "file" : "files"})`;
    const hidden = yield* hiddenTrackedChange(cwd, gitlinks);
    if (hidden !== null) return hidden;
    if (rules.worktreeKeepWhen !== "any-local-files") return null;
    const file = yield* Effect.scoped(
      Effect.gen(function* () {
        const found = yield* Deferred.make<string | null, GitCommandError>();
        const fiber = yield* git
          .execute({
            operation: "StorageCleanup.ignoredFiles",
            cwd,
            args: [
              "-c",
              "core.quotePath=false",
              "ls-files",
              "--others",
              "--ignored",
              "--exclude-standard",
              "--directory",
            ],
            maxOutputBytes: 64 * 1024,
            appendTruncationMarker: true,
            keepLineCallbacksAfterTruncation: true,
            progress: {
              onStdoutLine: (line) => {
                const entry = line.startsWith('"') ? unquoteGitPatchPath(line) : line;
                if (entry === "") return Effect.void;
                return isDisposableIgnoredEntry(cwd, entry).pipe(
                  Effect.flatMap((disposable) =>
                    disposable ? Effect.void : Deferred.succeed(found, entry).pipe(Effect.asVoid),
                  ),
                );
              },
            },
          })
          .pipe(
            Effect.onExit((exit) =>
              Exit.isSuccess(exit)
                ? Deferred.succeed(found, null)
                : Deferred.failCause(found, exit.cause),
            ),
            Effect.forkScoped,
          );
        const firstIgnored = yield* Deferred.await(found);
        yield* Fiber.interrupt(fiber);
        return firstIgnored;
      }),
    );
    return file === null ? null : `has ignored files (${file})`;
  });

  const hasSubmoduleFiles = (identity: WorkspaceCheckoutIdentity) =>
    hasWorktreeSubmoduleFiles({
      operation: "ManagedWorktrees.submodules",
      cwd: identity.checkoutRoot,
      adminDir: identity.gitDir,
      execute: git.execute,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

  return { localChangesReason, hasSubmoduleFiles, isDisposableIgnoredEntry, collectGitlinks };
});
