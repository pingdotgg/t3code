// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's digest API needs the whole file in memory.
import * as NodeCrypto from "node:crypto";
import { GitCommandError } from "@t3tools/contracts";
import { unquoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";

import type * as GitVcsDriver from "./GitVcsDriver.ts";
import { WORKSPACE_GIT_HARDENED_CONFIG_ARGS } from "./VcsProcess.ts";
import { EDITOR_IGNORE_RULE, editorSaveContents } from "./worktreeEntries.ts";

const INDEX_LIST_MAX_BYTES = 64 * 1024 * 1024;
const STATUS_CHECK_MAX_BYTES = 64 * 1024;
// Interactive review lists each untracked file, while cleanup can collapse whole directories.
const REVIEW_STATUS_MAX_BYTES = 1024 * 1024;
const STDERR_TAIL_CHARS = 2000;
const LOCKED = "The worktree is locked. Check why it was locked before removing it.";
// Git's own removal and the checks that mirror it share one bound.
export const WORKTREE_REMOVE_TIMEOUT_MS = 5 * 60_000;

/**
 * git-annex replaces a linked worktree's `.git` file with a symlink to its admin
 * directory, so its symlinks into `.git/annex` resolve. Git then refuses to remove it.
 */
const annexedAdminDir = Effect.fn("WorktreeRemoval.annexedAdminDir")(
  function* (worktreePath: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const adminDir = path.resolve(
      worktreePath,
      yield* fileSystem.readLink(path.join(worktreePath, ".git")),
    );
    const pointsBackTo = path.dirname(
      path.resolve(
        adminDir,
        (yield* fileSystem.readFileString(path.join(adminDir, "gitdir"))).trim(),
      ),
    );
    return (yield* fileSystem.realPath(pointsBackTo)) === (yield* fileSystem.realPath(worktreePath))
      ? Option.some(adminDir)
      : Option.none();
  },
  Effect.orElseSucceed(() => Option.none<string>()),
);

export const isLinkedWorktree = Effect.fn("WorktreeRemoval.isLinkedWorktree")(function* (
  worktreePath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return (
    (yield* fileSystem.stat(path.join(worktreePath, ".git"))).type === "File" ||
    Option.isSome(yield* annexedAdminDir(worktreePath))
  );
});

/**
 * Removing a worktree with `node_modules` in the server process would stall its other file I/O
 * for minutes. A child process removes the folder instead, or leaves it as it was and returns
 * why (see `removeWorktreeContents`).
 */
const removeFolder = Effect.fn("WorktreeRemoval.removeFolder")(function* (
  worktreePath: string,
  verify?: (aside: string) => Effect.Effect<boolean, never, FileSystem.FileSystem | Path.Path>,
  submodules: ReadonlyArray<string> = [],
) {
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // In a bundle import.meta.url is bin.mjs; development and tests use this source module.
  const entry = yield* path
    .fromFileUrl(
      new URL(import.meta.url.endsWith(".ts") ? "../bin.ts" : "./bin.mjs", import.meta.url),
    )
    .pipe(Effect.orDie);
  const child = yield* spawner.spawn(
    ChildProcess.make(
      yield* HostProcess.ExecutablePath,
      [
        ...((yield* HostProcess.IsExecutable) ? [] : [entry]),
        "__remove-worktree-contents",
        worktreePath,
        ...(verify ? ["--verify", ...submodules] : []),
      ],
      {
        env: { ...(yield* HostProcess.Environment), ELECTRON_RUN_AS_NODE: "1" },
        stdin: verify ? "pipe" : "ignore",
        stdout: verify ? "pipe" : "ignore",
        stderr: "pipe",
      },
    ),
  );
  // Only the worker knows the temporary directory. It waits for approval before unlinking
  // anything, so a save made during a long move can still be put back.
  const approve = Effect.gen(function* () {
    if (!verify) return;
    const suffix = yield* child.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead);
    if (Option.isNone(suffix)) return;
    const ok =
      /^[a-zA-Z0-9]{6}$/.test(suffix.value) &&
      (yield* verify(`${worktreePath}.removing-${suffix.value}`));
    yield* Stream.run(Stream.encodeText(Stream.make(ok ? "1" : "0")), child.stdin);
  });
  const [stderr, exitCode] = yield* Effect.all(
    [child.stderr.pipe(Stream.decodeText(), Stream.mkString), child.exitCode, approve],
    { concurrency: 3 },
  );
  if (exitCode === 2) return "nested";
  if (exitCode === 3) return "changed";
  if (exitCode === 4) return { aside: stderr };
  if (exitCode === 5) return { backup: stderr };
  return exitCode === 0
    ? undefined
    : stderr.trim().slice(-STDERR_TAIL_CHARS) || `exited with code ${exitCode}`;
}, Effect.scoped);

export const hasEditorBackup = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  directory: string,
  entries: ReadonlyArray<string | { readonly name: string }>,
) => {
  const contents = editorSaveContents(path.basename(directory), entries);
  if (contents !== "marker") return Effect.succeed(contents === "backup");
  return Effect.gen(function* () {
    const marker = path.join(directory, ".gitignore");
    const stat = yield* fs.lstat(marker);
    return (
      stat.type !== "File" ||
      Number(stat.size) !== EDITOR_IGNORE_RULE.length ||
      (yield* fs.readFileString(marker)) !== EDITOR_IGNORE_RULE
    );
  });
};

const errorCode = (error: PlatformError) =>
  error.cause instanceof Error && "code" in error.cause ? error.cause.code : undefined;

export type Gitlink = { readonly repository: string; readonly file: string };

// Git status and non-forced worktree removal both skip assume-unchanged and skip-worktree files.
export const hiddenTrackedChange = Effect.fn("WorktreeRemoval.hiddenTrackedChange")(function* (
  cwd: string,
  execute: GitVcsDriver.GitVcsDriver["Service"]["execute"],
  gitlinks?: Gitlink[],
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const inspect = (args: string[], stdin?: string) =>
    execute({
      operation: "WorktreeRemoval.hiddenTrackedChanges",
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
  const flagged: Array<{ readonly mode: string; readonly id: string; readonly file: string }> = [];
  let overflow: string | null = null;
  yield* execute({
    operation: "WorktreeRemoval.hiddenTrackedChanges",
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
            const file = match[4]!;
            if (gitlinks.length >= 10_000) overflow = "submodule inspection exceeded the limit";
            else
              gitlinks.push({
                repository: cwd,
                file: file.startsWith('"') ? unquoteGitPatchPath(file) : file,
              });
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
    else if ((yield* inspect(["hash-object", "--stdin"], entry.target)).stdout.trim() !== entry.id)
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

export const WORKTREE_OPERATIONS = [
  "rebase-merge",
  "rebase-apply",
  "MERGE_HEAD",
  "MERGE_AUTOSTASH",
  "BISECT_LOG",
];

export const REVIEW_STATUS_CONFIG = [
  ...WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
  // A replacement can preserve the old file's length and modification time.
  "-c",
  "core.trustctime=true",
  "-c",
  "core.checkStat=default",
];

export const reviewEnvironment = (adminDir: string, cwd: string) => ({
  GIT_DIR: adminDir,
  GIT_WORK_TREE: cwd,
  GIT_OPTIONAL_LOCKS: "0",
});

// A same-size edit can keep the indexed mtime and share the same second of ctime.
// Backdating a private copy makes Git's racy-clean check compare the file contents
// before we delete the moved files or let a project script remove a checkout.
export const verifyWorktreeStatus = Effect.fn("WorktreeRemoval.verifyWorktreeStatus")(function* (
  adminDir: string,
  execute: GitVcsDriver.GitVcsDriver["Service"]["execute"],
  command: GitVcsDriver.ExecuteGitInput,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-worktree-review-" });
  const index = path.join(directory, "index");
  yield* fs.copyFile(path.join(adminDir, "index"), index);
  yield* fs.utimes(index, 1, 1);
  return yield* execute({
    ...command,
    env: { ...reviewEnvironment(adminDir, command.cwd), GIT_INDEX_FILE: index },
  });
}, Effect.scoped);

// Switching back to a branch can leave a detached commit only in this worktree's
// HEAD reflog. Removing the worktree drops that log but keeps the branch's own log.
export const worktreeHistoryBlocker = Effect.fn("WorktreeRemoval.worktreeHistoryBlocker")(
  function* (
    cwd: string,
    execute: GitVcsDriver.GitVcsDriver["Service"]["execute"],
    mode: "check-head" | "head-verified",
  ) {
    const incomplete = "Could not check which commits this worktree holds.";
    const unreadable = (result: GitVcsDriver.ExecuteGitResult) =>
      result.stdoutTruncated || result.stderrTruncated || result.stderr !== "";
    const history = yield* execute({
      operation: "WorktreeRemoval.headHistory",
      cwd,
      args: ["reflog", "show", "--format=%H", "--no-show-signature", "HEAD"],
    });
    if (unreadable(history)) return incomplete;
    // Automatic cleanup has its own reachability check for squash-merged pull requests.
    if (mode === "head-verified" && !history.stdout) return null;
    const unreferenced = (exclusions = "") =>
      execute({
        operation: "WorktreeRemoval.unreferencedCommit",
        cwd,
        args: [
          "rev-list",
          "-1",
          "--stdin",
          ...(mode === "head-verified" ? ["--not", "HEAD"] : ["HEAD", "--not"]),
          "--branches",
          "--remotes",
          "--tags",
        ],
        stdin: history.stdout + exclusions,
      });
    let unique = yield* unreferenced();
    if (unreadable(unique)) return incomplete;
    if (!unique.stdout) return null;

    // After a rewrite, the shared branch log can still hold the old tip. Feed
    // its ^<oid> exclusions to rev-list and recheck the entire HEAD log in case
    // another commit has no surviving reference.
    const branch = yield* execute({
      operation: "WorktreeRemoval.currentBranch",
      cwd,
      args: ["symbolic-ref", "--quiet", "HEAD"],
      allowNonZeroExit: true,
    });
    if (unreadable(branch) || (branch.exitCode !== 0 && branch.exitCode !== 1)) return incomplete;
    const ref = branch.stdout.trimEnd();
    if (branch.exitCode === 0 && ref.startsWith("refs/heads/") && !ref.includes("\uFFFD")) {
      const shared = yield* execute({
        operation: "WorktreeRemoval.branchHistory",
        cwd,
        args: [
          "reflog",
          "show",
          "--max-count=10000",
          "--format=^%H",
          "--no-show-signature",
          ref,
          "--",
        ],
      });
      if (unreadable(shared)) return incomplete;
      if (shared.stdout) {
        unique = yield* unreferenced(shared.stdout);
        if (unreadable(unique)) return incomplete;
      }
    }
    const commit = unique.stdout.trim();
    return commit
      ? `Commit ${commit} is not on a branch or tag. Create a branch at this commit before removing the worktree.`
      : null;
  },
);

// Git status misses paused operations and files placed inside an uninitialized submodule.
export const manualRemovalBlocker = Effect.fn("WorktreeRemoval.manualRemovalBlocker")(function* (
  adminDir: string,
  gitlinks: ReadonlyArray<Gitlink>,
  execute: GitVcsDriver.GitVcsDriver["Service"]["execute"],
  options?: {
    readonly registered?: ReadonlySet<string>;
    readonly checkedModules?: boolean;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const metadata = yield* fs.readDirectory(adminDir);
  if (metadata.includes("locked")) return LOCKED;
  if (metadata.includes("modules") && !options?.checkedModules)
    return "The worktree contains submodules. Save them before removing it.";
  const paused = "A Git operation is in progress. Finish or abort it before removing the worktree.";
  const refs = ["CHERRY_PICK_HEAD", "REVERT_HEAD"];
  if (
    [...WORKTREE_OPERATIONS, "index.lock", "sequencer", ...refs].some((name) =>
      metadata.includes(name),
    )
  )
    return paused;
  // Reftable stores these operation heads as refs. A branch with the same name resolves to refs/heads/…
  if (metadata.includes("reftable")) {
    for (const ref of refs) {
      const result = yield* execute({
        operation: "WorktreeRemoval.operationRef",
        cwd: adminDir,
        args: [
          "-c",
          "core.warnAmbiguousRefs=false",
          "rev-parse",
          "--verify",
          "--quiet",
          "--symbolic-full-name",
          ref,
        ],
        allowNonZeroExit: true,
      });
      if (result.stdout.trim() === ref || (result.exitCode !== 0 && result.exitCode !== 1))
        return paused;
    }
  }
  const history = yield* worktreeHistoryBlocker(adminDir, execute, "check-head");
  if (history !== null) return history;
  for (const { repository, file } of gitlinks) {
    if (file.includes("\uFFFD")) return "Could not inspect the submodule path.";
    const target = path.resolve(repository, file);
    if (options?.registered?.has(target)) continue;
    const info = yield* fs
      .lstat(target)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
    if (info === null) continue;
    if (info.type !== "Directory" || (yield* fs.readDirectory(target)).length > 0)
      return "A submodule contains local files. Save them before removing the worktree.";
  }
  return null;
});

// A submodule's admin directory goes with the worktree. Its reflog or another
// local ref can hold the only copy of a commit even with a clean checkout.
export const SUBMODULE_HISTORY = [
  "rev-list",
  "--max-count=1",
  "HEAD",
  // Checkpoint refs hold workspace snapshots, not user commits.
  "--exclude=refs/t3/*",
  "--all",
  "--reflog",
  "--not",
  "--remotes",
];

// Only initialized gitlinks with their own verified store under this worktree can go.
// Keep detached stores, independent nested checkouts and unfamiliar layouts intact.
const cleanSubmodules = Effect.fn("WorktreeRemoval.cleanSubmodules")(
  function* (
    adminDir: string,
    cwd: string,
    files: ReadonlyArray<string>,
    execute: GitVcsDriver.GitVcsDriver["Service"]["execute"],
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const modules = path.join(adminDir, "modules");
    const stores = new Map(files.map((file) => [path.join(modules, file), file]));
    const pending = [modules];
    let inspected = 0;
    while (pending.length) {
      const directory = pending.pop()!;
      if (++inspected > 10_000 || (yield* fs.lstat(directory)).type !== "Directory") return false;
      const file = stores.get(directory);
      if (!file) {
        const names = yield* fs.readDirectory(directory);
        if (names.length === 0 || inspected + names.length + pending.length > 10_000) return false;
        for (const name of names) pending.push(path.join(directory, name));
        continue;
      }
      stores.delete(directory);
      const checkout = path.join(cwd, file);
      const pointer = path.join(checkout, ".git");
      const stat = yield* fs.lstat(pointer);
      if (
        (yield* fs.realPath(checkout)) !== checkout ||
        stat.type !== "File" ||
        Number(stat.size) > STATUS_CHECK_MAX_BYTES ||
        (yield* fs.exists(path.join(directory, "worktrees")))
      )
        return false;
      const contents = (yield* fs.readFileString(pointer)).replace(/[\r\n]+$/u, "");
      if (
        !contents.startsWith("gitdir: ") ||
        path.resolve(checkout, contents.slice(8)) !== directory
      )
        return false;
      // After the move, Git's core.worktree still points to the original checkout.
      const run: typeof execute = (command) =>
        execute({ ...command, env: reviewEnvironment(directory, checkout) });
      const command = {
        operation: "WorktreeRemoval.submodule",
        cwd: checkout,
        maxOutputBytes: STATUS_CHECK_MAX_BYTES,
      };
      const status = yield* verifyWorktreeStatus(directory, execute, {
        ...command,
        args: [
          ...REVIEW_STATUS_CONFIG,
          "status",
          "--porcelain",
          "--ignored",
          "--untracked-files=all",
          "--ignore-submodules=none",
        ],
      });
      if (status.stdout || status.stderr || status.stdoutTruncated || status.stderrTruncated)
        return false;
      const links: Gitlink[] = [];
      if ((yield* hiddenTrackedChange(checkout, run, links)) !== null) return false;
      if ((yield* manualRemovalBlocker(directory, links, run)) !== null) return false;
      const local = yield* run({ ...command, args: SUBMODULE_HISTORY });
      if (local.stdout || local.stderr || local.stdoutTruncated || local.stderrTruncated)
        return false;
    }
    return stores.size === 0;
  },
  Effect.orElseSucceed(() => false),
);

// Include staged blob IDs and the actual bytes on disk. A status code can stay the same
// while an editor or agent replaces a file, including an untracked file.
const removalDigest = Effect.fn("WorktreeRemoval.removalDigest")(
  function* (worktreePath: string, cwd: string, index: string, records: ReadonlyArray<string>) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const hash = NodeCrypto.createHash("sha256")
      .update(worktreePath)
      .update("\0")
      .update(index)
      .update("\0");
    for (const record of records) {
      hash.update(record).update("\0");
      const name = record.slice(3);
      if (name.includes("\uFFFD")) return null;
      const file = path.join(cwd, name);
      const info = yield* fs
        .lstat(file)
        .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
      if (info === null) {
        if (!record.slice(0, 2).includes("D")) return null;
        hash.update("absent");
      } else if (info.type === "Directory" && record.slice(0, 2).includes("D")) {
        // A directory can replace a tracked file. Its files have their own status records.
        hash.update("directory");
      } else if (info.type === "SymbolicLink") {
        const target = yield* fs.readLink(file);
        if (target.includes("\uFFFD")) return null;
        hash.update("link:").update(target).update("\0");
      } else if (info.type === "File") {
        hash.update(`file:${info.mode}:${info.size}:`);
        const size = yield* fs.stream(file, { bytesToRead: Number(info.size) + 1 }).pipe(
          Stream.runFold(
            () => 0,
            (bytes, chunk) => {
              hash.update(chunk);
              return bytes + chunk.byteLength;
            },
          ),
        );
        if (size !== Number(info.size)) return null;
      } else return null;
    }
    return hash.digest("hex");
  },
  Effect.timeout(WORKTREE_REMOVE_TIMEOUT_MS),
  Effect.orElseSucceed(() => null),
);

/**
 * Git drops a worktree's metadata even when it fails to delete the folder partway, leaving a
 * folder no repository lists; Git for Windows before 2.54 also follows NTFS junctions. So mirror
 * Git's removal checks, remove the folder whole or not at all, without following junctions, and
 * only then let Git remove the metadata.
 */
export const removeLinkedWorktree = Effect.fn("WorktreeRemoval.removeLinkedWorktree")(function* <
  A,
  E,
  R,
>(input: {
  readonly operation: string;
  readonly cwd: string;
  readonly worktreePath: string;
  readonly force: boolean;
  readonly allowUntracked?: boolean;
  /** Interactive removal can ask to discard a specific set of changes. */
  readonly review?: {
    readonly confirmed: string | undefined;
    readonly removedCheckouts?: ReadonlyArray<string> | undefined;
    readonly stillUnused?: Effect.Effect<boolean> | undefined;
  };
  readonly execute: GitVcsDriver.GitVcsDriver["Service"]["execute"];
  readonly run: (args: ReadonlyArray<string>, cwd: string) => Effect.Effect<A, E, R>;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Deleting through a symlink would only unlink the alias and leave the checkout.
  const worktreePath = yield* fileSystem
    .realPath(input.worktreePath)
    .pipe(Effect.orElseSucceed(() => input.worktreePath));
  const gitFile = path.join(worktreePath, ".git");
  // Git's own refusals, worded the way it prints them.
  const refuse = (message: string, cause?: unknown) =>
    new GitCommandError({
      operation: input.operation,
      command: "git worktree remove",
      cwd: input.cwd,
      detail: `fatal: ${message}`,
      ...(cause === undefined ? {} : { cause }),
    });
  const annexed = yield* annexedAdminDir(worktreePath);
  if (Option.isSome(annexed)) {
    const adminDir = annexed.value;
    const writeGitFile = fileSystem.writeFileString(gitFile, `gitdir: ${adminDir}\n`);
    // A kept worktree's annexed files resolve only through the symlink; a gitdir
    // file is the fallback when it cannot be recreated.
    yield* Effect.addFinalizer(() =>
      fileSystem.exists(worktreePath).pipe(
        Effect.flatMap((kept) =>
          kept
            ? fileSystem.remove(gitFile, { force: true }).pipe(
                Effect.andThen(fileSystem.symlink(adminDir, gitFile)),
                Effect.catch(() => writeGitFile),
              )
            : Effect.void,
        ),
        Effect.ignore,
      ),
    );
    yield* fileSystem.remove(gitFile).pipe(
      Effect.andThen(writeGitFile),
      Effect.mapError((cause) => refuse(`failed to replace '${gitFile}'`, cause)),
    );
  }
  const linked = yield* fileSystem.stat(gitFile).pipe(
    Effect.map((info) => info.type === "File"),
    Effect.orElseSucceed(() => false),
  );
  if (!linked) {
    return yield* input.run(
      [
        // Git's own check honors status.showUntrackedFiles=no and would delete untracked files.
        "-c",
        "status.showUntrackedFiles=normal",
        "worktree",
        "remove",
        ...(input.force ? ["--force"] : []),
        "--",
        worktreePath,
      ],
      input.cwd,
    );
  }

  const gitOutput = (cwd: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) =>
    input
      .execute({
        operation: input.operation,
        cwd,
        args,
        maxOutputBytes: INDEX_LIST_MAX_BYTES,
        timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS,
        ...(env === undefined ? {} : { env }),
      })
      .pipe(Effect.map((result) => result.stdout));
  // Windows paths ignore case. Elsewhere two repositories' paths can differ only in case,
  // so the files themselves are compared.
  const samePath = (yield* HostProcess.isWindows)
    ? (left: string, right: string) =>
        Effect.all([fileSystem.realPath(left), fileSystem.realPath(right)]).pipe(
          Effect.map(([a, b]) => a.toLowerCase() === b.toLowerCase()),
          Effect.orElseSucceed(() => false),
        )
    : (left: string, right: string) =>
        Effect.all([fileSystem.stat(left), fileSystem.stat(right)]).pipe(
          Effect.map(
            ([a, b]) =>
              a.dev === b.dev &&
              Option.isSome(a.ino) &&
              a.ino.value === Option.getOrUndefined(b.ino),
          ),
          Effect.orElseSucceed(() => false),
        );

  // A registered worktree of this repository: its `.git` file names an admin
  // directory under the common `worktrees/`, whose `gitdir` points back.
  const notAWorktree = refuse(`'${worktreePath}' is not a working tree`);
  const adminDir = path.resolve(
    worktreePath,
    (yield* gitOutput(worktreePath, ["rev-parse", "--absolute-git-dir"]).pipe(
      Effect.mapError(() => notAWorktree),
    )).replace(/\n$/, ""),
  );
  // `safe.bareRepository=explicit` refuses to discover a bare repository from its own folder,
  // so the common directory comes from the worktree, and `cwd` only has to be or discover it.
  const commonDir = path.resolve(
    worktreePath,
    (yield* gitOutput(worktreePath, ["rev-parse", "--git-common-dir"])).replace(/\n$/, ""),
  );
  if (!(yield* samePath(input.cwd, commonDir))) {
    const cwdCommonDir = path.resolve(
      input.cwd,
      (yield* gitOutput(input.cwd, ["rev-parse", "--git-common-dir"])).replace(/\n$/, ""),
    );
    if (!(yield* samePath(cwdCommonDir, commonDir))) return yield* notAWorktree;
  }
  const pointsBack = yield* fileSystem.readFileString(path.join(adminDir, "gitdir")).pipe(
    // Folders, not `.git` files: a hard-linked copy of the checkout shares its `.git` file.
    Effect.flatMap((gitdir) => {
      const backlink = path.resolve(adminDir, gitdir.trim());
      return path.basename(backlink) === ".git"
        ? samePath(path.dirname(backlink), worktreePath)
        : Effect.succeed(false);
    }),
    Effect.orElseSucceed(() => false),
  );
  if (!pointsBack || !(yield* samePath(path.dirname(adminDir), path.join(commonDir, "worktrees"))))
    return yield* notAWorktree;
  // Git counts the file's existence as a lock. T3 passes at most one
  // `--force`, which never removes a locked worktree. Anything but a
  // confirmed absence refuses.
  const lockFile = path.join(adminDir, "locked");
  const locked = yield* fileSystem.stat(lockFile).pipe(
    Effect.as(true),
    Effect.catch((error) =>
      error.reason._tag === "NotFound"
        ? Effect.succeed(false)
        : Effect.fail(refuse(`cannot inspect the lock of '${worktreePath}'`, error)),
    ),
  );
  if (locked) {
    if (input.review) return yield* refuse(LOCKED);
    const reason = (yield* fileSystem.readFileString(lockFile).pipe(Effect.option)).pipe(
      Option.map((text) => text.trim()),
      Option.getOrElse(() => ""),
    );
    return yield* refuse(
      reason === ""
        ? "cannot remove a locked working tree;\nuse 'remove -f -f' to override or unlock first"
        : `cannot remove a locked working tree, lock reason: ${reason}\nuse 'remove -f -f' to override or unlock first`,
    );
  }
  const recovery = `Commit or copy your work before removing this folder with Git.\n${worktreePath}`;
  const incomplete = `Could not inspect all changes. ${recovery}`;
  const changed = `Files changed after confirmation. ${recovery}`;
  const initialized: string[] = [];
  const inspect = Effect.fnUntraced(function* (cwd: string) {
    // Bound like Git's own check, so `core.worktree` can't point it elsewhere.
    const boundEnv = input.review
      ? reviewEnvironment(adminDir, cwd)
      : { GIT_DIR: gitFile, GIT_WORK_TREE: worktreePath };
    const submodules = refuse(
      input.review
        ? "A submodule has local files, unpushed commits or metadata that could not be verified. Check the submodules before removing this worktree."
        : "working trees containing submodules cannot be moved or removed",
    );
    // An unreadable path counts as present, so a doubt refuses.
    const present = (target: string) =>
      fileSystem.exists(target).pipe(Effect.orElseSucceed(() => true));
    if (!input.review && (yield* present(path.join(adminDir, "modules")))) return yield* submodules;
    const index = yield* gitOutput(cwd, ["ls-files", "--stage", "-v", "-z"], boundEnv);
    const entries = index.split("\0");
    if (input.review && entries.some((entry) => /^[a-zS] /.test(entry))) {
      const hidden = yield* hiddenTrackedChange(cwd, (command) =>
        input.execute({ ...command, env: boundEnv }),
      ).pipe(
        Effect.catchTags({
          PlatformError: (cause) =>
            Effect.fail(refuse("could not fully inspect the worktree", cause)),
        }),
      );
      if (hidden !== null) return yield* refuse(`The worktree ${hidden}.`);
    }
    const gitlinks: Gitlink[] = [];
    const populated: string[] = [];
    for (const entry of entries) {
      if (!entry.startsWith("160000 ", 2)) continue;
      const submodule = entry.slice(entry.indexOf("\t") + 1);
      if (yield* present(path.join(cwd, submodule, ".git"))) {
        if (!input.review || submodule.includes("\uFFFD") || populated.length >= 10_000)
          return yield* submodules;
        populated.push(submodule);
      } else gitlinks.push({ repository: cwd, file: submodule });
    }
    if (input.review) {
      if (cwd === worktreePath) initialized.push(...populated);
      else if (
        populated.length !== initialized.length ||
        populated.some((file, i) => initialized[i] !== file)
      )
        return yield* refuse(changed);
      if (populated.length && !(yield* cleanSubmodules(adminDir, cwd, populated, input.execute)))
        return yield* submodules;
      const blocker = yield* manualRemovalBlocker(
        adminDir,
        gitlinks,
        (command) => input.execute({ ...command, env: boundEnv }),
        { checkedModules: populated.length > 0 },
      ).pipe(
        Effect.catchTags({ PlatformError: (cause) => Effect.fail(refuse(incomplete, cause)) }),
      );
      if (blocker !== null) return yield* refuse(blocker);
    }
    const command = {
      operation: input.operation,
      cwd,
      args: [
        ...(input.review ? REVIEW_STATUS_CONFIG : []),
        "status",
        "--porcelain",
        ...(input.review ? ["-z", "--no-renames"] : []),
        // Cleanup can allow untracked files. Interactive review needs each individual path.
        input.allowUntracked
          ? "--untracked-files=no"
          : input.review
            ? "--untracked-files=all"
            : "--untracked-files=normal",
        // Check gitlink commits here. Each populated checkout was inspected directly above.
        populated.length ? "--ignore-submodules=dirty" : "--ignore-submodules=none",
      ],
      maxOutputBytes: input.review ? REVIEW_STATUS_MAX_BYTES : STATUS_CHECK_MAX_BYTES,
      appendTruncationMarker: true,
      timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS,
      env: boundEnv,
    };
    const status = yield* cwd === worktreePath
      ? input.execute(command)
      : verifyWorktreeStatus(adminDir, input.execute, command).pipe(
          Effect.catchTags({ PlatformError: (cause) => Effect.fail(refuse(incomplete, cause)) }),
        );
    if (input.review && (status.stderr !== "" || status.stderrTruncated))
      return yield* refuse(incomplete);
    if (input.review?.confirmed !== undefined && status.stdout === "")
      return yield* refuse(changed);
    if (status.stdout !== "" || status.stdoutTruncated) {
      if (!input.review || status.stdoutTruncated)
        return yield* refuse(
          input.review
            ? `The worktree contains modified or untracked files beyond the inspection limit. ${recovery}`
            : `'${worktreePath}' contains modified or untracked files`,
        );
      // With -z, --no-renames and all untracked files, each record names one path.
      // Removing a registered child leaves a missing gitlink in its parent. Only that
      // unstaged deletion belongs to this removal, never an edit or a staged change.
      const removed = input.review.removedCheckouts;
      const records = status.stdout.split("\0").filter(Boolean);
      if (removed?.length) {
        const missing = new Set(
          gitlinks
            .filter(({ file }) => removed.includes(path.join(input.worktreePath, file)))
            .map(({ file }) => ` D ${file}`),
        );
        if (records.every((record) => missing.has(record))) return;
      }
      // A directory that Git would not descend into is itself a repository.
      const paths = records.map((entry) => entry.slice(3));
      if (paths.some((file) => file.endsWith("/")))
        return yield* refuse("The worktree contains a nested Git repository.");
      const digest = yield* removalDigest(worktreePath, cwd, index, records);
      if (digest === null) return yield* refuse(incomplete);
      if (input.review.confirmed !== digest) {
        return yield* new GitCommandError({
          operation: input.operation,
          command: "git worktree remove",
          cwd: input.cwd,
          detail:
            input.review.confirmed === undefined
              ? "The worktree contains modified or untracked files."
              : changed,
          worktreeChanges: { paths: paths.slice(0, 8), count: paths.length, digest },
        });
      }
    }
  });
  if (!input.force) yield* inspect(worktreePath);

  const failedToDelete = (cause: unknown) => refuse(`failed to delete '${worktreePath}'`, cause);
  const folderFailure = yield* removeFolder(
    worktreePath,
    !input.force && input.review !== undefined
      ? (aside) =>
          inspect(aside).pipe(
            Effect.andThen(input.review?.stillUnused ?? Effect.succeed(true)),
            Effect.orElseSucceed(() => false),
          )
      : undefined,
    initialized,
  ).pipe(
    Effect.uninterruptible,
    Effect.mapError(failedToDelete),
    // Synchronous spawn throws (such as E2BIG) arrive as defects.
    Effect.catchDefect((cause) => Effect.fail(failedToDelete(cause))),
  );
  if (typeof folderFailure === "object" && folderFailure.backup)
    return yield* refuse(
      `Check the editor backup in ${path.relative(worktreePath, folderFailure.backup) || "."} for unsaved work before removing this worktree.\n${worktreePath}`,
    );
  if (typeof folderFailure === "object")
    return yield* refuse(
      `Could not restore all files. Check both folders before removing either one.\n${worktreePath}\n${folderFailure.aside}`,
    );
  if (folderFailure === "changed") return yield* refuse(changed);
  if (folderFailure === "nested")
    return yield* refuse("The worktree contains a nested Git repository.");
  if (folderFailure !== undefined) return yield* failedToDelete(folderFailure);
  // The folder is gone, so Git only drops the worktree's metadata. The caller's `cwd` may
  // have been inside it; the common Git directory survives, and is named explicitly
  // because `safe.bareRepository=explicit` refuses to discover it.
  return yield* input.run(
    [
      `--git-dir=${commonDir}`,
      "worktree",
      "remove",
      ...(input.force ? ["--force"] : []),
      "--",
      worktreePath,
    ],
    commonDir,
  );
}, Effect.scoped);
