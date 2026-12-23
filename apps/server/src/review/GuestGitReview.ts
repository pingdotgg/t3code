import { trimAsciiWhitespace } from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import {
  type ReviewBranchCommitsInput,
  type ReviewDiffFileContentsInput,
  type ReviewDiffPreviewInput,
  type ReviewDiffPreviewSource,
} from "@t3tools/contracts/review";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { guestGit } from "../vcs/GuestGitActions.ts";
import {
  REVIEW_BRANCH_COMMIT_LIMIT,
  REVIEW_BRANCH_COMMIT_MAX_OUTPUT_BYTES,
  REVIEW_DIFF_ARGS,
  REVIEW_DIFF_FILE_MAX_OUTPUT_BYTES,
  REVIEW_DIFF_PATCH_MAX_OUTPUT_BYTES,
  REVIEW_METADATA_MAX_OUTPUT_BYTES,
  REVIEW_UNTRACKED_MAX_FILES,
  OUTPUT_TRUNCATED_MARKER,
  parseReviewBranchCommits,
  parseReviewNumstat,
} from "../vcs/GitVcsDriverCore.ts";
import type { GuestGitRequest, GuestWorkspace } from "../workspace/ManagedGuestWorkspace.ts";

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const GUEST_FILE_READ_CHUNK = 256 * 1024;
const encodeDiffHashInput = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const GUEST_REVIEW_INDEX_SCRIPT = `set -eu
cd /workspace
index=$(git rev-parse --git-path index)
objects=$(git rev-parse --path-format=absolute --git-path objects)
scratch=$(mktemp -d /tmp/t3-guest-review.XXXXXXXX)
trap 'rm -rf -- "$scratch"' EXIT
mkdir "$scratch/objects"
export GIT_OBJECT_DIRECTORY="$scratch/objects"
export GIT_ALTERNATE_OBJECT_DIRECTORIES="$objects"
export GIT_INDEX_FILE="$scratch/index"
if [ -f "$index" ]; then
  cp -p -- "$index" "$GIT_INDEX_FILE"
  git -c core.splitIndex=false -c splitIndex.sharedIndexExpire=never update-index --no-split-index
else
  git read-tree --empty
fi
git -c core.sparseCheckout=false -c core.splitIndex=false --literal-pathspecs add \
  --intent-to-add --pathspec-from-file=- --pathspec-file-nul
git "$@"`;

function reviewError(cwd: string, detail: string, cause?: unknown) {
  return new GitCommandError({ operation: "GuestGitReview", command: "git", cwd, detail, cause });
}

const run = (
  workspace: GuestWorkspace,
  args: ReadonlyArray<string>,
  options: Omit<GuestGitRequest, "args"> & {
    readonly allowNonZeroExit?: boolean;
    readonly script?: string;
  } = {},
) =>
  guestGit(workspace, "GuestGitReview", {
    ...options,
    args: options.script === undefined ? ["-C", "/workspace", ...args] : args,
  });

const readOid = Effect.fn("GuestGitReview.readOid")(function* (
  workspace: GuestWorkspace,
  ref: string,
) {
  const result = yield* run(
    workspace,
    ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`],
    {
      allowNonZeroExit: true,
    },
  );
  const oid = result.stdout.trim();
  return result.code === 0 && OID.test(oid) ? oid : null;
});

const readCommit = Effect.fn("GuestGitReview.readCommit")(function* (
  workspace: GuestWorkspace,
  ref: string,
) {
  const sha = yield* readOid(workspace, ref);
  if (sha === null)
    return yield* reviewError(workspace.workspaceRoot, "The selected commit is unavailable.");
  const result = yield* run(workspace, ["rev-list", "--parents", "--max-count=1", sha]);
  const [observed, firstParent] = result.stdout.trim().split(" ");
  if (observed !== sha || (firstParent !== undefined && !OID.test(firstParent))) {
    return yield* reviewError(workspace.workspaceRoot, "Git returned invalid commit metadata.");
  }
  const parent =
    firstParent ??
    (yield* run(workspace, ["hash-object", "-t", "tree", "--stdin"], { stdin: "" })).stdout.trim();
  if (!OID.test(parent))
    return yield* reviewError(workspace.workspaceRoot, "Git returned an invalid parent tree.");
  return { sha, parent };
});

const comparison = Effect.fn("GuestGitReview.comparison")(function* (
  workspace: GuestWorkspace,
  explicitBase: string | undefined,
  knownMergeBase?: string,
) {
  const branch = trimAsciiWhitespace((yield* run(workspace, ["branch", "--show-current"])).stdout);
  if (knownMergeBase !== undefined) {
    return { branch, baseRef: explicitBase ?? null, mergeBase: knownMergeBase };
  }
  const configuredBase = (setting: string) =>
    run(workspace, ["config", "--get", `branch.${branch}.${setting}`], {
      allowNonZeroExit: true,
    }).pipe(Effect.map((result) => trimAsciiWhitespace(result.stdout)));
  let baseRef = explicitBase ?? null;
  if (baseRef === null && branch && (yield* readOid(workspace, "HEAD")) !== null) {
    const current = `refs/heads/${branch}`;
    const configuredRef = yield* configuredBase("t3-merge-base-ref");
    const configuredBranch = yield* configuredBase("t3-merge-base");
    const remotes = (yield* run(workspace, ["remote"])).stdout.trim().split("\n").filter(Boolean);
    const primaryRemote = remotes.includes("origin") ? "origin" : remotes[0];
    const remoteHead = primaryRemote
      ? (yield* run(workspace, ["symbolic-ref", "-q", `refs/remotes/${primaryRemote}/HEAD`], {
          allowNonZeroExit: true,
        })).stdout.trim()
      : "";
    const refs = [
      configuredRef,
      configuredBranch,
      remoteHead,
      ...(primaryRemote
        ? ["main", "master"].map((name) => `refs/remotes/${primaryRemote}/${name}`)
        : []),
      "refs/heads/main",
      "refs/heads/master",
    ];
    for (const candidate of new Set(refs)) {
      if (
        candidate &&
        candidate !== current &&
        candidate !== branch &&
        (yield* readOid(workspace, candidate)) !== null
      ) {
        baseRef = candidate;
        break;
      }
    }
  }
  if (baseRef === null) return { branch, baseRef, mergeBase: "HEAD" };
  const result = yield* run(workspace, ["merge-base", "--end-of-options", baseRef, "HEAD"], {
    allowNonZeroExit: true,
  });
  const mergeBase = result.stdout.trim();
  if (result.code !== 0 || !OID.test(mergeBase)) {
    return yield* reviewError(
      workspace.workspaceRoot,
      "Could not find a common commit with the comparison base.",
    );
  }
  return { branch, baseRef, mergeBase };
});

export const guestReviewBranchCommits = Effect.fn("guestReviewBranchCommits")(function* (
  workspace: GuestWorkspace,
  input: ReviewBranchCommitsInput,
) {
  if ((yield* readOid(workspace, "HEAD")) === null) return { commits: [], truncated: false };
  const { mergeBase } = yield* comparison(workspace, input.baseRef);
  const result = yield* run(
    workspace,
    [
      "log",
      "-z",
      "--no-notes",
      "--no-show-signature",
      "--format=%H%x00%s%x00%cI",
      `--max-count=${REVIEW_BRANCH_COMMIT_LIMIT + 1}`,
      `${mergeBase}..HEAD`,
    ],
    { maxOutputBytes: REVIEW_BRANCH_COMMIT_MAX_OUTPUT_BYTES, outputMode: "truncate" },
  );
  const parsed = parseReviewBranchCommits(result);
  return "error" in parsed ? yield* reviewError(input.cwd, parsed.error) : parsed;
});

export const guestReviewDiffPreview = Effect.fn("guestReviewDiffPreview")(function* (
  workspace: GuestWorkspace,
  input: ReviewDiffPreviewInput,
) {
  const digest = yield* Digest.Digest;
  if (input.file && input.sourceKind && input.file.sourceKind !== input.sourceKind) {
    return yield* reviewError(input.cwd, "Review source selectors must agree.");
  }
  const kind = input.file?.sourceKind ?? input.sourceKind;
  const pathArgs = input.file
    ? [input.file.path, input.file.previousPath]
        .filter((path) => path !== null)
        .map((path) => `:(top,literal)${path}`)
    : [];
  const diff = [
    "-c",
    "diff.relative=false",
    ...REVIEW_DIFF_ARGS,
    ...(input.ignoreWhitespace ? ["--ignore-all-space"] : []),
  ];
  let tempIndex: { script: string; stdin: string } | undefined;
  let incomplete = input.trackedOnly === true;
  const readSource = Effect.fn("GuestGitReview.readSource")(function* (
    source: Omit<ReviewDiffPreviewSource, "diff" | "diffHash" | "files" | "truncated">,
    revisions: ReadonlyArray<string>,
  ) {
    const stat = yield* run(
      workspace,
      [...diff, "--raw", "--numstat", "-z", ...revisions, "--", ...pathArgs],
      {
        ...tempIndex,
        maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES,
      },
    );
    const files = parseReviewNumstat(stat.stdout);
    const deferred =
      input.metadataOnly === true &&
      input.file === undefined &&
      (!incomplete || input.trackedOnly === true);
    const patch =
      deferred || files.length === 0
        ? null
        : yield* run(workspace, [...diff, "--patch", ...revisions, "--", ...pathArgs], {
            ...tempIndex,
            outputMode: "truncate",
            maxOutputBytes: input.file
              ? REVIEW_DIFF_FILE_MAX_OUTPUT_BYTES
              : REVIEW_DIFF_PATCH_MAX_OUTPUT_BYTES,
          });
    const contents = patch?.stdoutTruncated
      ? `${patch.stdout}${OUTPUT_TRUNCATED_MARKER}`
      : (patch?.stdout ?? "");
    const encoded = yield* encodeDiffHashInput([contents, files]).pipe(
      Effect.mapError((cause) =>
        reviewError(input.cwd, "Could not encode the diff for hashing.", cause),
      ),
    );
    const diffHash = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(encoded));
    return {
      ...source,
      files,
      diff: contents,
      diffHash,
      truncated: patch?.stdoutTruncated === true || (incomplete && !input.trackedOnly),
      ...(deferred ? { patchesDeferred: true } : {}),
    } satisfies ReviewDiffPreviewSource;
  });

  if (kind === "commit" || input.commitSha !== undefined) {
    if (!input.commitSha || (kind !== undefined && kind !== "commit")) {
      return yield* reviewError(input.cwd, "Select a commit to use this comparison.");
    }
    const { sha, parent } = yield* readCommit(workspace, input.commitSha);
    const subject = (yield* run(
      workspace,
      ["show", "-s", "--no-notes", "--no-show-signature", "--format=%s", sha],
      { maxOutputBytes: 8192, outputMode: "truncate" },
    )).stdout
      .split("\n")[0]
      ?.trim();
    const source = yield* readSource(
      {
        id: sha,
        kind: "commit",
        title: `Commit ${sha.slice(0, 7)}`,
        ...(subject ? { commitSubject: subject } : {}),
        baseRef: parent,
        headRef: sha,
      },
      [parent, sha],
    );
    return { cwd: input.cwd, generatedAt: yield* DateTime.now, sources: [source] };
  }

  if (!input.trackedOnly) {
    const untracked = yield* run(
      workspace,
      ["ls-files", "--others", "--exclude-standard", "-z", "--", ...pathArgs],
      { outputMode: "truncate" },
    );
    const paths = untracked.stdout.split("\0").filter(Boolean);
    incomplete =
      untracked.stdoutTruncated ||
      paths.length > REVIEW_UNTRACKED_MAX_FILES ||
      (paths.length > 0 && workspace.gitScript === undefined);
    if (!incomplete && paths.length > 0)
      tempIndex = { script: GUEST_REVIEW_INDEX_SCRIPT, stdin: untracked.stdout };
  }
  const head =
    (yield* readOid(workspace, "HEAD")) ??
    (yield* run(workspace, ["hash-object", "-t", "tree", "--stdin"], { stdin: "" })).stdout.trim();
  if (!OID.test(head))
    return yield* reviewError(input.cwd, "Git returned an invalid comparison tree.");
  const sources: Array<ReviewDiffPreviewSource> = [];
  if (kind !== "branch-range") {
    sources.push(
      yield* readSource(
        {
          id: "working-tree",
          kind: "working-tree",
          title: "Uncommitted",
          baseRef: "HEAD",
          headRef: null,
        },
        [head],
      ),
    );
  }
  if (kind !== "working-tree") {
    const { branch, baseRef, mergeBase } = yield* comparison(
      workspace,
      input.baseRef,
      input.file?.sourceKind === "branch-range" ? input.mergeBase : undefined,
    );
    sources.push(
      yield* readSource(
        {
          id: "branch-range",
          kind: "branch-range",
          title: baseRef ? `Changes vs ${baseRef}` : "Changes",
          baseRef,
          headRef: branch || "HEAD",
          mergeBase,
        },
        [mergeBase === "HEAD" ? head : mergeBase],
      ),
    );
  }
  return {
    cwd: input.cwd,
    generatedAt: yield* DateTime.now,
    sources,
    ...(incomplete ? { incomplete: true } : {}),
  };
});

const readGuestReviewFile = Effect.fn("GuestGitReview.readFile")(function* (
  workspace: GuestWorkspace,
  path: string,
) {
  if (
    path.startsWith("/") ||
    path.includes("\0") ||
    path.split("/").some((part) => part === "..")
  ) {
    return yield* reviewError(
      workspace.workspaceRoot,
      "Diff file is outside the managed guest workspace.",
    );
  }
  const chunks: Array<Buffer> = [];
  let offset = 0;
  let expectedSize: number | undefined;
  while (true) {
    const reply = yield* workspace
      .fileOp({ op: "read", path, offset, max_bytes: GUEST_FILE_READ_CHUNK })
      .pipe(
        Effect.mapError((cause) =>
          reviewError(workspace.workspaceRoot, "Could not read the guest diff file.", cause),
        ),
      );
    if (
      reply.outcome !== "content" ||
      reply.offset !== offset ||
      reply.total_size > REVIEW_DIFF_FILE_MAX_OUTPUT_BYTES ||
      (expectedSize !== undefined && expectedSize !== reply.total_size)
    ) {
      return yield* reviewError(
        workspace.workspaceRoot,
        "The guest diff file is missing, too large, or changed.",
      );
    }
    expectedSize = reply.total_size;
    const bytes = Buffer.from(reply.data, "base64");
    if (
      bytes.toString("base64") !== reply.data ||
      bytes.includes(0) ||
      bytes.length > GUEST_FILE_READ_CHUNK ||
      offset + bytes.length > expectedSize ||
      (!reply.eof && bytes.length === 0)
    ) {
      return yield* reviewError(
        workspace.workspaceRoot,
        "The guest diff file could not be read as text.",
      );
    }
    chunks.push(bytes);
    offset += bytes.length;
    if (reply.eof) break;
  }
  if (offset !== expectedSize)
    return yield* reviewError(workspace.workspaceRoot, "The guest diff file changed.");
  return yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
    catch: () => reviewError(workspace.workspaceRoot, "The guest diff file is not valid UTF-8."),
  });
});

export const guestReviewDiffFileContents = Effect.fn("guestReviewDiffFileContents")(function* (
  workspace: GuestWorkspace,
  input: ReviewDiffFileContentsInput,
) {
  const readRevision = (revision: string, path: string) =>
    run(workspace, ["cat-file", "blob", "--", `${revision}:${path}`], {
      maxOutputBytes: REVIEW_DIFF_FILE_MAX_OUTPUT_BYTES,
    }).pipe(
      Effect.flatMap((result) =>
        result.stdout.includes("\0")
          ? Effect.fail(reviewError(input.cwd, "Cannot expand a binary Git object."))
          : Effect.succeed(result.stdout),
      ),
    );
  let base = input.baseRef ?? "HEAD";
  let tip: string | null = null;
  if (input.sourceKind === "commit") {
    if (!input.headRef) return yield* reviewError(input.cwd, "The selected commit is unavailable.");
    const commit = yield* readCommit(workspace, input.headRef);
    if (commit.parent !== input.baseRef)
      return yield* reviewError(input.cwd, "The comparison changed. Refresh the diff.");
    base = commit.parent;
    tip = commit.sha;
  } else if (input.sourceKind === "branch-range") {
    base = (yield* comparison(workspace, input.baseRef ?? undefined)).mergeBase;
  }
  const [oldContents, newContents] = yield* Effect.all(
    [
      input.changeType === "new" ? Effect.succeed("") : readRevision(base, input.oldPath),
      input.changeType === "deleted"
        ? Effect.succeed("")
        : tip === null
          ? readGuestReviewFile(workspace, input.newPath)
          : readRevision(tip, input.newPath),
    ],
    { concurrency: 2 },
  );
  return { oldContents, newContents };
});
