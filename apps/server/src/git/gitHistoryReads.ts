import {
  GitHistoryDetail,
  GitHistoryError,
  GitHistoryFileContents,
  type GitHistoryDetailInput,
  type GitHistoryDiff,
  type GitHistoryDiffInput,
  type GitHistoryFileContentsInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { HISTORY_FORMAT, parseHistoryCommits, parseHistoryFiles } from "./gitHistoryParsing.ts";

export { readHistoryStashFiles, readHistoryWorkingTree } from "./gitHistoryWorkingTree.ts";

const MAX_FULL_FILE_BLOB_BYTES = 2 * 1024 * 1024;
export const PATCH_OPTIONS = [
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--src-prefix=a/",
  "--dst-prefix=b/",
  "-M",
];
const EMPTY_TREE_OID_SHA1 = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

const invalidOutput = (cause?: unknown) => GitHistoryError.fromCause("invalidOutput", cause);
const decodeDetail = Schema.decodeUnknownEffect(GitHistoryDetail);
const decodeFileContents = Schema.decodeUnknownEffect(GitHistoryFileContents);

export const runGitHistory = Effect.fn("GitHistory.run")(
  (
    cwd: string,
    args: readonly string[],
    allowNonZeroExit = false,
    stdin?: string,
    maxOutputBytes = 1024 * 1024,
  ) =>
    Effect.flatMap(GitVcsDriver.GitVcsDriver, (git) =>
      git
        .execute({
          operation: "GitHistory",
          cwd,
          args,
          allowNonZeroExit,
          ...(stdin === undefined ? {} : { stdin }),
          timeoutMs: 30_000,
          maxOutputBytes,
          appendTruncationMarker: false,
          env: { GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" },
        })
        .pipe(Effect.mapError((cause) => GitHistoryError.fromCause("git", cause))),
    ),
);

export const readGitHistory = Effect.fn("GitHistory.read")(function* (
  cwd: string,
  args: readonly string[],
  stdin?: string,
) {
  const result = yield* runGitHistory(cwd, args, false, stdin);
  if (result.stdoutTruncated) return yield* new GitHistoryError({ reason: "outputLimit" });
  return result.stdout;
});

export const resolveCommitSha = Effect.fn("GitHistory.resolve")(function* (
  cwd: string,
  revision: string,
) {
  const result = yield* runGitHistory(
    cwd,
    ["rev-parse", "--verify", "--quiet", "--end-of-options", `${revision}^{commit}`],
    true,
  );
  if (result.exitCode !== 0) return yield* new GitHistoryError({ reason: "invalidRevision" });
  return result.stdout.trim();
});

export const originalParents = Effect.fn("GitHistory.originalParents")(function* (
  cwd: string,
  sha: string,
) {
  const raw = yield* readGitHistory(cwd, ["cat-file", "commit", sha]);
  const headers = raw.slice(0, raw.indexOf("\n\n"));
  return headers
    .split("\n")
    .filter((line) => line.startsWith("parent "))
    .map((line) => line.slice(7));
});

const parseCommits = (stdout: string) =>
  Effect.try({ try: () => parseHistoryCommits(stdout), catch: invalidOutput });

export const readConfiguredRemotes = Effect.fn("GitHistory.readConfiguredRemotes")(function* (
  cwd: string,
) {
  const raw = yield* readGitHistory(cwd, ["remote"]);
  return new Set(
    raw
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean),
  );
});

const comparison = Effect.fn("GitHistory.comparison")(function* (input: GitHistoryDetailInput) {
  const sha = yield* resolveCommitSha(input.cwd, input.revision);
  const commits = yield* parseCommits(
    yield* readGitHistory(input.cwd, [
      "show",
      "--no-patch",
      "--no-show-signature",
      "--encoding=UTF-8",
      "-z",
      `--format=${HISTORY_FORMAT}`,
      sha,
      "--",
    ]),
  );
  const commit = commits[0];
  if (!commit) return yield* invalidOutput();
  const parents = yield* originalParents(input.cwd, sha);
  const original = { ...commit, parents };
  if (input.parent && !parents.includes(input.parent))
    return yield* new GitHistoryError({ reason: "invalidParent" });
  return { commit: original, parent: input.parent ?? parents[0] ?? null };
});

const changes = Effect.fn("GitHistory.changes")(function* (
  cwd: string,
  sha: string,
  parent: string | null,
) {
  const args = parent
    ? ["diff", ...PATCH_OPTIONS, "--name-status", "-z", parent, sha, "--"]
    : ["diff-tree", "--root", "--no-commit-id", "-r", "-M", "--name-status", "-z", sha, "--"];
  const result = yield* runGitHistory(cwd, args);
  const files = yield* Effect.try({
    try: () => parseHistoryFiles(result.stdout, result.stdoutTruncated),
    catch: invalidOutput,
  });
  return { files: files.slice(0, 5000), truncated: result.stdoutTruncated || files.length > 5000 };
});

export const readHistoryDetail = Effect.fn("GitHistory.detail")(function* (
  input: GitHistoryDetailInput,
) {
  const { commit, parent } = yield* comparison(input);
  const message = yield* readGitHistory(input.cwd, [
    "show",
    "--no-patch",
    "--no-show-signature",
    "--encoding=UTF-8",
    "--format=%B",
    commit.sha,
    "--",
  ]);
  const parentPresent =
    parent === null ||
    (yield* runGitHistory(input.cwd, ["cat-file", "-e", `${parent}^{commit}`], true)).exitCode ===
      0;
  const files = parentPresent
    ? yield* changes(input.cwd, commit.sha, parent)
    : { files: [], truncated: false };
  return yield* decodeDetail({
    commit,
    parent,
    message,
    comparisonUnavailable: !parentPresent,
    ...files,
  }).pipe(Effect.mapError(invalidOutput));
});

export function isWithinRoot(pathSvc: Path.Path, root: string, candidate: string): boolean {
  const rel = pathSvc.relative(root, candidate);
  return (
    rel === "" || (rel !== ".." && !rel.startsWith(`..${pathSvc.sep}`) && !pathSvc.isAbsolute(rel))
  );
}

interface SideBlob {
  readonly text: string;
  readonly isBinary: boolean;
  readonly truncated: boolean;
}

const EMPTY_SIDE: SideBlob = { text: "", isBinary: false, truncated: false };

const readBlobAtRevision = Effect.fn("GitHistory.readBlobAtRevision")(function* (
  cwd: string,
  revision: string,
  relativePath: string,
): Effect.fn.Return<SideBlob, GitHistoryError, GitVcsDriver.GitVcsDriver> {
  const spec = `${revision}:${relativePath}`;
  const sizeRes = yield* runGitHistory(cwd, ["cat-file", "-s", "--end-of-options", spec], true);
  if (sizeRes.exitCode !== 0) return EMPTY_SIDE;
  const size = Number(sizeRes.stdout.trim());
  if (!Number.isFinite(size) || size > MAX_FULL_FILE_BLOB_BYTES) {
    return { text: "", isBinary: false, truncated: true };
  }
  const blobRes = yield* runGitHistory(
    cwd,
    ["show", "--end-of-options", spec],
    false,
    undefined,
    MAX_FULL_FILE_BLOB_BYTES + 1024,
  );
  if (blobRes.stdoutTruncated) return { text: "", isBinary: false, truncated: true };
  if (blobRes.stdout.includes("\0")) return { text: "", isBinary: true, truncated: false };
  return { text: blobRes.stdout, isBinary: false, truncated: false };
});

const readWorkingTreeDiskBlob = Effect.fn("GitHistory.readWorkingTreeDiskBlob")(function* (
  repositoryRoot: string,
  relativePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const pathSvc = yield* Path.Path;
  const requested = pathSvc.resolve(repositoryRoot, relativePath);
  if (!isWithinRoot(pathSvc, repositoryRoot, requested)) {
    return yield* new GitHistoryError({ reason: "invalidPath" });
  }
  const realRoot = yield* fs
    .realPath(repositoryRoot)
    .pipe(Effect.mapError((cause) => GitHistoryError.fromCause("git", cause)));
  const realTargetOpt = yield* fs.realPath(requested).pipe(
    Effect.map((resolved) => resolved as string | null),
    Effect.catchTags({
      PlatformError: (cause) =>
        cause.reason._tag === "NotFound"
          ? Effect.succeed(null)
          : Effect.fail(GitHistoryError.fromCause("git", cause)),
    }),
  );
  if (realTargetOpt === null) return EMPTY_SIDE;
  if (!isWithinRoot(pathSvc, realRoot, realTargetOpt)) {
    return yield* new GitHistoryError({ reason: "invalidPath" });
  }
  const relReal = pathSvc.relative(realRoot, realTargetOpt);
  if (relReal === ".git" || relReal.startsWith(`.git${pathSvc.sep}`)) {
    return yield* new GitHistoryError({ reason: "invalidPath" });
  }
  const info = yield* fs
    .stat(realTargetOpt)
    .pipe(Effect.mapError((cause) => GitHistoryError.fromCause("git", cause)));
  if (info.type !== "File") return EMPTY_SIDE;
  if (info.size > BigInt(MAX_FULL_FILE_BLOB_BYTES)) {
    return { text: "", isBinary: false, truncated: true } satisfies SideBlob;
  }
  const bytes = yield* fs
    .readFile(realTargetOpt)
    .pipe(Effect.mapError((cause) => GitHistoryError.fromCause("git", cause)));
  if (bytes.includes(0)) return { text: "", isBinary: true, truncated: false } satisfies SideBlob;
  return {
    text: new TextDecoder("utf-8", { fatal: false }).decode(bytes),
    isBinary: false,
    truncated: false,
  } satisfies SideBlob;
});

function buildUntrackedPatch(relativePath: string, contents: string): string {
  const lines = contents.endsWith("\n")
    ? contents.slice(0, -1).split("\n")
    : contents.length === 0
      ? []
      : contents.split("\n");
  const header = `diff --git a/${relativePath} b/${relativePath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relativePath}\n`;
  if (lines.length === 0) return header;
  const hunkHeader = `@@ -0,0 +1,${lines.length} @@\n`;
  const body = lines.map((line) => `+${line}`).join("\n");
  const trailing = contents.endsWith("\n") ? "\n" : "\n\\ No newline at end of file\n";
  return `${header}${hunkHeader}${body}${trailing}`;
}

export const readHistoryDiff = Effect.fn("GitHistory.diff")(function* (
  input: GitHistoryDiffInput,
): Effect.fn.Return<
  GitHistoryDiff,
  GitHistoryError,
  FileSystem.FileSystem | Path.Path | GitVcsDriver.GitVcsDriver
> {
  const wsArgs = input.ignoreWhitespace ? ["-w"] : [];
  if (input.stashRef !== undefined) {
    const res = yield* runGitHistory(input.cwd, [
      "stash",
      "show",
      "-p",
      "--include-untracked",
      ...PATCH_OPTIONS,
      ...wsArgs,
      input.stashRef,
      "--",
      `:(top,literal)${input.path}`,
    ]);
    return { patch: res.stdout, truncated: res.stdoutTruncated };
  }
  if (input.workingTree === true) {
    const root = (yield* readGitHistory(input.cwd, ["rev-parse", "--show-toplevel"])).trim();
    const baseSha =
      input.revision !== undefined
        ? yield* resolveCommitSha(input.cwd, input.revision)
        : yield* runGitHistory(
            input.cwd,
            ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
            true,
          ).pipe(Effect.map((res) => (res.exitCode === 0 ? res.stdout.trim() : null)));
    const diffTarget = baseSha ?? EMPTY_TREE_OID_SHA1;
    const res = yield* runGitHistory(input.cwd, [
      "diff",
      ...PATCH_OPTIONS,
      ...wsArgs,
      diffTarget,
      "--",
      `:(top,literal)${input.path}`,
    ]);
    if (res.stdout.length > 0 || res.stdoutTruncated) {
      return { patch: res.stdout, truncated: res.stdoutTruncated };
    }
    const disk = yield* readWorkingTreeDiskBlob(root, input.path);
    if (disk.truncated) return { patch: "", truncated: true };
    if (disk.isBinary) {
      return {
        patch: `diff --git a/${input.path} b/${input.path}\nnew file mode 100644\nBinary files /dev/null and b/${input.path} differ\n`,
        truncated: false,
      };
    }
    return {
      patch: disk.text.length > 0 ? buildUntrackedPatch(input.path, disk.text) : "",
      truncated: false,
    };
  }
  if (!input.revision) return yield* new GitHistoryError({ reason: "invalidRevision" });
  const { commit, parent } = yield* comparison({
    cwd: input.cwd,
    revision: input.revision,
    ...(input.parent ? { parent: input.parent } : {}),
  });
  const { files } = yield* changes(input.cwd, commit.sha, parent);
  const file = files.find((candidate) => candidate.path === input.path);
  if (!file) return yield* new GitHistoryError({ reason: "invalidPath" });
  const args = parent
    ? ["diff", ...PATCH_OPTIONS, ...wsArgs, parent, commit.sha, "--"]
    : [
        "diff-tree",
        "--root",
        "--no-commit-id",
        "-r",
        "-p",
        ...PATCH_OPTIONS,
        ...wsArgs,
        commit.sha,
        "--",
      ];
  args.push(`:(top,literal)${file.path}`);
  if (file.oldPath) args.push(`:(top,literal)${file.oldPath}`);
  const result = yield* runGitHistory(input.cwd, args);
  return { patch: result.stdout, truncated: result.stdoutTruncated };
});

export const readHistoryFileContents = Effect.fn("GitHistory.fileContents")(function* (
  input: GitHistoryFileContentsInput,
) {
  let oldSide: SideBlob = EMPTY_SIDE;
  let newSide: SideBlob = EMPTY_SIDE;

  if (input.stashRef !== undefined) {
    const stashSha = yield* resolveCommitSha(input.cwd, input.stashRef);
    const parentSha = yield* resolveCommitSha(input.cwd, `${input.stashRef}^1`);
    oldSide = yield* readBlobAtRevision(input.cwd, parentSha, input.oldPath ?? input.path);
    newSide = yield* readBlobAtRevision(input.cwd, stashSha, input.path);
    if (newSide.text === "" && !newSide.isBinary && !newSide.truncated) {
      const untrackedParent = yield* runGitHistory(
        input.cwd,
        ["rev-parse", "--verify", "--quiet", `${input.stashRef}^3^{commit}`],
        true,
      );
      if (untrackedParent.exitCode === 0) {
        newSide = yield* readBlobAtRevision(input.cwd, untrackedParent.stdout.trim(), input.path);
      }
    }
  } else if (input.workingTree === true) {
    const root = (yield* readGitHistory(input.cwd, ["rev-parse", "--show-toplevel"])).trim();
    const baseSha =
      input.revision !== undefined
        ? yield* resolveCommitSha(input.cwd, input.revision)
        : yield* runGitHistory(
            input.cwd,
            ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
            true,
          ).pipe(Effect.map((res) => (res.exitCode === 0 ? res.stdout.trim() : null)));
    oldSide =
      baseSha === null || input.status === "?"
        ? EMPTY_SIDE
        : yield* readBlobAtRevision(input.cwd, baseSha, input.oldPath ?? input.path);
    newSide = input.status === "D" ? EMPTY_SIDE : yield* readWorkingTreeDiskBlob(root, input.path);
  } else {
    if (!input.revision) return yield* new GitHistoryError({ reason: "invalidRevision" });
    const { commit, parent } = yield* comparison({
      cwd: input.cwd,
      revision: input.revision,
      ...(input.parent ? { parent: input.parent } : {}),
    });
    const { files } = yield* changes(input.cwd, commit.sha, parent);
    const file = files.find((candidate) => candidate.path === input.path);
    if (!file) return yield* new GitHistoryError({ reason: "invalidPath" });
    const resolvedOldPath = file.oldPath ?? input.oldPath ?? null;
    oldSide =
      parent === null || (file.status.startsWith("A") && resolvedOldPath === null)
        ? EMPTY_SIDE
        : yield* readBlobAtRevision(input.cwd, parent, resolvedOldPath ?? file.path);
    newSide = file.status.startsWith("D")
      ? EMPTY_SIDE
      : yield* readBlobAtRevision(input.cwd, commit.sha, file.path);
  }

  const isBinary = oldSide.isBinary || newSide.isBinary;
  const truncated = oldSide.truncated || newSide.truncated;
  return yield* decodeFileContents({
    oldContents: isBinary || truncated ? "" : oldSide.text,
    newContents: isBinary || truncated ? "" : newSide.text,
    isBinary,
    truncated,
  }).pipe(Effect.mapError(invalidOutput));
});
