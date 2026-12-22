// oxlint-disable effecttsgo/node-builtin-import -- the index swap holds Git's lock, so it runs synchronously
import * as NodeFS from "node:fs";

import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  GitCommandError,
  type GitCommandFailureReason,
  T3_PROJECT_FILE_NAME,
  type ReviewBranchCommitsInput,
  type ReviewDiffChangeType,
  type ReviewDiffFileContentsInput,
  type ReviewDiffFileInput,
  type ReviewDiffPreviewInput,
  type ReviewDiffFileStat,
  type ReviewDiffPreviewSource,
  trimAsciiWhitespace,
  type VcsCreateWorktreeInput,
  type VcsRef,
  type WorktreeFetchProgress,
} from "@t3tools/contracts";
import {
  dedupeRemoteBranchesWithLocalMatches,
  isMainOrMasterBranch,
  refSearchMatches,
  resolveAutoFeatureBranchName,
} from "@t3tools/shared/git";
import { privatePullRequestPushConfigKey } from "@t3tools/source-control-core/server/SourceControlProvider";
import { createLegacyTextEncodingDetector } from "@t3tools/shared/filePreview";
import { RAISE_OOM_SCORE_LINE } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { unquoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import { compactTraceAttributes, routineSpan } from "@t3tools/shared/observability";
import { decodeJsonResult } from "@t3tools/shared/schemaJson";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import { resolveProjectFileBackedSetting } from "@t3tools/shared/projectSettings";
import { gitCommandDuration, gitCommandsTotal, withMetrics } from "../observability/Metrics.ts";
import { collapseBinaryFormatPatches, isBinaryFormat } from "./binaryFormatDiff.ts";
import { branchNameFromHeadRef } from "./gitRefs.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import { removeEmptyDirectory, type RemoveEmptyDirectoryError } from "./removeEmptyDirectory.ts";
import { VcsAutomaticFetchInterval } from "./VcsAutomaticFetchInterval.ts";
import {
  gitConfigEnv,
  serverGitConfigEnv,
  unsetInheritedRepositoryEnv,
  WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
} from "./VcsProcess.ts";
import { worktreeStartShaConfigKey } from "./worktreeBranchConfig.ts";
import { makeWorktreeCheckoutCache } from "./worktreeCheckoutCache.ts";
import { removeLinkedWorktree, WORKTREE_REMOVE_TIMEOUT_MS } from "./worktreeRemoval.ts";
import { resolveWorktreesDirectory } from "../worktreesDirectory.ts";
import {
  withGitWorktreeRegistrationLeases,
  withWorkspaceLease,
} from "../workspace/workspaceLease.ts";
import {
  parseRemoteNames,
  parseRemoteNamesInGitOrder,
  parseRemoteRefWithRemoteNames,
} from "../git/remoteRefs.ts";
import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";

const DEFAULT_TIMEOUT_MS = 30_000;
/** T3's record of the branch, named as on the host, that a branch was cut from. */
const branchBaseConfigKey = (branch: string) => `branch.${branch}.t3-merge-base`;
/**
 * Where T3 kept that record before it had a key of its own, for every host alike: the GitHub
 * CLI's key, which branches cut before then still carry instead.
 */
const legacyBranchBaseConfigKey = (branch: string) => `branch.${branch}.gh-merge-base`;
// Differently named upstreams are bases, not publish targets; pushing HEAD there would write features to shared branches.
const isAliasOfUpstreamHead = (branch: string, upstreamBranch: string, upstreamRef: string) =>
  branch === upstreamBranch ||
  (branch.endsWith(`/${upstreamBranch}`) && upstreamRef.endsWith(`/${branch}`));
export const isPrivatePullRequestWorktreeBranchName = (branch: string) =>
  /^t3code[/-]private-pr-/iu.test(branch);
export const directPullRequestUpstreamConfigKey = (branch: string) =>
  `branch.${branch}.t3-pr-push-upstream`;
const gitProcesses = Semaphore.makeUnsafe(8);
const backgroundGitProcesses = Semaphore.makeUnsafe(2);
// Background/routine work (polling, cleanup, identity resolution) must not crowd out interactive Git calls.
const routineGitProcesses = Semaphore.makeUnsafe(4);
// The fetch before `git worktree add` downloads everything the remote gained since
// the last fetch; on busy repositories that alone outlasts the 30s default.
const FETCH_REMOTE_TIMEOUT_MS = Duration.toMillis(Duration.minutes(5));
const WORKTREE_INDEX_REFRESH_TIMEOUT_MS = Duration.toMillis(Duration.minutes(5));
const DEFAULT_MAX_OUTPUT_BYTES = 1_000_000;
const REF_SNAPSHOT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const OUTPUT_TRUNCATED_MARKER = "\n\n[truncated]";
// `git worktree add` creates this file of a new worktree and fills it a moment later. Another
// `git worktree add` that reads it in between stops before it makes anything or runs a hook.
const STOPPED_AT_UNFINISHED_WORKTREE =
  /^(?:Preparing worktree [^\n]*\n)?fatal: failed to read (?:[^\n]*\/)?worktrees\/[^/\n]+\/commondir: [^\n]*\n?$/;
const PREPARED_COMMIT_PATCH_MAX_OUTPUT_BYTES = 49_000;
const RANGE_COMMIT_SUMMARY_MAX_OUTPUT_BYTES = 19_000;
const RANGE_DIFF_SUMMARY_MAX_OUTPUT_BYTES = 19_000;
const RANGE_DIFF_PATCH_MAX_OUTPUT_BYTES = 59_000;
const REVIEW_DIFF_PATCH_MAX_OUTPUT_BYTES = 120_000;
const REVIEW_METADATA_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
// Temporary-index git add scales poorly (50k files took ~30 s); report incomplete totals above this cap.
const REVIEW_UNTRACKED_MAX_FILES = 5_000;
const REVIEW_TRACKED_PREVIEW_CAPACITY = 16;
const REVIEW_TRACKED_PREVIEW_TTL_MS = 30_000;
// git diff reads every untracked byte (~5 ms/MB), so larger untracked input stays out of the review index.
const REVIEW_UNTRACKED_MAX_BYTES = 256 * 1024 * 1024;
// The listing walks the whole untracked tree before the cap applies, so a folder whose listing
// failed (too many files, output limit, timeout) is not listed again on every status poll.
const UNTRACKED_TOTALS_RETRY_MIN_MS = 60_000;
const UNTRACKED_TOTALS_RETRY_MAX_MS = 30 * 60_000;
const REVIEW_DIFF_FILE_MAX_OUTPUT_BYTES = 1024 * 1024;
const REVIEW_FILE_FINGERPRINT_MAX_BYTES = 128 * 1024;
const REVIEW_FILE_FINGERPRINT_TOTAL_BYTES = 1024 * 1024;
const REVIEW_FILE_FINGERPRINT_READ_CHUNK_BYTES = 32 * 1024;
const ZERO_GIT_OID_PATTERN = /^0+$/;
// Git's ident clean step (convert.c ident_to_git): `$Id:` up to the next `$` on the same line.
const GIT_IDENT_KEYWORD = /\$Id:[^$\n]*\$/g;
const REVIEW_BRANCH_COMMIT_LIMIT = 100;
const REVIEW_BRANCH_SUBJECT_LIMIT = 300;
const reviewSubjectGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
// Cut between grapheme clusters so a flag, joined emoji, or accented letter stays whole.
const truncateReviewSubject = (subject: string) => {
  if (subject.length <= REVIEW_BRANCH_SUBJECT_LIMIT) return subject;
  let end = 0;
  for (const { segment } of reviewSubjectGraphemes.segment(subject)) {
    if (end + segment.length > REVIEW_BRANCH_SUBJECT_LIMIT) break;
    end += segment.length;
  }
  return subject.slice(0, end);
};
const REVIEW_BRANCH_COMMIT_MAX_OUTPUT_BYTES = 128 * 1024;
// Client patch parsers require a/ and b/ prefixes; override user diff prefix settings.
export const PATCH_RENDER_PREFIX_ARGS = ["--src-prefix=a/", "--dst-prefix=b/"] as const;
// Client patch parsers drop blank context lines under diff.suppressBlankEmpty and summaries under diff.submodule.
const REVIEW_DIFF_ARGS = [
  ...WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
  "-c",
  "diff.suppressBlankEmpty=false",
  "diff",
  "--find-renames",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--submodule=short",
  ...PATCH_RENDER_PREFIX_ARGS,
];
const STATUS_UPSTREAM_REFRESH_INTERVAL = Duration.seconds(15);
const STATUS_UPSTREAM_REFRESH_TIMEOUT = Duration.seconds(5);
const PUSH_HOOKS_START_TIMEOUT = Duration.seconds(10);
const STATUS_UPSTREAM_FETCH_TIMEOUT = Duration.minutes(5);
// Asking the remote for its HEAD is one more round trip, and default branches rarely change,
// so the background poll checks it infrequently while explicit fetches still always check.
const REMOTE_HEAD_REFRESH_INTERVAL = Duration.hours(6);
const FETCHED_OBJECTS_REPACK_INTERVAL = Duration.hours(1);
// As long as Git itself waits after a failed `gc --auto` (`gc.logExpiry`).
const FETCHED_OBJECTS_REPACK_FAILURE_COOLDOWN = Duration.days(1);
const FETCHED_OBJECTS_REPACK_TIMEOUT = Duration.minutes(5);
// Git's defaults for `gc.autoPackLimit` and `gc.auto`.
const FETCHED_OBJECTS_PACK_LIMIT = 50;
const FETCHED_OBJECTS_LOOSE_LIMIT = 6_700;

const STATUS_UPSTREAM_REFRESH_FAILURE_BASE_COOLDOWN = Duration.seconds(30);
const STATUS_UPSTREAM_REFRESH_FAILURE_MAX_COOLDOWN = Duration.minutes(15);
const STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY = 2_048;
const REPOSITORY_PATHS_CACHE_CAPACITY = 2_048;
const REPOSITORY_PATHS_CACHE_TTL = Duration.minutes(10);
const REPOSITORY_PATHS_REFRESH_COALESCE_TTL = Duration.seconds(5);
const NON_REPOSITORY_PATHS_CACHE_TTL = Duration.seconds(1);
const LIST_REFS_SNAPSHOT_CACHE_CAPACITY = 64;
const LIST_REFS_SNAPSHOT_CACHE_TTL = Duration.minutes(2);
const LIST_REFS_REFRESH_COALESCE_TTL = Duration.seconds(5);
const LIST_REFS_REFRESH_FAILURE_COOLDOWN = Duration.seconds(30);
const STATUS_DEFAULT_BRANCH_CACHE_TTL = Duration.minutes(5);
const STATUS_ORIGIN_EXISTS_CACHE_TTL = Duration.minutes(5);
const BASE_BRANCH_CACHE_TTL = Duration.minutes(5);
const STATUS_UPSTREAM_REFRESH_ENV = Object.freeze({
  GCM_INTERACTIVE: "never",
  GIT_ASKPASS: "",
  GIT_TERMINAL_PROMPT: "0",
  SSH_ASKPASS: "",
  SSH_ASKPASS_REQUIRE: "never",
} satisfies NodeJS.ProcessEnv);
const DEFAULT_BASE_BRANCH_CANDIDATES = ["main", "master"] as const;
const GIT_LIST_BRANCHES_DEFAULT_LIMIT = 100;
const NON_REPOSITORY_STATUS_DETAILS = Object.freeze<GitVcsDriver.GitStatusDetails>({
  isRepo: false,
  hasOriginRemote: false,
  isDefaultBranch: false,
  branch: null,
  upstreamRef: null,
  hasWorkingTreeChanges: false,
  workingTree: { files: [], insertions: 0, deletions: 0 },
  hasUpstream: false,
  aheadCount: 0,
  behindCount: 0,
  aheadOfDefaultCount: 0,
});
const NON_REPOSITORY_REMOTE_STATUS_DETAILS = Object.freeze<GitVcsDriver.GitRemoteStatusDetails>({
  isRepo: false,
  hasPrimaryRemote: false,
  defaultBranch: null,
  isDefaultBranch: false,
  branch: null,
  upstreamRef: null,
  hasUpstream: false,
  aheadCount: 0,
  behindCount: 0,
  aheadOfDefaultCount: 0,
});

type TraceTailState = {
  processedChars: number;
  remainder: string;
};

class StatusRemoteRefreshCacheKey extends Data.Class<{
  gitCommonDir: string;
  remoteName: string;
}> {}

function statusUpstreamRefreshFailureCooldown(consecutiveFailures: number): Duration.Duration {
  const exponent = Math.max(0, consecutiveFailures - 1);
  const cooldownMs =
    Duration.toMillis(STATUS_UPSTREAM_REFRESH_FAILURE_BASE_COOLDOWN) * Math.pow(2, exponent);
  return Duration.min(Duration.millis(cooldownMs), STATUS_UPSTREAM_REFRESH_FAILURE_MAX_COOLDOWN);
}

class BaseBranchCacheKey extends Data.Class<{
  cwd: string;
  refName: string;
  allowRemoteOfCurrent: boolean;
}> {}

class GitRefsSnapshotCacheKey extends Data.Class<{
  gitCommonDir: string;
  epoch: number;
}> {}

class GitRefsRefreshCacheKey extends Data.Class<{
  gitCommonDir: string;
  generation: number;
}> {}

interface GitRepositoryPaths {
  readonly gitCommonDir: string;
  readonly worktreeRoot: string | null;
  readonly isAtRepositoryRoot: boolean | undefined;
}

interface GitRefsSnapshot {
  readonly defaultBranch: string | null;
  readonly localBranches: ReadonlyArray<VcsRef>;
  readonly remoteBranches: ReadonlyArray<{ readonly ref: VcsRef; readonly lastCommit: number }>;
  readonly hasPrimaryRemote: boolean;
  readonly mergedRemoteBranches: Effect.Effect<ReadonlySet<string>, GitCommandError>;
  readonly worktreeStamp: string | null;
}

interface ExecuteGitOptions {
  stdin?: string | Uint8Array | undefined;
  timeoutMs?: number | null | undefined;
  allowNonZeroExit?: boolean | undefined;
  fallbackErrorDetail?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  maxOutputBytes?: number | undefined;
  appendTruncationMarker?: boolean | undefined;
  keepLineCallbacksAfterTruncation?: boolean | undefined;
  stopAtOutputLimit?: boolean | undefined;
  progress?: GitVcsDriver.ExecuteGitProgress | undefined;
  writesSharedConfig?: boolean | undefined;
  pushes?: boolean | undefined;
  routine?: boolean | undefined;
  raisesOomScore?: boolean | undefined;
  // Runs once more when it failed and printed only this. For a failure that changed nothing.
  runsAgainAfter?: RegExp | undefined;
}

function parseBranchAb(value: string): { ahead: number; behind: number } {
  const match = value.match(/^\+(\d+)\s+-(\d+)$/);
  if (!match) return { ahead: 0, behind: 0 };
  return {
    ahead: Number(match[1] ?? "0"),
    behind: Number(match[2] ?? "0"),
  };
}

function rawChangeType(status: string): ReviewDiffChangeType {
  switch (status[0]) {
    case "A":
    case "C":
      return "new";
    case "D":
      return "deleted";
    case "R":
      return status === "R100" ? "rename-pure" : "rename-changed";
    default:
      return "change";
  }
}

interface ParsedReviewRawMeta {
  readonly oldMode: string;
  readonly newMode: string;
  readonly oldOid: string;
  readonly newOid: string;
  readonly status: string;
}

interface ParsedReviewNumstat {
  readonly files: ReviewDiffFileStat[];
  readonly rawByPath: ReadonlyMap<string, ParsedReviewRawMeta>;
  // Paths numstat counts as binary (`-` for both counts).
  readonly binaryPaths: ReadonlySet<string>;
}

// Parses `--numstat -z`, optionally preceded by `--raw` records that carry change type and blob OIDs.
function parseReviewNumstatWithMeta(stdout: string): ParsedReviewNumstat {
  const fields = stdout.split("\0");
  const changeTypes = new Map<string, ReviewDiffChangeType>();
  const rawByPath = new Map<string, ParsedReviewRawMeta>();
  const binaryPaths = new Set<string>();
  const files: ReviewDiffFileStat[] = [];
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index]!;
    if (field.startsWith(":")) {
      const parts = field.slice(1).split(" ");
      const status = parts[parts.length - 1] ?? "";
      if (/^[RC]/.test(status)) index++;
      const filePath = fields[++index]!;
      changeTypes.set(filePath, rawChangeType(status));
      if (parts.length >= 5) {
        rawByPath.set(filePath, {
          oldMode: parts[0]!,
          newMode: parts[1]!,
          oldOid: parts[2]!,
          newOid: parts[3]!,
          status,
        });
      }
      continue;
    }
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(field);
    if (!match) continue;
    const previousPath = match[3] === "" ? fields[++index]! : null;
    const filePath = previousPath !== null ? fields[++index]! : match[3]!;
    const changeType = changeTypes.get(filePath);
    const meta = rawByPath.get(filePath);
    // A symlink's content is its target path, whatever its name says.
    const symlink =
      meta !== undefined &&
      [meta.oldMode, meta.newMode].every((mode) => mode === "120000" || mode === "000000");
    const binary = match[1] === "-" || (!symlink && isBinaryFormat(filePath));
    if (binary) binaryPaths.add(filePath);
    files.push({
      path: filePath,
      previousPath,
      ...(changeType === undefined ? {} : { changeType }),
      additions: binary ? 0 : Number(match[1]),
      deletions: binary ? 0 : Number(match[2]),
    });
  }
  return { files, rawByPath, binaryPaths };
}

function diffAppendedReviewFiles(
  trackedFiles: ReadonlyArray<ReviewDiffFileStat>,
  completeFiles: ReadonlyArray<ReviewDiffFileStat>,
): ReadonlyArray<ReviewDiffFileStat> | null {
  const fileKey = (file: ReviewDiffFileStat) =>
    JSON.stringify([
      file.path,
      file.previousPath,
      file.changeType ?? null,
      file.additions,
      file.deletions,
      file.fingerprint ?? null,
    ]);
  const completeKeys = new Set(completeFiles.map(fileKey));
  for (const file of trackedFiles) {
    if (!completeKeys.has(fileKey(file))) return null;
  }
  const trackedKeys = new Set(trackedFiles.map(fileKey));
  const added = completeFiles.filter((file) => !trackedKeys.has(fileKey(file)));
  if (added.length + trackedFiles.length !== completeFiles.length) return null;
  return added;
}

// Space-separated fields precede the path in each porcelain v2 record type. The path itself
// may contain spaces, so it is everything after them.
const PORCELAIN_V2_FIELDS_BEFORE_PATH: Record<string, number> = {
  "1": 8,
  "2": 9,
  u: 10,
  "?": 1,
  "!": 1,
};

// Groups `ls-files --stage -z` records by path, keeping each NUL-terminated `--index-info` line.
function indexEntriesByPath(stdout: string): Map<string, string> {
  const entries = new Map<string, string>();
  for (const record of stdout.split("\0")) {
    const tab = record.indexOf("\t");
    if (tab === -1) continue;
    const file = record.slice(tab + 1);
    entries.set(file, `${entries.get(file) ?? ""}${record}\0`);
  }
  return entries;
}

// Use a byte-preserving string so a newline rewrite never recodes non-UTF-8 text.
function crlfToLfBlobObject(bytes: Uint8Array): Uint8Array {
  const lf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    .toString("latin1")
    .replaceAll("\r\n", "\n");
  return Buffer.from("blob " + lf.length + "\0" + lf, "latin1");
}

// The patch of each file. Git prints a type change, such as a file that became a symlink, as a
// deletion and a creation under the same header line.
function splitReviewPatch(patch: string): string[] {
  const sections: string[] = [];
  let previousHeader: string | undefined;
  for (let start = 0; start < patch.length;) {
    const next = patch.indexOf("\ndiff --git ", start);
    const end = next === -1 ? patch.length : next + 1;
    const section = patch.slice(start, end);
    // With its newline, so that a header cut by the output limit never equals the one before.
    const header = section.slice(0, section.indexOf("\n") + 1);
    if (header === previousHeader) sections[sections.length - 1] += section;
    else sections.push(section);
    previousHeader = header;
    start = end;
  }
  return sections;
}

// Whether the header of a patch section names exactly this file. Without a rename the a/ and b/
// tokens have equal length, even with spaces or C quoting.
function reviewSectionNamesFile(section: string, file: ReviewDiffFileStat): boolean {
  const rename =
    /^.*\n(?:(?:old|new) mode \d+\n)*similarity index \d+%\nrename from (.*)\nrename to (.*)\n/.exec(
      section,
    );
  if (rename !== null || file.previousPath !== null) {
    return (
      rename !== null &&
      unquoteGitPatchPath(rename[1]!) === file.previousPath &&
      unquoteGitPatchPath(rename[2]!) === file.path
    );
  }
  const header = section.slice("diff --git ".length, section.indexOf("\n"));
  const middle = Math.floor(header.length / 2);
  return (
    header[middle] === " " &&
    unquoteGitPatchPath(header.slice(0, middle)) === `a/${file.path}` &&
    unquoteGitPatchPath(header.slice(middle + 1)) === `b/${file.path}`
  );
}

function parsePorcelainPath(record: string): string | null {
  const fieldsBeforePath = PORCELAIN_V2_FIELDS_BEFORE_PATH[record[0] ?? ""];
  if (fieldsBeforePath === undefined) return null;
  const filePath = record.split(" ").slice(fieldsBeforePath).join(" ");
  return filePath.length > 0 ? filePath : null;
}

function filterBranchesForListQuery(
  refs: ReadonlyArray<VcsRef>,
  query?: string,
): ReadonlyArray<VcsRef> {
  if (!query) {
    return refs;
  }

  return refs.filter((refName) => refSearchMatches(refName.name, query));
}

function paginateBranches(input: {
  refs: ReadonlyArray<VcsRef>;
  cursor?: number | undefined;
  limit?: number | undefined;
}): {
  refs: ReadonlyArray<VcsRef>;
  nextCursor: number | null;
  totalCount: number;
} {
  const cursor = input.cursor ?? 0;
  const limit = input.limit ?? GIT_LIST_BRANCHES_DEFAULT_LIMIT;
  const totalCount = input.refs.length;
  const refs = input.refs.slice(cursor, cursor + limit);
  const nextCursor = cursor + refs.length < totalCount ? cursor + refs.length : null;

  return {
    refs,
    nextCursor,
    totalCount,
  };
}

function parseWorktreeBranchPaths(stdout: string): ReadonlyMap<string, string> {
  const worktreePaths = new Map<string, string>();
  let currentPath: string | null = null;
  let currentBranch: string | null = null;
  let currentPrunable = false;

  const flush = () => {
    if (currentPath !== null && currentBranch !== null && !currentPrunable) {
      worktreePaths.set(currentBranch, currentPath);
    }
    currentPath = null;
    currentBranch = null;
    currentPrunable = false;
  };

  for (const field of stdout.split("\0")) {
    if (field === "") {
      flush();
    } else if (field.startsWith("worktree ")) {
      currentPath = field.slice("worktree ".length);
    } else if (field.startsWith("branch refs/heads/")) {
      currentBranch = field.slice("branch refs/heads/".length);
    } else if (field === "prunable" || field.startsWith("prunable ")) {
      currentPrunable = true;
    }
  }
  flush();

  return worktreePaths;
}

function splitNullSeparatedPaths(input: string, truncated: boolean): string[] {
  const parts = input.split("\0");
  if (parts.length === 0) return [];

  if (truncated && parts[parts.length - 1]?.length) {
    parts.pop();
  }

  return parts.filter((value) => value.length > 0);
}

// Parses "git version 2.24.3 (Apple Git-128)" or "git version 2.45.1.windows.1".
export const gitVersionAtLeast = (versionOutput: string, minor: number): boolean => {
  const match = /^git version (\d+)\.(\d+)/.exec(versionOutput);
  if (match === null) return false;
  const major = Number(match[1]);
  return major > 2 || (major === 2 && Number(match[2]) >= minor);
};

function commitPathspecs(filePaths: readonly string[], fromStdin: boolean) {
  // Status paths are repository-relative, while cwd can be a subdirectory.
  const pathspecs = filePaths.map((file) => `:(top,literal)${file}`);
  return fromStdin
    ? {
        args: ["--pathspec-from-file=-", "--pathspec-file-nul"],
        stdin: `${pathspecs.join("\0")}\0`,
      }
    : { args: ["--", ...pathspecs], stdin: undefined };
}

function* gitPathParents(file: string) {
  for (let slash = file.lastIndexOf("/"); slash > 0; slash = file.lastIndexOf("/", slash - 1)) {
    yield file.slice(0, slash);
  }
}

export function splitNullSeparatedGitStdoutPaths(
  result: Pick<GitVcsDriver.ExecuteGitResult, "stdout" | "stdoutTruncated">,
): string[] {
  return splitNullSeparatedPaths(result.stdout, result.stdoutTruncated);
}

// Checkout/worktree add parse leading dashes as options; pre-2.44 Git cannot guard with --end-of-options.
// A lone - still means previous checkout.
const refuseOptionLikeRefName = (operation: string, cwd: string, refName: string | undefined) =>
  refName !== undefined && refName !== "-" && refName.startsWith("-")
    ? Effect.fail(
        new GitCommandError({
          operation,
          command: "git",
          cwd,
          detail: "Ref names cannot start with '-'.",
        }),
      )
    : Effect.void;

function sanitizeRemoteName(value: string): string {
  const sanitized = value
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return sanitized.length > 0 ? sanitized : "fork";
}

function parseRemoteFetchUrls(stdout: string): Map<string, string> {
  const remotes = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    // Git uses a tab before the URL and one space before the direction; both can occur in URLs.
    // Partial clones append the promisor filter, e.g. `(fetch) [blob:none]`.
    const match = /^([^\t]+)\t(.+) \((fetch|push)\)(?:\s+\[[^\]]+\])?$/.exec(line);
    if (!match) continue;
    const [, remoteName = "", remoteUrl = "", direction = ""] = match;
    if (direction !== "fetch" || remoteName.length === 0 || remoteUrl.length === 0) {
      continue;
    }
    remotes.set(remoteName, remoteUrl);
  }
  return remotes;
}

function parseUpstreamRefWithRemoteNames(
  upstreamRef: string,
  remoteNames: ReadonlyArray<string>,
): { upstreamRef: string; remoteName: string; branchName: string } | null {
  const parsed = parseRemoteRefWithRemoteNames(upstreamRef, remoteNames);
  if (!parsed) {
    return null;
  }

  return {
    upstreamRef,
    remoteName: parsed.remoteName,
    branchName: parsed.branchName,
  };
}

function parseUpstreamRefByFirstSeparator(
  upstreamRef: string,
): { upstreamRef: string; remoteName: string; branchName: string } | null {
  const separatorIndex = upstreamRef.indexOf("/");
  if (separatorIndex <= 0 || separatorIndex === upstreamRef.length - 1) {
    return null;
  }

  const remoteName = upstreamRef.slice(0, separatorIndex);
  const branchName = upstreamRef.slice(separatorIndex + 1);
  if (remoteName.length === 0 || branchName.length === 0) {
    return null;
  }

  return {
    upstreamRef,
    remoteName,
    branchName,
  };
}

function parseTrackingBranchByUpstreamRef(stdout: string, upstreamRef: string): string | null {
  for (const line of stdout.split("\n")) {
    const trimmedLine = trimAsciiWhitespace(line);
    if (trimmedLine.length === 0) {
      continue;
    }
    const [branchNameRaw, upstreamBranchRaw = ""] = trimmedLine.split("\t");
    const branchName = branchNameRaw ?? "";
    const candidateUpstreamRef = upstreamBranchRaw;
    if (branchName.length === 0 || candidateUpstreamRef.length === 0) {
      continue;
    }
    if (candidateUpstreamRef === upstreamRef) {
      return branchName;
    }
  }

  return null;
}

function deriveLocalBranchNameFromRemoteRef(branchName: string): string | null {
  const separatorIndex = branchName.indexOf("/");
  if (separatorIndex <= 0 || separatorIndex === branchName.length - 1) {
    return null;
  }
  const localBranch = branchName.slice(separatorIndex + 1);
  return localBranch.length > 0 ? localBranch : null;
}

function gitCommandContext(
  input: Pick<GitVcsDriver.ExecuteGitInput, "operation" | "cwd" | "args">,
) {
  return {
    operation: input.operation,
    command: "git",
    cwd: input.cwd,
    argumentCount: input.args.length,
  } as const;
}

// Stderr can echo credentials from argv/URLs; classify fixed patterns without exposing matched text.
const GIT_FAILURE_REASON_PATTERNS: ReadonlyArray<readonly [RegExp, GitCommandFailureReason]> = [
  [/would clobber existing tag/i, "tag_would_be_clobbered"],
  [/is already (?:used by worktree at|checked out at)/i, "branch_checked_out_in_worktree"],
  [/a branch named .+ already exists/i, "branch_already_exists"],
  // A ref cannot nest under an existing ref, nor contain one.
  [/'refs\/[^'\n]+' exists; cannot create 'refs\//i, "ref_name_conflict"],
  // The same prefix also reports permission errors, which retrying cannot fix.
  [/could not lock config file .+: File exists/i, "config_locked"],
  [
    /(?:authentication failed|could not read Username|could not read Password|permission denied \([a-z-]+(?:,[a-z-]+)*\)|permission denied, please try again)/i,
    "authentication_failed",
  ],
  [/host key verification failed/i, "host_key_unverified"],
  [
    /(?:could not read from remote repository|does not appear to be a git repository|repository .+ not found)/i,
    "remote_unreachable",
  ],
  // Unquoted already-exists errors also describe ref/tag collisions; require quoted paths.
  [/fatal: '[^']+' already exists|destination path .+ already exists/i, "path_already_exists"],
  // Ambiguous revision/path and pathspec failures can name files, so omit them.
  // Anchor to a diagnostic line to avoid matching quoted paths in other errors.
  [
    /^fatal: (?:invalid reference: |not a valid object name|needed a single revision|bad revision |'.+' is not a commit and a branch '.+' cannot be created from it)/im,
    "ref_not_found",
  ],
  // `[remote rejected]` is only printed for a push. The remote's explanation
  // follows in parentheses; it is server text, so it is never quoted.
  [/^[ \t]*![ \t]+\[remote rejected\]/im, "push_rejected_by_remote"],
  // A fetch into a diverged local branch prints the same `[rejected]` line, but
  // only a push goes on to report "failed to push some refs".
  [
    /^[ \t]*![ \t]+\[rejected\][^\n]*\((?:non-fast-forward|fetch first)\)[\s\S]*^error: failed to push some refs/im,
    "push_rejected_non_fast_forward",
  ],
];

// Reasons the user can act on get a sentence in place of the generic detail.
const GIT_FAILURE_REASON_DETAILS: Partial<Record<GitCommandFailureReason, string>> = {
  push_rejected_by_remote:
    "The remote rejected the push. Push this branch from a terminal to see the server's message.",
  push_rejected_non_fast_forward:
    "The remote has commits this branch doesn't have. Pull or rebase, then push again.",
  config_locked:
    "Another Git process kept the repository's config locked. Wait for it to finish, then retry.",
};

// Hook output reaches stderr unprefixed or as its own `error:` lines, so only Git's Trace2 exit
// record can tell that a pre-push hook stopped the push.
function watchPrePushHook(progress: GitVcsDriver.ExecuteGitProgress | undefined) {
  let failedDetail: string | null = null;
  return {
    progress: {
      ...progress,
      onHookFinished: (hook) => {
        if (hook.hookName === "pre-push" && !hook.nested && hook.exitCode !== 0) {
          const status = hook.exitCode === null ? "failed" : `exited with status ${hook.exitCode}`;
          failedDetail = `The pre-push hook ${status}. Push this branch from a terminal to see its output.`;
        }
        return progress?.onHookFinished?.(hook) ?? Effect.void;
      },
    } satisfies GitVcsDriver.ExecuteGitProgress,
    failedDetail: () => failedDetail,
  };
}

function gitFailureDetail(reason: GitCommandFailureReason | null): string {
  return (
    (reason === null ? undefined : GIT_FAILURE_REASON_DETAILS[reason]) ??
    "Git command exited with a non-zero status."
  );
}

// Existing non-commit objects share the missing-ref fatal diagnostic; Git
// distinguishes them with a separate error line.
const GIT_NOT_A_COMMIT_PATTERN = /^error: .+(?:, not a commit|expected commit type)/im;

// Trust only Git's diagnostic prefixes: local hooks can write indistinguishable text.
// Exclude `remote:` too, since it prefixes remote hook output as well as server diagnostics.
const GIT_DIAGNOSTIC_LINE_PATTERN = /^(?:fatal|error):|^!\s|^\s+!\s/;
// SSH credential refusals are unprefixed; Git's later generic error would otherwise misclassify them as unreachable.
const SSH_TRANSPORT_REFUSAL_PATTERN =
  /Permission denied \((?:publickey|password|keyboard-interactive)|Permission denied, please try again|Host key verification failed/i;

function classifyGitFailure(stderr: string): GitCommandFailureReason | null {
  const diagnostics = stderr
    // `color.ui`/`color.push` set to always put color codes before Git's diagnostic prefixes.
    .replace(/\u001b\[[0-9;]*m/g, "")
    .split(/\r?\n/)
    .filter(
      (line) =>
        GIT_DIAGNOSTIC_LINE_PATTERN.test(line) ||
        (!/^remote:/.test(line) && SSH_TRANSPORT_REFUSAL_PATTERN.test(line)),
    )
    .join("\n");
  if (diagnostics.length === 0) return null;
  if (isNonRepositoryGitStderr(diagnostics)) return "not_a_repository";
  for (const [pattern, reason] of GIT_FAILURE_REASON_PATTERNS) {
    if (!pattern.test(diagnostics)) continue;
    if (reason === "ref_not_found" && GIT_NOT_A_COMMIT_PATTERN.test(diagnostics)) continue;
    return reason;
  }
  return null;
}

function parseDefaultBranchFromRemoteHeadRef(value: string, remoteName: string): string | null {
  const trimmed = trimAsciiWhitespace(value);
  const prefix = `refs/remotes/${remoteName}/`;
  if (!trimmed.startsWith(prefix)) {
    return null;
  }
  const refName = trimmed.slice(prefix.length);
  return refName.length > 0 && refName !== "HEAD" ? refName : null;
}

function isEnotdir(cause: unknown): boolean {
  return typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOTDIR";
}

function isNotDirectoryCwdCause(cause: unknown, cwd: string): boolean {
  if (cause instanceof PlatformError.PlatformError) {
    const reason = cause.reason;
    return (
      reason._tag === "BadResource" &&
      isEnotdir(reason.cause) &&
      (reason.pathOrDescriptor === cwd || reason.module === "ChildProcess")
    );
  }
  return isEnotdir(cause);
}

function isMissingGitCwdError(error: GitCommandError): boolean {
  if (isNotDirectoryCwdCause(error.cause, error.cwd)) {
    return true;
  }
  if (!(error.cause instanceof PlatformError.PlatformError)) {
    return false;
  }

  const reason = error.cause.reason;
  return reason._tag === "NotFound" && reason.pathOrDescriptor === error.cwd;
}

function gitSpawnFailureDetail(cause: unknown, cwd: string): string {
  if (isNotDirectoryCwdCause(cause, cwd)) {
    return "Working directory is not a directory.";
  }
  if (cause instanceof PlatformError.PlatformError) {
    const reason = cause.reason;
    if (reason._tag === "NotFound" && reason.pathOrDescriptor === cwd) {
      return "Working directory does not exist.";
    }
    if (
      reason._tag === "PermissionDenied" &&
      reason.module === "FileSystem" &&
      reason.pathOrDescriptor === cwd
    ) {
      return "Permission denied accessing working directory.";
    }
  }
  return "Failed to spawn Git process.";
}

// Git 2.56+ reports a `.git` gitfile pointing nowhere as "gitfile does not point to a valid
// repository"; older releases said "not a git repository". Both mean the cwd is not a repository.
const NON_REPOSITORY_STDERR_PHRASES = [
  "not a git repository",
  "gitfile does not point to a valid repository",
] as const;

export function isNonRepositoryGitStderr(stderr: string): boolean {
  const normalized = stderr.toLowerCase();
  return NON_REPOSITORY_STDERR_PHRASES.some((phrase) => normalized.includes(phrase));
}
const UNTRACKED_FILES_SHOWN_CONFIG_VALUES = new Set(["normal", "all", "true", "yes", "on", "1"]);
function untrackedFilesHiddenByConfig(value: string | null): boolean {
  return value !== null && !UNTRACKED_FILES_SHOWN_CONFIG_VALUES.has(value.toLowerCase());
}
function isUnbornHeadStderr(stderr: string): boolean {
  const normalized = stderr.toLowerCase();
  return (
    normalized.includes("bad revision 'head'") ||
    (normalized.includes("unknown revision") && normalized.includes("path not in the working tree"))
  );
}

// Stat failures otherwise all read the same; keep Git's own diagnosis and whether output was cut.
function reviewDiffStatErrorDetail(result: {
  readonly stderr: string;
  readonly stdoutTruncated: boolean;
}): string {
  const summary = result.stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join(" | ")
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
  return `Could not read complete diff statistics. stdoutTruncated=${result.stdoutTruncated}${summary.length > 0 ? ` stderr: ${summary}` : ""}`;
}

// Git reports missing worktree registrations and registered-but-deleted paths differently.
function isMissingWorktreeStderr(stderr: string): boolean {
  const normalized = stderr.toLowerCase();
  return (
    normalized.includes("is not a working tree") ||
    normalized.includes("cannot remove working tree")
  );
}

// Checkout stderr lists the blocking file paths, so only this fixed diagnosis
// may replace the generic failure message.
const CHECKOUT_LOCAL_CHANGES_PATTERN =
  /^error: Your local changes to the following files would be overwritten by checkout:/m;

function checkoutFailureDetail(stderr: string): string {
  return CHECKOUT_LOCAL_CHANGES_PATTERN.test(stderr)
    ? "Your local changes would be overwritten by switching branches. Commit, stash, or discard them, then switch again."
    : "git checkout failed";
}

// Fetch stderr can carry credentials; persist only fixed diagnoses or generic failures.
function fetchFailureDetail(stderr: string): string | undefined {
  switch (fetchRetryReason(stderr)) {
    case "timeout":
      return "Git stopped receiving data from the remote. Check the server's network connection, then retry.";
    case "network":
      return "Git could not reach the remote. Check the server's network connection and remote host, then retry.";
  }
  const lines = stderr.split(/\r?\n/).map((line) => line.trim());
  if (
    lines.some((line) =>
      /^fatal: unable to access .+: (?:SSL certificate problem|server certificate verification failed|SSL peer certificate)/i.test(
        line,
      ),
    ) ||
    lines.some((line) => /^(?:Host key verification failed\.|fatal: .*certificate)/i.test(line))
  ) {
    return "Git could not verify the remote certificate or SSH host key. Check the server's trust configuration, then retry.";
  }
  if (
    lines.some((line) =>
      /^fatal: unable to access .+: The requested URL returned error: (?:401|403)\b/i.test(line),
    )
  ) {
    return "Git could not authenticate with the remote. Check Git credentials or SSH access on the server, then retry.";
  }
  if (
    lines.some((line) =>
      /^(?:fatal: (?:Authentication failed|could not read (?:Username|Password))\b|\S+: Permission denied \(publickey)/i.test(
        line,
      ),
    )
  ) {
    return "Git could not authenticate with the remote. Check Git credentials or SSH access on the server, then retry.";
  }
  if (
    lines.some((line) =>
      /^(?:remote: Repository not found\.?$|fatal: repository .+ not found$|fatal: .+ does not appear to be a git repository$)/i.test(
        line,
      ),
    )
  ) {
    return "Git could not access the remote repository. Check the remote URL and repository permissions on the server.";
  }
  if (isRefLockFailure(stderr)) {
    return "Git could not update a local reference. Another Git operation or a stale lock may be blocking the fetch; check the repository on the server, then retry.";
  }
  if (lines.some((line) => /^fatal: bad object refs\//i.test(line))) {
    return "Git found a broken local ref. Check the local repository on the server for a damaged or stray ref, then retry.";
  }
  return undefined;
}

function fetchRetryReason(stderr: string): WorktreeFetchProgress["retryReason"] {
  const lines = stderr.split(/\r?\n/).map((line) => line.trim());
  if (
    lines.some((line) =>
      /^(?:fatal|error): .*\b(?:No space left on device|Read-only file system|Permission denied)\b/i.test(
        line,
      ),
    )
  )
    return null;
  if (
    lines.some((line) =>
      /^(?:fatal: (?:Authentication failed|could not read (?:Username|Password))\b|\S+: Permission denied|Host key verification failed\.|fatal: unable to access .+: (?:.*certificate|The requested URL returned error: (?:401|403)))/i.test(
        line,
      ),
    )
  )
    return null;
  if (
    lines.some((line) =>
      /^(?:fatal: unable to access .+: (?:Connection timed out|Operation timed out|Timeout was reached|Operation too slow)|error: RPC failed; curl 28\b|ssh: connect to host \S+ port \d+: Connection timed out)/i.test(
        line,
      ),
    )
  )
    return "timeout";
  if (
    lines.some((line) =>
      /^(?:(?:fatal: |ssh: )?Could not resolve host(?:name)?\b|fatal: unable to access .+: (?:Could not resolve (?:host|proxy)|Failed to connect|Recv failure: Connection reset|Send failure:|Connection reset|Empty reply from server)|error: RPC failed; curl (?:5|6|7|18|52|55|56)\b|ssh: (?:connect to host \S+ port \d+: (?:Connection refused|Network is unreachable)|Could not resolve hostname)|(?:fatal: )?(?:read|kex_exchange_identification): (?:read: )?Connection reset by peer)/i.test(
        line,
      ),
    )
  )
    return "network";
  return isRefLockFailure(stderr) ? "ref-lock" : null;
}

class FetchIdleTimeout extends Schema.TaggedError<FetchIdleTimeout>()("FetchIdleTimeout", {}) {}

// Git 2.53+ reports ref races as fetching-ref failures; older versions say cannot lock ref.
function isRefLockFailure(stderr: string): boolean {
  return stderr
    .split(/\r?\n/)
    .some((line) =>
      /^(?:(?:error|fatal): cannot lock ref\b|fatal: Unable to create ['"].+\.lock['"]:|error: fetching ref \S+ failed: (?:incorrect old value provided|reference already exists)$)/i.test(
        line.trim(),
      ),
    );
}

interface Trace2Monitor {
  readonly env: NodeJS.ProcessEnv;
  readonly flush: Effect.Effect<void, never>;
}

const nowUnixNano = DateTime.now.pipe(
  Effect.map((now) => BigInt(DateTime.toEpochMillis(now)) * 1_000_000n),
);

const addCurrentSpanEvent =
  /* This helper annotates the existing operation span. */
  Effect.fnUntraced(
    function* (name: string, attributes: Record<string, unknown>) {
      const span = yield* Effect.currentSpan;
      const timestamp = yield* nowUnixNano;
      yield* Effect.sync(() => {
        span.event(name, timestamp, compactTraceAttributes(attributes));
      });
    },
    Effect.catchTags({
      NoSuchElementError: () => Effect.void,
    }),
  );

// Nested Git processes share the trace file but reuse child IDs in their own sessions.
function trace2ChildKey(record: Record<string, unknown>): string | null {
  const childId = record.child_id;
  if (typeof childId === "number" || typeof childId === "string") {
    return typeof record.sid === "string" ? `${record.sid}\n${childId}` : String(childId);
  }
  const hookName = record.hook_name;
  return typeof hookName === "string" && hookName.trim().length > 0 ? hookName.trim() : null;
}

const Trace2Record = Schema.Record(Schema.String, Schema.Unknown);
const decodeTrace2Record = decodeJsonResult(Trace2Record);

const createTrace2Monitor = Effect.fnUntraced(function* (
  input: Pick<GitVcsDriver.ExecuteGitInput, "operation" | "cwd" | "args">,
  progress: GitVcsDriver.ExecuteGitProgress | undefined,
): Effect.fn.Return<
  Trace2Monitor,
  PlatformError.PlatformError,
  Scope.Scope | FileSystem.FileSystem | Path.Path
> {
  if (!progress?.onHookStarted && !progress?.onHookFinished) {
    return {
      env: {},
      flush: Effect.void,
    };
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const traceFilePath = yield* fs.makeTempFileScoped({
    prefix: `t3code-git-trace2-${process.pid}-`,
    suffix: ".json",
  });
  const hookStartByChildKey = new Map<
    string,
    { hookName: string; startedAtMs: number; sid: string | undefined; nested: boolean }
  >();
  // A hook is nested when its Git's session descends from one already seen (`<parent>/<child>`), or
  // when another session's hook is still running (a hook's Git that dropped the parent SID). The
  // first session is not assumed to be the command: a `git` wrapper may run Git before the push.
  const seenSids = new Set<string>();
  const isNestedHook = (sid: string | undefined): boolean => {
    if (typeof sid === "string") {
      for (const seenSid of seenSids) {
        if (sid.startsWith(`${seenSid}/`)) {
          return true;
        }
      }
    }
    for (const activeHook of hookStartByChildKey.values()) {
      if (activeHook.sid !== sid) {
        return true;
      }
    }
    return false;
  };
  const traceTailState = yield* Ref.make<TraceTailState>({
    processedChars: 0,
    remainder: "",
  });

  const handleTraceLine = Effect.fn("handleTraceLine")(function* (line: string) {
    const trimmedLine = line.trim();
    if (trimmedLine.length === 0) {
      return;
    }

    const traceRecord = decodeTrace2Record(trimmedLine);
    if (Result.isFailure(traceRecord)) {
      yield* Effect.logDebug(
        `GitVcsDriver.trace2: failed to parse trace line for ${input.operation} in ${input.cwd} (${input.args.length} arguments)`,
        traceRecord.failure,
      );
      return;
    }

    const event = traceRecord.success.event;
    const sid = typeof traceRecord.success.sid === "string" ? traceRecord.success.sid : undefined;
    if (sid !== undefined) {
      seenSids.add(sid);
    }
    const childKey = trace2ChildKey(traceRecord.success);
    if (childKey === null) {
      return;
    }
    const started = hookStartByChildKey.get(childKey);
    const hookNameFromEvent =
      typeof traceRecord.success.hook_name === "string" ? traceRecord.success.hook_name.trim() : "";
    const hookName = hookNameFromEvent.length > 0 ? hookNameFromEvent : (started?.hookName ?? "");
    if (hookName.length === 0) {
      return;
    }

    if (event === "child_start") {
      if (traceRecord.success.child_class !== "hook") {
        return;
      }
      const now = yield* DateTime.now;
      hookStartByChildKey.set(childKey, {
        hookName,
        startedAtMs: DateTime.toEpochMillis(now),
        sid,
        nested: isNestedHook(sid),
      });
      yield* addCurrentSpanEvent("git.hook.started", {
        hookName,
      });
      if (progress.onHookStarted) {
        yield* progress.onHookStarted(hookName);
      }
      return;
    }

    if (event === "child_exit" && started) {
      hookStartByChildKey.delete(childKey);
      const code = traceRecord.success.code;
      const exitCode = typeof code === "number" && Number.isInteger(code) ? code : null;
      const now = yield* DateTime.now;
      const durationMs = Math.max(0, DateTime.toEpochMillis(now) - started.startedAtMs);
      yield* addCurrentSpanEvent("git.hook.finished", {
        hookName: started.hookName,
        exitCode,
        durationMs,
      });
      if (progress.onHookFinished) {
        yield* progress.onHookFinished({
          hookName: started.hookName,
          exitCode,
          durationMs,
          nested: started.nested,
        });
      }
    }
  });

  const deltaMutex = yield* Semaphore.make(1);
  const readTraceDelta = deltaMutex.withPermit(
    fs.readFileString(traceFilePath).pipe(
      Effect.flatMap((contents) =>
        Effect.uninterruptible(
          Ref.modify(traceTailState, ({ processedChars, remainder }) => {
            if (contents.length <= processedChars) {
              return [[], { processedChars, remainder }];
            }

            const appended = contents.slice(processedChars);
            const combined = remainder + appended;
            const lines = combined.split("\n");
            const nextRemainder = lines.pop() ?? "";

            return [
              lines.map((line) => line.replace(/\r$/, "")),
              {
                processedChars: contents.length,
                remainder: nextRemainder,
              },
            ];
          }).pipe(
            Effect.flatMap((lines) => Effect.forEach(lines, handleTraceLine, { discard: true })),
          ),
        ),
      ),
      Effect.ignore({ log: true }),
    ),
  );
  const traceFileName = path.basename(traceFilePath);
  yield* Stream.runForEach(fs.watch(traceFilePath), (event) => {
    const eventPath = event.path;
    const isTargetTraceEvent =
      eventPath === traceFilePath ||
      eventPath === traceFileName ||
      path.basename(eventPath) === traceFileName;
    if (!isTargetTraceEvent) return Effect.void;
    return readTraceDelta;
  }).pipe(Effect.ignoreCause({ log: true }), Effect.forkScoped);

  const finalizeTrace2Monitor = Effect.fn("finalizeTrace2Monitor")(function* () {
    yield* readTraceDelta;
    const finalLine = yield* Ref.modify(traceTailState, ({ processedChars, remainder }) => [
      remainder.trim(),
      {
        processedChars,
        remainder: "",
      },
    ]);
    if (finalLine.length > 0) {
      yield* handleTraceLine(finalLine);
    }
  });

  yield* Effect.addFinalizer(finalizeTrace2Monitor);

  return {
    env: {
      GIT_TRACE2_EVENT: traceFilePath,
    },
    flush: readTraceDelta,
  };
});

const GIT_CHECKOUT_PROGRESS_LINE = /Updating files:\s+(\d+)%\s+\((\d+)\/(\d+)\)/;

function parseGitCheckoutProgressLine(
  line: string,
): { percent: number; completed: number; total: number } | null {
  const match = GIT_CHECKOUT_PROGRESS_LINE.exec(line);
  if (!match) return null;
  const percent = Number(match[1]);
  const completed = Number(match[2]);
  const total = Number(match[3]);
  if (!Number.isFinite(percent) || !Number.isFinite(completed) || !Number.isFinite(total)) {
    return null;
  }
  return { percent: Math.max(0, Math.min(100, percent)), completed, total };
}

const OUTPUT_LINE_SEPARATOR = /\r\n|\r|\n/;

const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const lenientUtf8Decoder = new TextDecoder("utf-8", { ignoreBOM: true });
const gb18030Decoder = new TextDecoder("gb18030", { ignoreBOM: true });

// A byte cap can cut the last UTF-8 character; that tail is not evidence of another encoding.
const decodeStrictUtf8 = (bytes: Uint8Array, truncated: boolean): string => {
  if (!truncated) return strictUtf8Decoder.decode(bytes);
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const text = decoder.decode(bytes, { stream: true });
  try {
    return text + decoder.decode();
  } catch {
    return `${text}\uFFFD`;
  }
};

const decodeUtf8OrLegacy = (
  bytes: Uint8Array,
  truncated: boolean,
  legacy: "gb18030" | "euc-kr",
): string => {
  try {
    return decodeStrictUtf8(bytes, truncated);
  } catch {
    const fallback =
      legacy === "euc-kr"
        ? new TextDecoder("euc-kr", { ignoreBOM: true }).decode(bytes)
        : gb18030Decoder.decode(bytes);
    return fallback.includes("\uFFFD") ? lenientUtf8Decoder.decode(bytes) : fallback;
  }
};

const DIFF_FILE_HEADER = Buffer.from("diff --git ");
const startsWithDiffFileHeader = (line: Uint8Array): boolean =>
  DIFF_FILE_HEADER.equals(line.subarray(0, DIFF_FILE_HEADER.length));

// Git emits file bytes as stored; without a working-tree-encoding attribute, GBK/GB18030
// sources are not UTF-8. Decode per LF line or NUL record (`-z` output) so one such file or
// path does not garble UTF-8 neighbours.
const decodeGitText = (bytes: Uint8Array, truncated = false): string => {
  try {
    return decodeStrictUtf8(bytes, truncated);
  } catch {
    // Nearly every CP949 byte pair is valid GB18030 too, and one short line rarely tells them
    // apart, so the lines of one file (or diff file section) share one guess. A NUL record is
    // one path and keeps its own guess.
    const groups: Array<Array<Uint8Array>> = [];
    let group: Array<Uint8Array> = [];
    let start = 0;
    while (start < bytes.length) {
      let end = start;
      while (end < bytes.length && bytes[end] !== 0x0a && bytes[end] !== 0x00) end += 1;
      end = Math.min(end + 1, bytes.length);
      const line = bytes.subarray(start, end);
      if (group.length > 0 && startsWithDiffFileHeader(line)) {
        groups.push(group);
        group = [];
      }
      group.push(line);
      if (bytes[end - 1] === 0x00) {
        groups.push(group);
        group = [];
      }
      start = end;
    }
    if (group.length > 0) groups.push(group);
    let text = "";
    for (const [groupIndex, lines] of groups.entries()) {
      const isTruncated = (index: number) =>
        truncated && groupIndex === groups.length - 1 && index === lines.length - 1;
      // The old and new file versions in a diff section may use different encodings.
      const isDiff = startsWithDiffFileHeader(lines[0]!);
      const sideOf = (line: Uint8Array) =>
        !isDiff ? "any" : line[0] === 0x2d ? "old" : line[0] === 0x2b ? "new" : "any";
      const detectors = {
        any: createLegacyTextEncodingDetector(),
        old: createLegacyTextEncodingDetector(),
        new: createLegacyTextEncodingDetector(),
      };
      for (const [index, line] of lines.entries()) {
        try {
          decodeStrictUtf8(line, isTruncated(index));
        } catch {
          const side = sideOf(line);
          if (side !== "new") detectors.old.push(line);
          if (side !== "old") detectors.new.push(line);
          detectors.any.push(line);
        }
      }
      const legacy = {
        any: detectors.any.encoding(),
        old: detectors.old.encoding(),
        new: detectors.new.encoding(),
      };
      for (const [index, line] of lines.entries())
        text += decodeUtf8OrLegacy(line, isTruncated(index), legacy[sideOf(line)]);
    }
    return text;
  }
};

const collectOutput = Effect.fnUntraced(function* (
  input: Pick<GitVcsDriver.ExecuteGitInput, "operation" | "cwd" | "args">,
  stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>,
  maxOutputBytes: number,
  appendTruncationMarker: boolean,
  onLine: ((line: string) => Effect.Effect<void, never>) | undefined,
  keepLineCallbacksAfterTruncation = false,
  onTruncated?: Effect.Effect<void>,
): Effect.fn.Return<{ readonly text: string; readonly truncated: boolean }, GitCommandError> {
  const lineDecoder =
    keepLineCallbacksAfterTruncation && onLine
      ? new TextDecoder("utf-8", { ignoreBOM: true })
      : null;
  const lineStreamDecoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const chunks: Array<Uint8Array> = [];
  let bytes = 0;
  let lineBuffer = "";
  let truncated = false;
  // Bound newline-free output; oversized lines are not useful to callbacks.
  const maxPendingLineBytes = 64 * 1024;

  // Git redraws progress with bare CR; treat it as a line break.
  const emitCompleteLines = Effect.fnUntraced(function* (flush: boolean) {
    let separator = OUTPUT_LINE_SEPARATOR.exec(lineBuffer);
    while (separator) {
      const line = lineBuffer.slice(0, separator.index);
      lineBuffer = lineBuffer.slice(separator.index + separator[0].length);
      if (line.length > 0 && onLine) {
        yield* onLine(line);
      }
      separator = OUTPUT_LINE_SEPARATOR.exec(lineBuffer);
    }

    if (flush) {
      const trailing = lineBuffer;
      lineBuffer = "";
      if (trailing.length > 0 && onLine) {
        yield* onLine(trailing);
      }
    }
  });

  const processChunk = Effect.fnUntraced(function* (chunk: Uint8Array) {
    if (appendTruncationMarker && truncated) {
      if (lineDecoder) {
        lineBuffer += lineDecoder.decode(chunk, { stream: true });
        yield* emitCompleteLines(false);
        if (lineBuffer.length > maxPendingLineBytes) lineBuffer = "";
      }
      return;
    }
    const nextBytes = bytes + chunk.byteLength;
    if (!appendTruncationMarker && nextBytes > maxOutputBytes) {
      return yield* new GitCommandError({
        ...gitCommandContext(input),
        detail: `Git output exceeded ${maxOutputBytes} bytes and was truncated.`,
        outputLength: nextBytes,
      });
    }

    const chunkToDecode =
      appendTruncationMarker && nextBytes > maxOutputBytes
        ? chunk.subarray(0, Math.max(0, maxOutputBytes - bytes))
        : chunk;
    bytes += chunkToDecode.byteLength;
    truncated = appendTruncationMarker && nextBytes > maxOutputBytes;
    if (truncated && onTruncated) yield* onTruncated;

    chunks.push(chunkToDecode);
    if (onLine) {
      lineBuffer += lineDecoder
        ? lineDecoder.decode(chunk, { stream: true })
        : lineStreamDecoder.decode(chunkToDecode, { stream: !truncated });
      yield* emitCompleteLines(false);
    }
  });

  yield* Stream.runForEach(stream, processChunk).pipe(
    Effect.catchTags({
      PlatformError: (cause) =>
        new GitCommandError({
          ...gitCommandContext(input),
          detail: "Failed to read Git process output.",
          cause,
        }),
    }),
  );

  if (onLine) {
    if (!truncated && !lineDecoder) lineBuffer += lineStreamDecoder.decode();
    if (lineDecoder) lineBuffer += lineDecoder.decode();
    yield* emitCompleteLines(true);
  }
  return {
    text: decodeGitText(Buffer.concat(chunks), truncated),
    truncated,
  };
});

export const makeGitVcsDriverCore = Effect.fn("makeGitVcsDriverCore")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { stateDir, worktreesDir, worktreeCheckoutCacheDir } = yield* ServerConfig.ServerConfig;
  const isServerInternalPath = yield* makeIsServerInternalPath;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const hostPlatform = yield* HostProcess.Platform;
  const serviceScope = yield* Effect.scope;
  // Keyed by worktree path: a refresh writes beside the index, so removal stops it first.
  const indexRefreshes = yield* FiberMap.make<string>();
  const automaticFetchInterval = yield* VcsAutomaticFetchInterval;
  type StatusFetchState = {
    phase: "queued" | "running" | "claimed";
    claimed: Deferred.Deferred<void>;
    finished: Deferred.Deferred<boolean>;
  };
  const statusFetches = new Map<
    string,
    {
      state: StatusFetchState;
      fiber: Fiber.Fiber<void, GitCommandError>;
    }
  >();
  const statusFetchProcesses = yield* Semaphore.make(4);
  type WorktreeBaseFetch = {
    readonly fiber: Fiber.Fiber<boolean, GitCommandError>;
    waiters: number;
    readonly progressListeners: Set<(progress: WorktreeFetchProgress) => Effect.Effect<void>>;
    readonly progress: { latest?: WorktreeFetchProgress };
  };
  const worktreeBaseFetches = new Map<string, WorktreeBaseFetch>();
  const remoteHeadRefreshedAt = new Map<string, number>();
  const fetchedObjectsRepackNotBefore = new Map<string, number>();
  const fetchedObjectsRepacks = yield* Semaphore.make(1);

  // Git runs these around a push: `pre-push`, and `reference-transaction` as it records the
  // pushed ref. Server-side hooks run in the remote, and automatic maintenance is off here.
  const PUSH_HOOK_NAMES = ["pre-push", "reference-transaction"] as const;

  // What husky 9 and Vite+ install as every hook: it sources `h` beside it, and that runner
  // starts the script of the hook's name one directory up.
  const SHIM_FOR_SCRIPT_ABOVE = '#!/usr/bin/env sh\n. "$(dirname "$0")/h"';

  /** A `hook.<name>` section of Git's configuration: Git 2.54 and later run these beside the hook files. */
  interface ConfiguredHook {
    readonly name: string;
    readonly command: string;
    /** The points of a push that start it, read so that a doubt counts as one: empty for none. */
    readonly pushEvents: ReadonlyArray<string>;
  }

  /**
   * Every hook Git's configuration defines, from all of its files and whatever they include.
   * Asked with hooks on and not through `execute`, as the hooks directory is below.
   */
  const readConfiguredHooks = Effect.fnUntraced(function* (cwd: string) {
    const args = ["config", "--null", "--get-regexp", "^hook\\..+\\.(command|event|enabled)$"];
    // `git config` alone reads only the file `GIT_CONFIG` names, and a push reads all of them.
    const env = { GIT_CONFIG: undefined };
    const command = { operation: "GitVcsDriver.configuredHooks", cwd, args, env };
    const listed = yield* executeRaw({ ...command, allowNonZeroExit: true }).pipe(
      Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "all" }),
    );
    // Git exits 1 when no key matches.
    if (listed.exitCode === 1 && listed.stdout === "") return [];
    const unreadable = new GitCommandError({
      ...gitCommandContext(command),
      detail: "Could not read the hooks in Git's configuration.",
      exitCode: listed.exitCode,
    });
    if (listed.exitCode !== 0 || listed.stdoutTruncated) return yield* unreadable;
    const sections = new Map<string, { command: string; events: Array<string>; off: boolean }>();
    // One `key\nvalue` per record, or the key alone for a valueless one. A key holds no newline.
    for (const record of listed.stdout.split("\0")) {
      if (record === "") continue;
      const end = record.indexOf("\n");
      const key = /^hook\.(.+)\.(command|event|enabled)$/.exec(
        end === -1 ? record : record.slice(0, end),
      );
      if (key === null) return yield* unreadable;
      const value = end === -1 ? undefined : record.slice(end + 1);
      const section = sections.get(key[1]!) ?? { command: "", events: [], off: false };
      sections.set(key[1]!, section);
      if (key[2] === "command") section.command = value ?? "";
      // Only the values Git surely reads as false turn a hook off here.
      else if (key[2] === "enabled") section.off = /^(false|no|off|0|)$/i.test(value ?? "true");
      // An empty value clears the events before it; one without a value is taken as any event.
      else if (value === "") section.events = [];
      else section.events.push(value ?? PUSH_HOOK_NAMES[0]);
    }
    const hooks: Array<ConfiguredHook> = [];
    for (const [name, section] of sections) {
      // `hook.<event>.enabled` alone is Git 2.55's switch for an event, not a hook.
      if (section.command === "" && section.events.length === 0) continue;
      const pushEvents = section.off
        ? []
        : PUSH_HOOK_NAMES.filter((event) => section.events.includes(event));
      hooks.push({ name, command: section.command, pushEvents });
    }
    return hooks;
  });

  /**
   * `run` is what a push from `cwd` would run, null for nothing: `hooks` the files Git starts,
   * `commands` the configured hooks, `files` all the digest covers (for the shim above also the
   * runner and script it names, and nothing those go on to run). A file or setting that cannot
   * be read fails this rather than counting as no hook.
   */
  const readPushHooks = Effect.fn("readPushHooks")(function* (cwd: string) {
    // Without --path-format, which Git before 2.31 echoes: the path is absolute or from `cwd`.
    const args = ["rev-parse", "--git-path", "hooks"];
    const command = { operation: "GitVcsDriver.pushHooks", cwd, args };
    const context = gitCommandContext(command);
    const located = yield* executeRaw(command).pipe(
      Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "all" }),
    );
    const answer = located.stdout.replace(/\r?\n$/, "");
    if (answer === "" || located.stdoutTruncated) {
      return yield* new GitCommandError({
        ...context,
        detail: "Could not find the repository's hooks directory.",
      });
    }
    const hooksDir = path.resolve(cwd, answer);
    const unreadable = (file: string) => (cause: PlatformError.PlatformError) =>
      new GitCommandError({ ...context, detail: `Could not read the hook ${file}.`, cause });
    /** The file's contents; null when there is no such file, or `runnable` and Git would skip it. */
    const read = Effect.fnUntraced(function* (file: string, runnable: boolean) {
      const info = yield* fileSystem.stat(file).pipe(
        // Absent: no such file, or a hooks path that is not a directory, such as /dev/null.
        Effect.catchIf(
          ({ reason }) =>
            reason._tag === "NotFound" ||
            (reason._tag === "BadResource" &&
              typeof reason.cause === "object" &&
              reason.cause !== null &&
              "code" in reason.cause &&
              reason.cause.code === "ENOTDIR"),
          () => Effect.succeed(null),
        ),
        Effect.mapError(unreadable(file)),
      );
      // Git skips a hook it may not execute.
      if (info === null || info.type !== "File" || (runnable && (info.mode & 0o111) === 0)) {
        return null;
      }
      return yield* fileSystem.readFile(file).pipe(Effect.mapError(unreadable(file)));
    });
    const hooks: Array<{ readonly name: string; readonly file: string }> = [];
    const covered = new Map<string, Uint8Array>();
    for (const name of PUSH_HOOK_NAMES) {
      const file = path.join(hooksDir, name);
      const contents = yield* read(file, true);
      if (contents === null) continue;
      hooks.push({ name, file });
      covered.set(file, contents);
      const text = new TextDecoder().decode(contents).replaceAll("\r\n", "\n").trim();
      if (text !== SHIM_FOR_SCRIPT_ABOVE) continue;
      for (const named of [path.join(hooksDir, "h"), path.join(path.dirname(hooksDir), name)]) {
        const more = yield* read(named, false);
        if (more !== null) covered.set(named, more);
      }
    }
    const configured = yield* readConfiguredHooks(cwd);
    const onPush = configured.filter((hook) => hook.pushEvents.length > 0);
    const commands = onPush.map(({ name, command }) => ({ name, command }));
    if (hooks.length === 0 && commands.length === 0) return { configured, run: null };
    const parts = yield* Effect.forEach([...covered], ([file, contents]) =>
      Effect.map(digest.digest(Digest.sha256, contents), (hash) => `${file}\0${Hex.encode(hash)}`),
    );
    // With the points of the push that start it: the same command moved to another is a change.
    for (const { name, command, pushEvents } of onPush) {
      parts.push(`hook\0${name}\0${command}\0${pushEvents.join(",")}`);
    }
    return {
      configured,
      run: {
        hooks,
        files: [...covered.keys()],
        commands,
        digest: yield* sha256Hex(parts.join("\n")),
      },
    };
  });

  const pushHooks: GitVcsDriver.GitVcsDriver["Service"]["pushHooks"] = (cwd) =>
    Effect.map(readPushHooks(cwd), ({ run }) =>
      run === null ? null : { files: run.files, commands: run.commands, digest: run.digest },
    );

  /**
   * The approved push's hooks directory: one launcher per approved hook, each starting the hook
   * by its own path as husky's `$0` lookups need, in the server's state directory. Git skips a
   * hook it may not execute, so this fails unless a script written here the same way ran.
   */
  const approvedHooksDirectory = Effect.fnUntraced(function* (
    input: GitVcsDriver.ExecuteGitInput,
    hooks: ReadonlyArray<{ readonly name: string; readonly file: string }>,
  ) {
    const writeScript = Effect.fnUntraced(function* (file: string, script: string) {
      yield* fileSystem.writeFileString(file, script);
      yield* fileSystem.chmod(file, 0o755);
    });
    const write = Effect.gen(function* () {
      const parent = path.join(stateDir, "push-hooks");
      yield* fileSystem.makeDirectory(parent, { recursive: true });
      const directory = yield* fileSystem.makeTempDirectoryScoped({
        directory: parent,
        prefix: "push-",
      });
      for (const { name, file } of hooks) {
        const target = file.split(path.sep).join("/");
        yield* writeScript(
          path.join(directory, name),
          `#!/bin/sh\nexec '${target.replaceAll("'", "'\\''")}' "$@"\n`,
        );
      }
      return directory;
    });
    const directory = yield* write.pipe(
      Effect.mapError(
        (cause) =>
          new GitCommandError({
            ...gitCommandContext(input),
            detail: "Could not prepare the approved push hooks. Nothing was pushed.",
            cause,
          }),
      ),
    );
    // Not a hook's name, so Git would not start it, and gone again before the push.
    const probe = path.join(directory, "started");
    const cannotStart = (cause?: unknown) =>
      new GitCommandError({
        ...gitCommandContext(input),
        detail:
          "Could not start the repository's push hooks from the server's state directory. Nothing was pushed.",
        ...(cause === undefined ? {} : { cause }),
      });
    const started = Effect.gen(function* () {
      yield* writeScript(probe, "#!/bin/sh\nexit 0\n");
      const child = yield* commandSpawner.spawn(
        ChildProcess.make(probe, [], {
          cwd: directory,
          env: {},
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        }),
      );
      const exitCode = yield* child.exitCode;
      yield* fileSystem.remove(probe);
      return exitCode;
    }).pipe(
      Effect.scoped,
      Effect.timeoutOption(PUSH_HOOKS_START_TIMEOUT),
      Effect.mapError(cannotStart),
      // Synchronous spawn throws arrive as defects.
      Effect.catchDefect((cause) => Effect.fail(cannotStart(cause))),
    );
    const exitCode = yield* started;
    // Anything but a clean run, a timeout included, counts as hooks that would not start.
    if (Option.isNone(exitCode) || exitCode.value !== 0) return yield* cannotStart();
    return directory;
  });

  /**
   * How this command's hooks are limited; undefined leaves the repository's. `hooksPath` replaces
   * its hooks directory and `off` names the configured hooks it may not start. For an approved
   * push this is the last step before Git is started: the hooks are read again, and anything but
   * the approved ones fails the command instead of running.
   */
  const hookLimits = Effect.fnUntraced(function* (input: GitVcsDriver.ExecuteGitInput) {
    const policy = yield* GitVcsDriver.RepositoryHooks;
    if (policy._tag === "all") return undefined;
    const none = (configured: ReadonlyArray<ConfiguredHook>) => ({
      hooksPath: "/dev/null",
      off: configured.map((hook) => hook.name),
    });
    if (policy._tag === "none" || input.pushes !== true) {
      return none(yield* readConfiguredHooks(input.cwd));
    }
    const { configured, run } = yield* readPushHooks(input.cwd);
    if (run === null) return none(configured);
    if (run.digest === policy.digest) {
      const approved = new Set(run.commands.map((hook) => hook.name));
      return {
        hooksPath: yield* approvedHooksDirectory(input, run.hooks),
        off: configured.flatMap((hook) => (approved.has(hook.name) ? [] : [hook.name])),
      };
    }
    return yield* new GitCommandError({
      ...gitCommandContext(input),
      detail: "The repository's push hooks changed before the push started. Nothing was pushed.",
      cause: new GitVcsDriver.PushHooksUnapprovedError({
        files: run.files,
        commands: run.commands,
        digest: run.digest,
      }),
    });
  });

  const executeRaw: GitVcsDriver.GitVcsDriver["Service"]["execute"] = Effect.fnUntraced(
    function* (input) {
      const commandInput = {
        ...input,
        args: [...input.args],
      } as const;
      const timeoutMs = input.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : input.timeoutMs;
      const maxOutputBytes = input.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
      const appendTruncationMarker = input.appendTruncationMarker ?? false;

      // `execute` already wraps every Git invocation in a named `input.operation` client span.
      const runGitCommand = Effect.fnUntraced(function* () {
        // With allowNonZeroExit the caller classifies the failure, so it watches the hook itself.
        const prePush =
          input.pushes && !input.allowNonZeroExit ? watchPrePushHook(input.progress) : null;
        const trace2Monitor = yield* createTrace2Monitor(
          commandInput,
          prePush?.progress ?? input.progress,
        ).pipe(
          Effect.provideService(Path.Path, path),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.mapError(
            (cause) =>
              new GitCommandError({
                ...gitCommandContext(commandInput),
                detail: "Failed to create Git trace monitor.",
                cause,
              }),
          ),
        );
        const hostEnv = yield* HostProcess.Environment;
        const baseEnv = {
          ...hostEnv,
          ...unsetInheritedRepositoryEnv(hostEnv, hostPlatform),
          // Concurrent status polls must not take index.lock to save refreshed indexes.
          GIT_OPTIONAL_LOCKS: "0",
          ...input.env,
          ...trace2Monitor.env,
        };
        const serverEnv = { ...baseEnv, ...serverGitConfigEnv(baseEnv, hostPlatform) };
        const limits = yield* hookLimits(input);
        // Git reads these from the environment since 2.31, well before it had configured hooks.
        const env = { ...serverEnv };
        for (const name of limits?.off ?? []) {
          Object.assign(env, gitConfigEnv(env, `hook.${name}.enabled`, "false", hostPlatform));
        }
        // On the command line, which every Git reads and which wins over all other configuration.
        const spawnArgs =
          limits === undefined
            ? commandInput.args
            : ["-c", `core.hooksPath=${limits.hooksPath}`, ...commandInput.args];
        const resolved = yield* resolveSpawnCommand("git", [], { env });
        const spawnError = (cause: unknown) =>
          new GitCommandError({
            ...gitCommandContext(commandInput),
            detail: gitSpawnFailureDetail(cause, commandInput.cwd),
            cause,
          });
        const executable = resolved.command;
        // Git would otherwise inherit the server's own score, which `t3 service protect` lowers.
        const [spawnCommand, spawnCommandArgs] =
          input.raisesOomScore && hostPlatform === "linux"
            ? [
                "/bin/sh",
                ["-c", `${RAISE_OOM_SCORE_LINE}\nexec "$@"`, "git", executable, ...spawnArgs],
              ]
            : [executable, spawnArgs];
        const child = yield* commandSpawner
          .spawn(
            ChildProcess.make(spawnCommand, spawnCommandArgs, {
              cwd: commandInput.cwd,
              env,
              // SIGTERM first lets git remove its lock files; SIGKILL ends one that ignores it.
              forceKillAfter: "1 second",
            }),
          )
          .pipe(
            Effect.mapError(spawnError),
            // Synchronous spawn throws (such as E2BIG) arrive as defects.
            Effect.catchDefect((cause) => Effect.fail(spawnError(cause))),
          );

        // A reader that stops early leaves Git blocked on a full pipe, and an uninterruptible
        // caller cannot interrupt the exit wait. Forked so the reader's own error is reported.
        const endGitOnError = <A>(effect: Effect.Effect<A, GitCommandError>) =>
          effect.pipe(
            Effect.onError(() =>
              Effect.forkScoped(Effect.ignore(child.kill({ forceKillAfter: "1 second" }))),
            ),
          );
        // Otherwise Git writes, and this reads, all output past the cap only for it to be dropped:
        // a capped review patch of a large working tree read 1.5 GB to keep 120 KB.
        let stoppedAtLimit = false;
        const stopAtLimit =
          appendTruncationMarker && input.stopAtOutputLimit === true
            ? Effect.suspend(() => {
                stoppedAtLimit = true;
                return Effect.ignore(child.kill({ forceKillAfter: "1 second" }));
              })
            : undefined;

        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            endGitOnError(
              collectOutput(
                commandInput,
                child.stdout,
                maxOutputBytes,
                appendTruncationMarker,
                input.progress?.onStdoutLine,
                input.keepLineCallbacksAfterTruncation,
                stopAtLimit,
              ),
            ),
            endGitOnError(
              collectOutput(
                commandInput,
                child.stderr,
                maxOutputBytes,
                appendTruncationMarker,
                input.progress?.onStderrLine,
                input.keepLineCallbacksAfterTruncation,
              ),
            ),
            child.exitCode.pipe(
              // Stopping fails with a signal on POSIX and exits 1 through taskkill on Windows.
              Effect.matchEffect({
                onSuccess: (code) =>
                  Effect.succeed(stoppedAtLimit ? ChildProcessSpawner.ExitCode(0) : code),
                onFailure: (cause) =>
                  stoppedAtLimit
                    ? Effect.succeed(ChildProcessSpawner.ExitCode(0))
                    : Effect.fail(
                        new GitCommandError({
                          ...gitCommandContext(commandInput),
                          detail: "Failed to read Git process exit code.",
                          cause,
                        }),
                      ),
              }),
            ),
            input.stdin === undefined
              ? Effect.void
              : endGitOnError(
                  Stream.run(
                    typeof input.stdin === "string"
                      ? Stream.encodeText(Stream.make(input.stdin))
                      : Stream.make(input.stdin),
                    child.stdin,
                  ).pipe(
                    Effect.mapError(
                      (cause) =>
                        new GitCommandError({
                          ...gitCommandContext(commandInput),
                          detail: "Failed to write Git process input.",
                          cause,
                        }),
                    ),
                  ),
                ),
          ],
          { concurrency: "unbounded" },
        ).pipe(Effect.map(([stdout, stderr, exitCode]) => [stdout, stderr, exitCode] as const));
        yield* trace2Monitor.flush;

        if (!input.allowNonZeroExit && exitCode !== 0) {
          const detail = prePush?.failedDetail() ?? null;
          const reason = detail === null ? classifyGitFailure(stderr.text) : "push_hook_failed";
          return yield* new GitCommandError({
            ...gitCommandContext(commandInput),
            ...(reason === null ? {} : { reason }),
            detail: detail ?? gitFailureDetail(reason),
            exitCode,
            stdoutLength: stdout.text.length,
            stderrLength: stderr.text.length,
          });
        }

        return {
          exitCode,
          stdout: stdout.text,
          stderr: stderr.text,
          stdoutTruncated: stdout.truncated,
          stderrTruncated: stderr.truncated,
        } satisfies GitVcsDriver.ExecuteGitResult;
      });

      const execution = runGitCommand().pipe(Effect.scoped);
      if (timeoutMs === null) {
        return yield* execution;
      }

      return yield* execution.pipe(
        Effect.timeoutOption(timeoutMs),
        Effect.flatMap((result) =>
          Effect.fromOption(
            result,
            () =>
              new GitCommandError({
                ...gitCommandContext(commandInput),
                detail: "Git command timed out.",
              }),
          ),
        ),
      );
    },
  );

  const makeRepositoryLock = () => {
    const locks = new Map<string, Semaphore.Semaphore>();
    return <A, E>(cwd: string, effect: Effect.Effect<A, E>) =>
      resolveRepositoryPaths(cwd).pipe(
        Effect.orElseSucceed(() => null),
        Effect.flatMap((repositoryPaths) => {
          if (repositoryPaths === null) return effect;
          let lock = locks.get(repositoryPaths.gitCommonDir);
          if (lock === undefined) {
            lock = Semaphore.makeUnsafe(1);
            locks.set(repositoryPaths.gitCommonDir, lock);
          }
          return lock.withPermit(effect);
        }),
      );
  };
  const sharedConfigLocks = new Map<string, Semaphore.Semaphore>();
  const withSharedConfigDirectoryLock = <A, E>(commonDir: string, effect: Effect.Effect<A, E>) => {
    let lock = sharedConfigLocks.get(commonDir);
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1);
      sharedConfigLocks.set(commonDir, lock);
    }
    return lock.withPermit(effect);
  };
  const withSharedConfigLock = <A, E>(cwd: string, effect: Effect.Effect<A, E>) =>
    resolveRepositoryPaths(cwd).pipe(
      Effect.orElseSucceed(() => null),
      Effect.flatMap((repositoryPaths) =>
        repositoryPaths === null
          ? effect
          : withSharedConfigDirectoryLock(repositoryPaths.gitCommonDir, effect),
      ),
    );
  // Pulls from one checkout share FETCH_HEAD, so concurrent ones (several projects in
  // subfolders of one repository) fail with "Cannot fast-forward to multiple branches".
  const withPullLock = makeRepositoryLock();
  // Concurrent creations for one branch would both pass Git's check that no worktree has it,
  // and would pick the same folder, which the loser's failed checkout then deletes.
  const worktreeCreationLocks = yield* KeyedLock.make<string>();
  const withWorktreeCreationLock = worktreeCreationLocks.withLock;

  const execute: GitVcsDriver.GitVcsDriver["Service"]["execute"] = (input) =>
    executeRaw(input).pipe(
      withMetrics({
        counter: gitCommandsTotal,
        timer: gitCommandDuration,
        attributes: {
          operation: input.operation,
        },
      }),
      (execution) =>
        input.routine !== true &&
        (input.timeoutMs === null || (input.timeoutMs ?? DEFAULT_TIMEOUT_MS) > DEFAULT_TIMEOUT_MS)
          ? execution
          : Effect.gen(function* () {
              const lane = (yield* GitVcsDriver.BackgroundGitWork)
                ? backgroundGitProcesses
                : input.routine === true
                  ? routineGitProcesses
                  : gitProcesses;
              return yield* lane.withPermits(1)(execution);
            }),
      Effect.withSpan(input.operation, {
        kind: "client",
        attributes: {
          "git.operation": input.operation,
          "git.cwd": input.cwd,
          "git.args_count": input.args.length,
          ...(input.routine ? routineSpan : {}),
        },
      }),
      // Outside the process permit: resolving the repository may itself need one.
      (execution) =>
        input.writesSharedConfig ? withSharedConfigLock(input.cwd, execution) : execution,
    );

  const checkoutCache = yield* makeWorktreeCheckoutCache({
    cacheDir: worktreeCheckoutCacheDir,
    execute,
  });

  const executeGit = (
    operation: string,
    cwd: string,
    args: readonly string[],
    options: ExecuteGitOptions = {},
  ): Effect.Effect<GitVcsDriver.ExecuteGitResult, GitCommandError> => {
    const prePush = options.pushes ? watchPrePushHook(options.progress) : null;
    const progress = prePush?.progress ?? options.progress;
    const run = execute({
      operation,
      cwd,
      args,
      ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      allowNonZeroExit: true,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
      ...(options.appendTruncationMarker !== undefined
        ? { appendTruncationMarker: options.appendTruncationMarker }
        : {}),
      ...(options.keepLineCallbacksAfterTruncation
        ? { keepLineCallbacksAfterTruncation: true }
        : {}),
      ...(options.stopAtOutputLimit ? { stopAtOutputLimit: true } : {}),
      ...(progress ? { progress } : {}),
      ...(options.writesSharedConfig ? { writesSharedConfig: true } : {}),
      ...(options.pushes ? { pushes: true } : {}),
      ...(options.routine ? { routine: true } : {}),
      ...(options.raisesOomScore ? { raisesOomScore: true } : {}),
    });
    return run.pipe(
      Effect.filterOrElse(
        ({ exitCode, stdout, stderr }) =>
          exitCode === 0 || options.runsAgainAfter?.test(stdout + stderr) !== true,
        () => Effect.delay(run, "50 millis"),
      ),
      Effect.flatMap((result) => {
        if (options.allowNonZeroExit || result.exitCode === 0) {
          return Effect.succeed(result);
        }
        const detail = prePush?.failedDetail() ?? null;
        const reason = detail === null ? classifyGitFailure(result.stderr) : "push_hook_failed";
        return Effect.fail(
          new GitCommandError({
            ...gitCommandContext({ operation, cwd, args }),
            ...(reason === null ? {} : { reason }),
            detail: options.fallbackErrorDetail ?? detail ?? gitFailureDetail(reason),
            ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
            stdoutLength: result.stdout.length,
            stderrLength: result.stderr.length,
          }),
        );
      }),
    );
  };

  const executeGitWithStableDiagnostics = (
    operation: string,
    cwd: string,
    args: readonly string[],
    options: ExecuteGitOptions = {},
  ): Effect.Effect<GitVcsDriver.ExecuteGitResult, GitCommandError> =>
    executeGit(operation, cwd, args, {
      ...options,
      env: {
        ...options.env,
        // English diagnostics without overriding LC_CTYPE, which hooks inherit.
        LANGUAGE: "C",
      },
    });

  const runGit = (
    operation: string,
    cwd: string,
    args: readonly string[],
    options: ExecuteGitOptions = {},
  ): Effect.Effect<void, GitCommandError> =>
    executeGit(operation, cwd, args, options).pipe(Effect.asVoid);

  const runGitStdout = (
    operation: string,
    cwd: string,
    args: readonly string[],
    allowNonZeroExit = false,
  ): Effect.Effect<string, GitCommandError> =>
    executeGit(operation, cwd, args, { allowNonZeroExit }).pipe(
      Effect.map((result) => result.stdout),
    );

  // Pre-2.36 Git rejects worktree list -z; normalize its line fallback to NUL records.
  const executeWorktreeList = Effect.fn("executeWorktreeList")(function* (
    operation: string,
    cwd: string,
    gitArgs: readonly string[],
    options: ExecuteGitOptions = {},
  ) {
    const args = [...gitArgs, "worktree", "list", "--porcelain"];
    const result = yield* executeGit(operation, cwd, [...args, "-z"], {
      ...options,
      allowNonZeroExit: true,
    });
    if (result.exitCode === 0) return result;
    const lineResult = yield* executeGit(operation, cwd, args, options);
    return { ...lineResult, stdout: lineResult.stdout.replaceAll("\n", "\0") };
  });

  const readWorktreeBranchPaths = Effect.fn("GitVcsDriver.readWorktreeBranchPaths")(function* (
    gitCommonDir: string,
  ) {
    const cwd = path.basename(gitCommonDir) === ".git" ? path.dirname(gitCommonDir) : gitCommonDir;
    const result = yield* executeWorktreeList(
      "GitVcsDriver.readWorktreeBranchPaths",
      cwd,
      ["--git-dir", gitCommonDir],
      { allowNonZeroExit: true, maxOutputBytes: 16 * 1024 * 1024 },
    );
    if (result.exitCode !== 0) return null;

    const entries = [...parseWorktreeBranchPaths(result.stdout)].map(
      ([branchName, worktreePath]) =>
        [branchName, path.normalize(path.resolve(worktreePath))] as const,
    );
    // Without core.worktree, Git reports a separate git dir as the main checkout.
    const normalizedGitCommonDir = path.normalize(path.resolve(gitCommonDir));
    const existing = yield* Effect.filter(
      entries,
      ([, worktreePath]) =>
        worktreePath === normalizedGitCommonDir
          ? Effect.succeed(false)
          : fileSystem.stat(worktreePath).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            ),
      { concurrency: 16 },
    );
    return {
      paths: new Map(existing),
      stamp: existing
        .map((entry) => JSON.stringify(entry))
        .sort()
        .join("\n"),
    };
  });

  // Share overlapping reads without retaining occupancy across external Git commands.
  const worktreeBranchPathsCache = yield* Cache.makeWith(readWorktreeBranchPaths, {
    capacity: LIST_REFS_SNAPSHOT_CACHE_CAPACITY,
    timeToLive: () => Duration.zero,
  });

  const runGitStdoutWithOptions = (
    operation: string,
    cwd: string,
    args: readonly string[],
    options: ExecuteGitOptions = {},
  ): Effect.Effect<string, GitCommandError> =>
    executeGit(operation, cwd, args, options).pipe(
      Effect.map((result) =>
        result.stdoutTruncated ? `${result.stdout}${OUTPUT_TRUNCATED_MARKER}` : result.stdout,
      ),
    );

  const branchExists = (cwd: string, refName: string): Effect.Effect<boolean, GitCommandError> =>
    executeGit(
      "GitVcsDriver.branchExists",
      cwd,
      ["show-ref", "--verify", "--quiet", `refs/heads/${refName}`],
      {
        allowNonZeroExit: true,
        timeoutMs: 5_000,
      },
    ).pipe(Effect.map((result) => result.exitCode === 0));

  const resolveAvailableBranchName = Effect.fn("resolveAvailableBranchName")(function* (
    cwd: string,
    requestedBranch: string,
  ) {
    // Exceeding the limit fails the command, so the set is never built from a partial list.
    const { stdout } = yield* executeGit(
      "GitVcsDriver.resolveAvailableBranchName",
      cwd,
      ["for-each-ref", "--format=%(refname:strip=2)", "refs/heads/"],
      { maxOutputBytes: 16 * 1024 * 1024 },
    );
    // Reserve case variants too: loose refs can live on case-insensitive filesystems.
    const branches = new Set(
      stdout
        .split("\n")
        .filter(Boolean)
        .map((name) => name.toLowerCase()),
    );
    // A branch nested under a name (`t3-fix/child`) blocks it as surely as one with the name.
    const blockedNames = new Set(branches);
    for (const branch of branches) {
      const segments = branch.split("/");
      for (let index = 1; index < segments.length; index += 1) {
        blockedNames.add(segments.slice(0, index).join("/"));
      }
    }
    // An ancestor ref blocks every suffix beneath it, so flatten to a sibling.
    const segments = requestedBranch.split("/");
    const blockedByParent = segments.some(
      (_, index) => index > 0 && branches.has(segments.slice(0, index).join("/").toLowerCase()),
    );
    const desiredBranch = blockedByParent ? segments.join("-") : requestedBranch;
    if (!blockedNames.has(desiredBranch.toLowerCase())) return desiredBranch;
    // Recurring tasks reuse one name on every run, so no fixed cap; a free suffix exists within
    // `blockedNames.size + 1` tries.
    for (let suffix = 1; ; suffix += 1) {
      const candidate = `${desiredBranch}-${suffix}`;
      if (!blockedNames.has(candidate.toLowerCase())) return candidate;
    }
  });

  const parseCurrentUpstreamRef = (line: string, spec: string) => {
    const upstreamRef = trimAsciiWhitespace(line).replace(/^refs\/(?:remotes|heads)\//, "");
    return upstreamRef.length === 0 || upstreamRef === spec ? null : upstreamRef;
  };

  // `--abbrev-ref` prints `remotes/origin/<name>` when a local `origin/<name>` branch exists.
  const readCurrentUpstreamRef = Effect.fn("readCurrentUpstreamRef")(function* (
    cwd: string,
    branch?: string,
  ) {
    const spec = `${branch ?? ""}@{upstream}`;
    return yield* runGitStdout(
      "GitVcsDriver.resolveCurrentUpstream",
      cwd,
      ["rev-parse", "--symbolic-full-name", spec],
      true,
    ).pipe(Effect.map((stdout) => parseCurrentUpstreamRef(stdout, spec)));
  });

  // Remote status must see `origin/HEAD` as it is now, so it reads it in the spawn that resolves
  // the upstream instead of the default branch cache. Git stops at the first argument it cannot
  // resolve, so `originDefault` is only known (a name or null) once the upstream resolved.
  const readCurrentUpstreamRefAndOriginDefault = Effect.fn(
    "readCurrentUpstreamRefAndOriginDefault",
  )(function* (cwd: string, branch?: string) {
    const spec = `${branch ?? ""}@{upstream}`;
    const result = yield* executeGit(
      "GitVcsDriver.resolveCurrentUpstream",
      cwd,
      ["rev-parse", "--symbolic-full-name", spec, "refs/remotes/origin/HEAD"],
      { allowNonZeroExit: true },
    );
    const [upstreamLine = "", originHeadLine = ""] = result.stdout.split("\n", 2);
    const upstreamRef = parseCurrentUpstreamRef(upstreamLine, spec);
    return {
      upstreamRef,
      originDefault:
        upstreamRef === null
          ? undefined
          : result.exitCode === 0
            ? parseDefaultBranchFromRemoteHeadRef(originHeadLine, "origin")
            : null,
    };
  });

  const resolveCurrentUpstream = Effect.fn("resolveCurrentUpstream")(function* (
    cwd: string,
    knownUpstreamRef?: string,
  ) {
    const upstreamRef = knownUpstreamRef ?? (yield* readCurrentUpstreamRef(cwd));
    if (upstreamRef === null) {
      return null;
    }

    const remoteNames = yield* runGitStdout("GitVcsDriver.listRemoteNames", cwd, ["remote"]).pipe(
      Effect.map(parseRemoteNames),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    );
    return (
      parseUpstreamRefWithRemoteNames(upstreamRef, remoteNames) ??
      parseUpstreamRefByFirstSeparator(upstreamRef)
    );
  });

  // Makes Git write new objects to `privateObjects` and read the repository's. Lists every object
  // directory Git resolved (`count-objects -v` output) flat, since nesting the repository's objects
  // one level deeper can pass Git's depth limit.
  const privateObjectDirectoryEnv = (
    privateObjects: string,
    repositoryObjects: string,
    countObjects: string,
  ) => {
    // Git prints an entry C-quoted when it needs quoting; quote the rest the same way, so a
    // path holding the list separator stays one entry (Git 2.11.1+).
    const quoted = (entry: string) =>
      entry.startsWith('"') ? entry : `"${entry.replace(/[\\"]/g, "\\$&")}"`;
    const alternates = [
      repositoryObjects,
      ...countObjects
        .split("\n")
        .flatMap((line) =>
          line.startsWith("alternate: ") ? [line.slice("alternate: ".length)] : [],
        ),
    ];
    return {
      GIT_OBJECT_DIRECTORY: privateObjects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates.map(quoted).join(":"),
    } satisfies NodeJS.ProcessEnv;
  };

  // Moves finished packs and loose objects into the repository, as Git's own quarantine does. A
  // pack's index goes last: Git reads a pack as soon as it sees the index.
  const adoptPrivateObjects = Effect.fn("GitVcsDriver.adoptPrivateObjects")(function* (
    privateObjects: string,
    repositoryObjects: string,
  ) {
    for (const directory of yield* fileSystem.readDirectory(privateObjects)) {
      if (directory !== "pack" && !/^[0-9a-f]{2}$/.test(directory)) continue;
      const names = (yield* fileSystem.readDirectory(path.join(privateObjects, directory)))
        .filter((name) => !name.startsWith("tmp_"))
        .toSorted((a, b) => Number(a.endsWith(".idx")) - Number(b.endsWith(".idx")));
      if (names.length === 0) continue;
      yield* fileSystem.makeDirectory(path.join(repositoryObjects, directory), { recursive: true });
      for (const name of names) {
        const target = path.join(repositoryObjects, directory, name);
        if (yield* fileSystem.exists(target)) continue;
        yield* fileSystem.rename(path.join(privateObjects, directory, name), target);
      }
    }
  });

  const deferFetchedObjectsRepack = Effect.fnUntraced(function* (
    gitCommonDir: string,
    delay: Duration.Duration,
  ) {
    const now = yield* Clock.currentTimeMillis;
    fetchedObjectsRepackNotBefore.delete(gitCommonDir);
    fetchedObjectsRepackNotBefore.set(gitCommonDir, now + Duration.toMillis(delay));
    if (fetchedObjectsRepackNotBefore.size > STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY) {
      const oldestKey = fetchedObjectsRepackNotBefore.keys().next().value;
      if (oldestKey !== undefined) fetchedObjectsRepackNotBefore.delete(oldestKey);
    }
  });

  // T3's Git never starts auto maintenance (`SERVER_GIT_CONFIG`), so nothing else packs what
  // background fetches add. A geometric repack merges loose objects and small packs and leaves
  // a large pack alone, unlike that maintenance's full rewrite. It corrupted repositories before
  // Git 2.37 and broke on alternates before 2.41; before 2.53 it fails in a partial clone.
  const repackFetchedObjects = Effect.fn("GitVcsDriver.repackFetchedObjects")(function* (
    gitCommonDir: string,
  ) {
    const cwd = path.basename(gitCommonDir) === ".git" ? path.dirname(gitCommonDir) : gitCommonDir;
    const counts = yield* runGitStdout("GitVcsDriver.repackFetchedObjects.count", cwd, [
      "--git-dir",
      gitCommonDir,
      "count-objects",
      "-v",
    ]);
    const packs = Number(/^packs: (\d+)$/m.exec(counts)?.[1] ?? 0);
    const loose = Number(/^count: (\d+)$/m.exec(counts)?.[1] ?? 0);
    if (packs <= FETCHED_OBJECTS_PACK_LIMIT && loose <= FETCHED_OBJECTS_LOOSE_LIMIT) return;
    if (!(yield* gitAtLeast(cwd, 41))) return;
    yield* runGit(
      "GitVcsDriver.repackFetchedObjects",
      cwd,
      ["--git-dir", gitCommonDir, "repack", "-d", "-l", "-q", "--geometric=2"],
      { timeoutMs: Duration.toMillis(FETCHED_OBJECTS_REPACK_TIMEOUT), raisesOomScore: true },
    );
  });

  // Runs apart from the status that schedules it, which only needs the fetched refs. A repack
  // that fails would fail again on every poll and can leave its unfinished pack behind each
  // time, so it waits a day.
  const scheduleFetchedObjectsRepack = Effect.fn("GitVcsDriver.scheduleFetchedObjectsRepack")(
    function* (gitCommonDir: string) {
      const notBefore = fetchedObjectsRepackNotBefore.get(gitCommonDir) ?? 0;
      if ((yield* Clock.currentTimeMillis) < notBefore) return;
      yield* deferFetchedObjectsRepack(gitCommonDir, FETCHED_OBJECTS_REPACK_INTERVAL);
      yield* repackFetchedObjects(gitCommonDir).pipe(
        fetchedObjectsRepacks.withPermits(1),
        Effect.catch((error) =>
          deferFetchedObjectsRepack(gitCommonDir, FETCHED_OBJECTS_REPACK_FAILURE_COOLDOWN).pipe(
            Effect.andThen(
              Effect.logWarning("Could not repack a background Git fetch's objects", error),
            ),
          ),
        ),
        Effect.forkIn(serviceScope, { startImmediately: false, uninterruptible: false }),
      );
    },
  );

  const statusFetchSshEnv = Effect.fn("GitVcsDriver.statusFetchSshEnv")(function* (
    cwd: string,
    gitCommonDir: string,
  ) {
    const hostEnv = yield* HostProcess.Environment;
    const inherited = (name: string) => hostEnv[name];
    const override = (name: string, value: string | undefined) => ({ [name]: value });

    const operation = "GitVcsDriver.statusFetchSshEnv";
    const args = [
      "--git-dir",
      gitCommonDir,
      "config",
      "--includes",
      "--null",
      "--show-scope",
      "--get-regexp",
      "^(core\\.sshcommand|ssh\\.variant)$",
    ];
    const listed = yield* executeGit(operation, cwd, args, {
      allowNonZeroExit: true,
      // Only `git config` honors this selector. Fetch reads the normal config stack.
      env: override("GIT_CONFIG", undefined),
    });
    const unreadable = new GitCommandError({
      ...gitCommandContext({ operation, cwd, args }),
      detail: "Could not read SSH settings for background Git fetch.",
      exitCode: listed.exitCode,
    });
    const settings = new Map<string, string | null>();
    // Git exits 1 when neither key matches, even if tracing wrote to stderr.
    if (listed.exitCode !== 1 || listed.stdout !== "") {
      if (listed.exitCode !== 0 || listed.stdoutTruncated || !listed.stdout.endsWith("\0")) {
        return yield* unreadable;
      }
      const records = listed.stdout.slice(0, -1).split("\0");
      if (records.length % 2 !== 0) return yield* unreadable;
      for (let index = 0; index < records.length; index += 2) {
        const scope = records[index];
        if (scope !== "system" && scope !== "global" && scope !== "command") continue;
        const record = records[index + 1]!;
        const separator = record.indexOf("\n");
        if (separator < 0) {
          settings.set(record, null);
        } else {
          settings.set(record.slice(0, separator), record.slice(separator + 1));
        }
      }
    }

    // Pin both values in the environment so later config reads cannot pick up repository settings.
    // Legacy GIT_SSH is an executable path, while GIT_SSH_COMMAND accepts shell syntax.
    const command = inherited("GIT_SSH_COMMAND") ?? settings.get("core.sshcommand");
    const variant = inherited("GIT_SSH_VARIANT") ?? settings.get("ssh.variant");
    if (command === null || variant === null) return yield* unreadable;
    const legacy = inherited("GIT_SSH");
    const executable = legacy ?? "ssh";
    const fallback = /^[\w./:+-]+$/.test(executable)
      ? executable
      : `'${executable.replaceAll("'", "'\\''")}'`;
    return {
      ...override("GIT_SSH_COMMAND", command ?? fallback),
      ...override("GIT_SSH_VARIANT", variant ?? "auto"),
    };
  });

  // Fetch never moves an existing `<remote>/HEAD` (before Git 2.48 nothing can make it), so a
  // remote that changed its default branch kept the old one here. Only the background poll is
  // throttled; an explicit fetch always asks.
  const refreshRemoteHead = Effect.fn("GitVcsDriver.refreshRemoteHead")(
    function* (gitCommonDir: string, remoteName: string, backgroundSshEnv?: NodeJS.ProcessEnv) {
      const key = `${gitCommonDir}\0${remoteName}`;
      const now = yield* Clock.currentTimeMillis;
      const last = remoteHeadRefreshedAt.get(key);
      if (
        backgroundSshEnv !== undefined &&
        last !== undefined &&
        now - last < Duration.toMillis(REMOTE_HEAD_REFRESH_INTERVAL)
      ) {
        return;
      }
      remoteHeadRefreshedAt.delete(key);
      remoteHeadRefreshedAt.set(key, now);
      if (remoteHeadRefreshedAt.size > STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY) {
        const oldestKey = remoteHeadRefreshedAt.keys().next().value;
        if (oldestKey !== undefined) remoteHeadRefreshedAt.delete(oldestKey);
      }
      const fetchCwd =
        path.basename(gitCommonDir) === ".git" ? path.dirname(gitCommonDir) : gitCommonDir;
      const gitDirArgs = ["--git-dir", gitCommonDir];
      const before = yield* resolveDefaultBranchName(fetchCwd, remoteName, gitDirArgs);
      // `set-head --auto` rewrites `<remote>/HEAD` and appends to its reflog even when the
      // default is unchanged, so every poll would dirty the repository. Ask first.
      const remoteHead = yield* executeGit(
        "GitVcsDriver.refreshRemoteHead",
        fetchCwd,
        [...gitDirArgs, "ls-remote", "--symref", "--", remoteName, "HEAD"],
        {
          allowNonZeroExit: true,
          env: { ...STATUS_UPSTREAM_REFRESH_ENV, ...backgroundSshEnv },
          timeoutMs: Duration.toMillis(STATUS_UPSTREAM_REFRESH_TIMEOUT),
        },
      );
      if (remoteHead.exitCode !== 0) return;
      const remoteDefault = /^ref: refs\/heads\/(.+)\tHEAD$/m.exec(remoteHead.stdout)?.[1];
      if (remoteDefault === before) return;
      if (remoteDefault !== undefined) {
        // Fails without writing when the remote's new default has not been fetched yet.
        yield* executeGit(
          "GitVcsDriver.refreshRemoteHead",
          fetchCwd,
          [...gitDirArgs, "remote", "set-head", "--", remoteName, remoteDefault],
          { allowNonZeroExit: true },
        );
      } else {
        // Without a symref, `set-head --auto` guesses the default from object IDs. Skip it
        // while the current default still points where the remote's HEAD does.
        const remoteHeadId = /^([0-9a-f]+)\tHEAD$/m.exec(remoteHead.stdout)?.[1];
        if (remoteHeadId === undefined) return;
        if (before !== null) {
          const local = yield* executeGit(
            "GitVcsDriver.refreshRemoteHead",
            fetchCwd,
            [...gitDirArgs, "rev-parse", "--verify", "--quiet", `refs/remotes/${remoteName}/HEAD`],
            { allowNonZeroExit: true },
          );
          if (local.exitCode === 0 && trimAsciiWhitespace(local.stdout) === remoteHeadId) return;
        }
        yield* executeGit(
          "GitVcsDriver.refreshRemoteHead",
          fetchCwd,
          [...gitDirArgs, "remote", "set-head", "--auto", "--", remoteName],
          {
            allowNonZeroExit: true,
            env: { ...STATUS_UPSTREAM_REFRESH_ENV, ...backgroundSshEnv },
            timeoutMs: Duration.toMillis(STATUS_UPSTREAM_REFRESH_TIMEOUT),
          },
        );
      }
      if ((yield* resolveDefaultBranchName(fetchCwd, remoteName, gitDirArgs)) === before) return;
      yield* invalidateListRefsSnapshots(gitCommonDir, currentListRefsGeneration(gitCommonDir));
      yield* Cache.invalidate(defaultBranchCache, gitCommonDir);
    },
    (effect) => Effect.ignore(effect),
  );

  const FETCH_REFERENCE_TRANSACTION_HOOK = [
    "#!/bin/sh",
    'test "$1" = prepared || exit 0',
    "read -r _ || exit 0",
    "cat >/dev/null",
    'test -n "$T3CODE_FETCH_SOURCE_OBJECTS" && test -n "$T3CODE_FETCH_TARGET_OBJECTS" || exit 1',
    'if test -n "$T3CODE_FETCH_REFS_MOVED"; then : > "$T3CODE_FETCH_REFS_MOVED" || exit 1; fi',
    'cd -- "$T3CODE_FETCH_SOURCE_OBJECTS" || exit 1',
    // A pack's index goes last: Git reads a pack as soon as it sees the index. A link or
    // copy, not a rename: Git for Windows may still hold the file open.
    "for f in pack/pack-*.pack pack/pack-*.rev pack/pack-*.promisor [0-9a-f][0-9a-f]/* pack/pack-*.idx; do",
    '  test -f "$f" || continue',
    '  test -e "$T3CODE_FETCH_TARGET_OBJECTS/$f" && continue',
    '  t="$T3CODE_FETCH_TARGET_OBJECTS/${f%/*}/tmp_t3code_${f##*/}"',
    '  mkdir -p "$T3CODE_FETCH_TARGET_OBJECTS/${f%/*}" || exit 1',
    '  ln "$f" "$T3CODE_FETCH_TARGET_OBJECTS/$f" 2>/dev/null || { cp "$f" "$t" && mv "$t" "$T3CODE_FETCH_TARGET_OBJECTS/$f"; } || exit 1',
    "done",
    "",
  ].join("\n");

  const sharedFetchHooksLock = yield* Semaphore.make(1);
  let sharedFetchHooksDir: string | null | undefined = undefined;

  const writeFetchHook = Effect.fnUntraced(function* (hooksDir: string) {
    const hook = path.join(hooksDir, "reference-transaction");
    yield* fileSystem.writeFileString(hook, FETCH_REFERENCE_TRANSACTION_HOOK);
    yield* fileSystem.chmod(hook, 0o755);
    return hook;
  });

  // Git skips a hook it may not execute (a noexec mount) and moves the refs all the same,
  // so the hook has to be seen to start first.
  const hookStarts = (hook: string, cwd: string) =>
    commandSpawner
      .spawn(
        ChildProcess.make(hook, [], {
          cwd,
          env: {},
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        }),
      )
      .pipe(
        Effect.flatMap((child) => child.exitCode),
        Effect.scoped,
        Effect.timeoutOption(PUSH_HOOKS_START_TIMEOUT),
        Effect.map((exitCode) => Option.isSome(exitCode) && exitCode.value === 0),
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          () => Effect.succeed(false),
        ),
      );

  // Cache one probed hook script per driver instance to avoid per-fetch executable scans.
  const resolveSharedFetchHooksDir = Effect.fnUntraced(function* () {
    if (typeof sharedFetchHooksDir === "string") {
      const exists = yield* fileSystem
        .exists(path.join(sharedFetchHooksDir, "reference-transaction"))
        .pipe(Effect.orElseSucceed(() => false));
      if (exists) return sharedFetchHooksDir;
      sharedFetchHooksDir = undefined;
    }
    if (sharedFetchHooksDir === null) return null;

    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const dir = yield* fileSystem
          .makeTempDirectory({ prefix: "t3code-fetch-hooks-" })
          .pipe(Effect.catchCause(() => Effect.succeed(null)));
        if (dir === null) {
          sharedFetchHooksDir = null;
          return null;
        }
        const removeDir = fileSystem
          .remove(dir, { recursive: true, force: true })
          .pipe(Effect.ignore);
        const ready = yield* restore(
          writeFetchHook(dir).pipe(Effect.flatMap((hook) => hookStarts(hook, dir))),
        ).pipe(
          Effect.onInterrupt(() => removeDir),
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            () => Effect.succeed(false),
          ),
        );
        if (ready) {
          yield* Scope.addFinalizer(serviceScope, removeDir);
          sharedFetchHooksDir = dir;
          return dir;
        }
        yield* removeDir;
        sharedFetchHooksDir = null;
        return null;
      }),
    );
  }, sharedFetchHooksLock.withPermits(1));

  const fetchRemoteForStatus = Effect.fn("GitVcsDriver.fetchRemoteForStatus.wait")(function* (
    gitCommonDir: string,
    remoteName: string,
  ) {
    const fetchCwd =
      path.basename(gitCommonDir) === ".git" ? path.dirname(gitCommonDir) : gitCommonDir;
    const fetchArgs = (mode: "--dry-run" | "--quiet") => [
      "--git-dir",
      gitCommonDir,
      "fetch",
      mode,
      "--no-tags",
      // FETCH_HEAD is written without a lock; overlapping a user's `git pull` makes that pull fail.
      "--no-write-fetch-head",
      "--",
      remoteName,
    ];
    const objectsPath = path.join(gitCommonDir, "objects");
    const runStatusFetch = (operation: string, args: readonly string[], env: NodeJS.ProcessEnv) =>
      executeGitWithStableDiagnostics(operation, fetchCwd, args, {
        env,
        allowNonZeroExit: true,
        timeoutMs: Duration.toMillis(STATUS_UPSTREAM_FETCH_TIMEOUT),
      }).pipe(
        Effect.flatMap((result) => {
          if (result.exitCode === 0) return Effect.succeed(result);
          const reason = classifyGitFailure(result.stderr);
          const error = new GitCommandError({
            operation,
            command: "git fetch",
            cwd: fetchCwd,
            ...(reason === null ? {} : { reason }),
            detail: fetchFailureDetail(result.stderr) ?? gitFailureDetail(reason),
            ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
            stdoutLength: result.stdout.length,
            stderrLength: result.stderr.length,
          });
          return Effect.fail({
            _tag: "StatusFetchFailure" as const,
            error,
            retryReason: fetchRetryReason(result.stderr),
          });
        }),
      );
    // A failed or killed fetch leaves its partial `tmp_pack_*` behind, and nothing tells it apart
    // from another Git process's. So the download goes to a directory only this fetch writes to,
    // named like Git's own quarantine so `git gc` prunes one a crash left. Refs must not point at
    // objects the repository does not hold yet.
    const isolatedFetch = Effect.acquireUseRelease(
      fileSystem.makeTempDirectory({ directory: objectsPath, prefix: "tmp_objdir-t3code-" }),
      Effect.fnUntraced(function* (privateObjects) {
        const sshEnv = yield* statusFetchSshEnv(fetchCwd, gitCommonDir);
        // We clear inherited GIT_ALTERNATE_OBJECT_DIRECTORIES. Only this file can start
        // an alternates chain, and Git must resolve it again if a nested alternate changes.
        const hasAlternates = yield* fileSystem
          .exists(path.join(objectsPath, "info", "alternates"))
          .pipe(Effect.orElseSucceed(() => true));
        const objectDirectories = hasAlternates
          ? yield* runGitStdout("GitVcsDriver.fetchRemoteForStatus.alternates", fetchCwd, [
              "--git-dir",
              gitCommonDir,
              "count-objects",
              "-v",
            ])
          : "";
        const fetchEnv = (writableObjects: string, hookEnv?: NodeJS.ProcessEnv) => ({
          ...STATUS_UPSTREAM_REFRESH_ENV,
          ...sshEnv,
          ...privateObjectDirectoryEnv(writableObjects, objectsPath, objectDirectories),
          ...hookEnv,
        });
        // A repository nobody has listed refs for has no snapshot to replace, so it takes no
        // snapshot cache slot.
        const invalidateRefs = Effect.suspend(() =>
          listRefsEpochByCommonDir.has(gitCommonDir)
            ? invalidateListRefsSnapshots(gitCommonDir, currentListRefsGeneration(gitCommonDir))
            : Effect.sync(() => bumpListRefsGeneration(gitCommonDir)),
        );
        // One fetch both downloads and moves the refs, so a remote that moves on in between
        // cannot fail it. Its reference-transaction hook adopts the download once Git has locked
        // the refs and before it moves them, so no ref points at an object the repository lacks.
        // Later `-c` wins, so the repository's own hooks still do not run.
        const resolveFetchHooks = Effect.gen(function* () {
          if (!(yield* gitAtLeast(fetchCwd, 28))) return null;
          const sharedHooks = yield* resolveSharedFetchHooksDir();
          if (sharedHooks !== null) return sharedHooks;
          const privateHooks = path.join(privateObjects, "hooks");
          yield* fileSystem.makeDirectory(privateHooks);
          const hook = yield* writeFetchHook(privateHooks);
          return (yield* hookStarts(hook, privateObjects)) ? privateHooks : null;
        });
        const hooks = yield* resolveFetchHooks;
        if (hooks !== null) {
          // Each refs invalidation republishes status and resets idle poll backoff, so a fetch that
          // moved nothing must not cause one.
          const refsMoved = path.join(privateObjects, "refs-moved");
          yield* runStatusFetch(
            "GitVcsDriver.fetchRemoteForStatus",
            ["-c", `core.hooksPath=${hooks}`, ...fetchArgs("--quiet")],
            fetchEnv(privateObjects, {
              T3CODE_FETCH_SOURCE_OBJECTS: privateObjects,
              T3CODE_FETCH_TARGET_OBJECTS: objectsPath,
              T3CODE_FETCH_REFS_MOVED: refsMoved,
            }),
          ).pipe(
            // Keeps what a failed fetch finished downloading, so the next poll need not again.
            Effect.ensuring(
              adoptPrivateObjects(privateObjects, objectsPath).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Could not adopt a background Git fetch's objects", cause),
                ),
              ),
            ),
            // A fetch may have moved some refs before returning an error.
            Effect.onExit((exit) =>
              Exit.isFailure(exit)
                ? invalidateRefs
                : fileSystem.exists(refsMoved).pipe(
                    Effect.orElseSucceed(() => true),
                    Effect.flatMap((moved) => (moved ? invalidateRefs : Effect.void)),
                  ),
            ),
          );
          return sshEnv;
        }
        const { stderr } = yield* runStatusFetch(
          "GitVcsDriver.fetchRemoteForStatus.download",
          fetchArgs("--dry-run"),
          fetchEnv(privateObjects),
        );
        yield* adoptPrivateObjects(privateObjects, objectsPath);
        // A dry run names each ref it would move on stderr and is silent when none would.
        if (stderr.trim() === "") return sshEnv;
        // This fetch may only move refs to objects the repository now holds. If the remote moved
        // on since the dry run it would download, so it gets an object directory where `pack` is
        // a file and every transfer is a pack: it then fails, moves nothing, and the next poll
        // downloads. Git reports the unreadable `pack` on stderr and carries on.
        const sealedObjects = path.join(privateObjects, "sealed");
        yield* fileSystem.makeDirectory(sealedObjects);
        yield* fileSystem.writeFileString(path.join(sealedObjects, "pack"), "");
        yield* runStatusFetch(
          "GitVcsDriver.fetchRemoteForStatus",
          ["-c", "fetch.unpackLimit=1", ...fetchArgs("--quiet")],
          fetchEnv(sealedObjects),
        ).pipe(Effect.ensuring(invalidateRefs));
        return sshEnv;
      }),
      (privateObjects) =>
        fileSystem
          .remove(privateObjects, { recursive: true, force: true })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning(
                "Could not remove a background Git fetch's object directory",
                cause,
              ),
            ),
          ),
    ).pipe(
      // A background poll must not start the repository's hooks (e.g. reference-transaction).
      Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "none" }),
      Effect.retry({
        times: 1,
        while: (failure) => failure._tag === "StatusFetchFailure" && failure.retryReason !== null,
      }),
      Effect.mapError((failure) =>
        failure._tag === "StatusFetchFailure" ? failure.error : failure,
      ),
      Effect.mapError((error) =>
        error._tag === "GitCommandError"
          ? error
          : new GitCommandError({
              operation: "GitVcsDriver.fetchRemoteForStatus",
              command: "git fetch",
              cwd: fetchCwd,
              detail: "Background Git fetch could not use its object directory.",
              cause: error,
            }),
      ),
    );
    const key = `${gitCommonDir}\0${remoteName}`;
    const failure = statusRemoteRefreshFailures.get(key);
    if (failure && (yield* Clock.currentTimeMillis) < failure.retryAt) return;
    const fiber = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const pending = statusFetches.get(key);
        if (pending) return pending.fiber;
        const claimed = yield* Deferred.make<void>();
        const finished = yield* Deferred.make<boolean>();
        const state: StatusFetchState = { phase: "queued", claimed, finished };
        // Frequent poll deadlines and disconnected clients must not interrupt a
        // healthy writer. A separate safety limit prevents a hung transport from
        // occupying its worker slot indefinitely.
        const fetch = isolatedFetch.pipe(
          Effect.tap((sshEnv) => refreshRemoteHead(gitCommonDir, remoteName, sshEnv)),
          Effect.tap(() =>
            Clock.currentTimeMillis.pipe(
              Effect.tap((now) => Effect.sync(() => rememberStatusRemoteRefreshSuccess(key, now))),
            ),
          ),
          Effect.asVoid,
          Effect.tapError(() => recordStatusRemoteRefreshFailure(key)),
          Effect.tapCause((cause) => Effect.logWarning("Background Git fetch failed", cause)),
        );
        const started = yield* Effect.raceFirst(
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              if (state.phase !== "queued") return false;
              state.phase = "running";
              yield* restore(fetch);
              return true;
            }),
          ).pipe(statusFetchProcesses.withPermits(1)),
          Deferred.await(claimed).pipe(Effect.as(false)),
        ).pipe(
          Effect.flatMap((completed) =>
            completed
              ? Effect.void
              : Deferred.await(finished).pipe(
                  Effect.flatMap((succeeded) =>
                    succeeded ? Effect.void : fetch.pipe(statusFetchProcesses.withPermits(1)),
                  ),
                ),
          ),
          Effect.onExit(() =>
            Effect.sync(() => {
              if (statusFetches.get(key)?.state === state) statusFetches.delete(key);
            }),
          ),
          Effect.forkIn(serviceScope, { startImmediately: false, uninterruptible: false }),
        );
        statusFetches.set(key, { state, fiber: started });
        return started;
      }),
    );
    yield* Effect.annotateCurrentSpan("statusFetch.joining", true);
    const result = yield* Fiber.join(fiber).pipe(
      Effect.timeoutOption(STATUS_UPSTREAM_REFRESH_TIMEOUT),
    );
    if (Option.isNone(result)) {
      yield* Effect.logDebug(
        "Background Git fetch is still running; using the last fetched references.",
      );
      return;
    }
    yield* scheduleFetchedObjectsRepack(gitCommonDir);
  });

  const resolveGitCommonDirOutput = Effect.fn("resolveGitCommonDirOutput", {
    attributes: routineSpan,
  })(function* (cwd: string, commonDirOutput: string) {
    // Git reports relative paths from the physical cwd, which can differ from a symlink.
    const physicalCwd = yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => cwd));
    const resolvedGitCommonDir = path.isAbsolute(commonDirOutput)
      ? path.normalize(commonDirOutput)
      : path.resolve(physicalCwd, commonDirOutput);
    return yield* fileSystem
      .realPath(resolvedGitCommonDir)
      .pipe(Effect.orElseSucceed(() => resolvedGitCommonDir));
  });

  const readGitCommonDir = Effect.fn("readGitCommonDir", { attributes: routineSpan })(function* (
    cwd: string,
  ) {
    const commonDirResult = yield* executeGitWithStableDiagnostics(
      "GitVcsDriver.resolveRepositoryPaths.commonDir",
      cwd,
      ["rev-parse", "--git-common-dir"],
      {
        timeoutMs: 5_000,
        allowNonZeroExit: true,
      },
    );
    if (commonDirResult.exitCode !== 0) {
      const stderr = commonDirResult.stderr.trim();
      if (isNonRepositoryGitStderr(stderr)) {
        return null;
      }
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.resolveRepositoryPaths.commonDir",
          cwd,
          args: ["rev-parse", "--git-common-dir"],
        }),
        detail: "Failed to resolve the Git common directory.",
        exitCode: commonDirResult.exitCode,
        stdoutLength: commonDirResult.stdout.length,
        stderrLength: commonDirResult.stderr.length,
      });
    }

    return yield* resolveGitCommonDirOutput(cwd, commonDirResult.stdout.replace(/\n$/, ""));
  });

  const normalizeWorktreeRootOutput = (cwd: string, output: string) =>
    output.length > 0
      ? path.normalize(path.isAbsolute(output) ? output : path.resolve(cwd, output))
      : null;

  const readWorktreeRoot = Effect.fn("readWorktreeRoot")(function* (cwd: string) {
    const result = yield* executeGit(
      "GitVcsDriver.resolveRepositoryPaths.worktreeRoot",
      cwd,
      ["rev-parse", "--show-toplevel"],
      {
        timeoutMs: 5_000,
        allowNonZeroExit: true,
      },
    );
    // Git terminates --show-toplevel with exactly one "\n" on every platform (stdout is
    // binary mode on Windows). Whitespace before it belongs to the path and must survive,
    // because this root becomes the editor target for every repository-relative status path.
    const output = result.stdout.endsWith("\n") ? result.stdout.slice(0, -1) : result.stdout;
    return result.exitCode === 0 ? normalizeWorktreeRootOutput(cwd, output) : null;
  });

  const readCurrentBranch = (operation: string, cwd: string) =>
    executeGit(operation, cwd, ["symbolic-ref", "--quiet", "HEAD"], {
      timeoutMs: 5_000,
      allowNonZeroExit: true,
    }).pipe(
      Effect.map((result) => (result.exitCode === 0 ? branchNameFromHeadRef(result.stdout) : null)),
    );

  const resolveRepositoryPathsUncached = Effect.fn("resolveRepositoryPathsUncached")(function* (
    cwd: string,
  ) {
    const layout = yield* executeGitWithStableDiagnostics(
      "GitVcsDriver.resolveRepositoryPaths.layout",
      cwd,
      ["rev-parse", "--git-common-dir", "--show-toplevel"],
      { timeoutMs: 5_000, allowNonZeroExit: true },
    );
    // --show-toplevel fails outside a work tree (a bare repository), and a newline in either
    // path splits the output further; both fall back to separate reads.
    const fields = layout.stdout.replace(/\n$/, "").split("\n");
    const [commonDirOutput, worktreeRootOutput] =
      layout.exitCode === 0 && fields.length === 2 && fields.every((field) => field.length > 0)
        ? fields
        : [];
    const gitCommonDir =
      commonDirOutput === undefined
        ? yield* readGitCommonDir(cwd)
        : yield* resolveGitCommonDirOutput(cwd, commonDirOutput);
    if (gitCommonDir === null) return null;
    const worktreeRoot =
      worktreeRootOutput !== undefined
        ? normalizeWorktreeRootOutput(cwd, worktreeRootOutput)
        : layout.exitCode === 0
          ? yield* readWorktreeRoot(cwd)
          : null;
    // Git reports physical roots, so resolve project aliases before comparing.
    const isAtRepositoryRoot =
      worktreeRoot === null
        ? undefined
        : yield* fileSystem.realPath(cwd).pipe(
            Effect.map((physicalCwd) => path.relative(worktreeRoot, physicalCwd) === ""),
            Effect.orElseSucceed(() => undefined),
          );

    return {
      gitCommonDir,
      worktreeRoot,
      isAtRepositoryRoot,
    } satisfies GitRepositoryPaths;
  });

  const repositoryPathsCache = yield* Cache.makeWith(
    (cwd: string) => resolveRepositoryPathsUncached(cwd),
    {
      capacity: REPOSITORY_PATHS_CACHE_CAPACITY,
      timeToLive: Exit.match({
        onSuccess: (repositoryPaths) =>
          repositoryPaths === null ? NON_REPOSITORY_PATHS_CACHE_TTL : REPOSITORY_PATHS_CACHE_TTL,
        onFailure: () => Duration.zero,
      }),
    },
  );
  const repositoryPathsRefreshCache = yield* Cache.makeWith(
    (cwd: string) =>
      Cache.invalidate(repositoryPathsCache, cwd).pipe(
        Effect.andThen(Cache.get(repositoryPathsCache, cwd)),
      ),
    {
      capacity: REPOSITORY_PATHS_CACHE_CAPACITY,
      timeToLive: Exit.match({
        onSuccess: (repositoryPaths) =>
          repositoryPaths === null
            ? NON_REPOSITORY_PATHS_CACHE_TTL
            : REPOSITORY_PATHS_REFRESH_COALESCE_TTL,
        onFailure: () => Duration.zero,
      }),
    },
  );
  const normalizeRepositoryPathsCacheKey = (cwd: string) => path.normalize(path.resolve(cwd));
  const resolveRepositoryPaths = (cwd: string, refresh = false) => {
    const cacheKey = normalizeRepositoryPathsCacheKey(cwd);
    return Cache.get(refresh ? repositoryPathsRefreshCache : repositoryPathsCache, cacheKey);
  };

  const resolveReviewRepository = Effect.fn("resolveReviewRepository")(function* (
    cwd: string,
    needsCurrentBranch: boolean,
  ) {
    // A cached layout outlives a removed cwd, which must still read as a missing cwd.
    if (
      !needsCurrentBranch &&
      !(yield* fileSystem.exists(cwd).pipe(Effect.orElseSucceed(() => true)))
    ) {
      return null;
    }
    const repository = yield* resolveRepositoryPaths(cwd);
    if (repository?.worktreeRoot == null) return null;
    // The cached branch outlives a checkout made outside T3 Code, so it is read fresh.
    const currentBranch = needsCurrentBranch
      ? yield* readCurrentBranch("GitVcsDriver.review.currentBranch", cwd)
      : null;
    return { worktreeRoot: repository.worktreeRoot, currentBranch };
  });

  const defaultBranchCache = yield* Cache.makeWith(
    (gitCommonDir: string) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fetchCwd =
          path.basename(gitCommonDir) === ".git" ? path.dirname(gitCommonDir) : gitCommonDir;
        return yield* resolvePrimaryDefaultBranchName(fetchCwd, ["--git-dir", gitCommonDir]);
      }),
    {
      capacity: 2_048,
      timeToLive: Exit.match({
        onSuccess: () => STATUS_DEFAULT_BRANCH_CACHE_TTL,
        onFailure: () => Duration.zero,
      }),
    },
  );
  const primaryRemoteExistsCache = yield* Cache.makeWith(
    (gitCommonDir: string) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fetchCwd =
          path.basename(gitCommonDir) === ".git" ? path.dirname(gitCommonDir) : gitCommonDir;
        return yield* executeGit(
          "GitVcsDriver.statusDetails.primaryRemoteExists",
          fetchCwd,
          ["--git-dir", gitCommonDir, "remote"],
          { allowNonZeroExit: true },
        ).pipe(Effect.map((result) => result.exitCode === 0 && result.stdout.length > 0));
      }),
    {
      capacity: 2_048,
      // A remote added outside T3 Code must show on the next status read, so only a hit is kept.
      timeToLive: Exit.match({
        onSuccess: (exists) => (exists ? STATUS_ORIGIN_EXISTS_CACHE_TTL : Duration.zero),
        onFailure: () => Duration.zero,
      }),
    },
  );
  const invalidateStatusStaticCaches = Effect.fn("GitVcsDriverCore.invalidateStatusStaticCaches")(
    function* (cwd: string, gitCommonDir?: string | null) {
      const commonDir =
        gitCommonDir === undefined
          ? yield* readGitCommonDir(cwd).pipe(
              Effect.catchTags({ GitCommandError: () => Effect.succeed(null) }),
            )
          : gitCommonDir;
      const cacheKey = commonDir ?? normalizeRepositoryPathsCacheKey(cwd);
      yield* Cache.invalidate(defaultBranchCache, cacheKey);
      yield* Cache.invalidate(primaryRemoteExistsCache, cacheKey);
    },
  );

  const resolveGitCommonDir = Effect.fn("resolveGitCommonDir")(function* (cwd: string) {
    const repositoryPaths = yield* resolveRepositoryPaths(cwd);
    if (repositoryPaths !== null) {
      return repositoryPaths.gitCommonDir;
    }
    return yield* new GitCommandError({
      ...gitCommandContext({
        operation: "GitVcsDriver.resolveGitCommonDir",
        cwd,
        args: ["rev-parse", "--git-common-dir"],
      }),
      detail: "Cannot resolve a Git common directory outside a repository.",
    });
  });

  const statusRemoteRefreshFailures = new Map<string, { count: number; retryAt: number }>();
  const untrackedTotalsFailures = new Map<
    string,
    {
      readonly roots: string;
      readonly count: number;
      readonly retryAt: number;
      readonly detail: string;
    }
  >();
  // Bumped when status sees a cwd's untracked roots change. `keptSince` is the generation since which
  // no root was removed, so a listing that overlapped a removal cannot store a stale failure.
  const untrackedRootsGenerations = new Map<
    string,
    { readonly roots: string; readonly generation: number; readonly keptSince: number }
  >();
  let untrackedRootsGeneration = 0;
  // A failed scan keeps its backoff while every root it scanned is still untracked; a removed root
  // scans again, and added roots alone do not make the scan cheaper.
  const untrackedRootsKeyIncludes = (rootsKey: string, scannedRootsKey: string) => {
    if (scannedRootsKey.length === 0) return true;
    const roots = new Set(rootsKey.length === 0 ? [] : rootsKey.split("\0"));
    return scannedRootsKey.split("\0").every((root) => roots.has(root));
  };
  // Keyed by cwd: the HEAD and merge base whose totals diff failed, retried after a backoff.
  const branchTotalsDiffFailures = new Map<
    string,
    {
      readonly key: string;
      readonly count: number;
      readonly retryAt: number;
      readonly detail: string;
    }
  >();
  const statusRemoteRefreshFailureKey = (cacheKey: StatusRemoteRefreshCacheKey) =>
    `${cacheKey.gitCommonDir}\0${cacheKey.remoteName}`;
  // Keys that have completed at least one status fetch, and until when their refs are fresh.
  // Kept apart from the Cache so a poll can tell a stale value from one another poll is fetching.
  const statusRemoteRefreshSuccess = new Map<string, number>();
  const rememberStatusRemoteRefreshSuccess = (key: string, now: number) => {
    statusRemoteRefreshFailures.delete(key);
    statusRemoteRefreshSuccess.delete(key);
    statusRemoteRefreshSuccess.set(key, now + Duration.toMillis(STATUS_UPSTREAM_REFRESH_INTERVAL));
    if (statusRemoteRefreshSuccess.size > STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY) {
      const oldestKey = statusRemoteRefreshSuccess.keys().next().value;
      if (oldestKey !== undefined) statusRemoteRefreshSuccess.delete(oldestKey);
    }
  };
  const statusRemoteRefreshBackground = new Set<string>();
  const recordStatusRemoteRefreshFailure = Effect.fn(
    "GitVcsDriver.recordStatusRemoteRefreshFailure",
  )(function* (key: string) {
    const nextCount = (statusRemoteRefreshFailures.get(key)?.count ?? 0) + 1;
    const now = yield* Clock.currentTimeMillis;
    statusRemoteRefreshFailures.delete(key);
    statusRemoteRefreshFailures.set(key, {
      count: nextCount,
      retryAt: now + Duration.toMillis(statusUpstreamRefreshFailureCooldown(nextCount)),
    });
    if (statusRemoteRefreshFailures.size > STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY) {
      const oldestKey = statusRemoteRefreshFailures.keys().next().value;
      if (oldestKey !== undefined) {
        statusRemoteRefreshFailures.delete(oldestKey);
      }
    }
  });
  const refreshStatusRemoteCacheEntry = Effect.fn("refreshStatusRemoteCacheEntry")(function* (
    cacheKey: StatusRemoteRefreshCacheKey,
  ) {
    return yield* fetchRemoteForStatus(cacheKey.gitCommonDir, cacheKey.remoteName);
  });

  const statusRemoteRefreshCache = yield* Cache.makeWith(refreshStatusRemoteCacheEntry, {
    capacity: STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY,
    // Cache/back off failed fetches while status uses old refs; repeated mounts must not cause subprocess storms.
    timeToLive: (exit, cacheKey) =>
      Exit.isSuccess(exit)
        ? STATUS_UPSTREAM_REFRESH_INTERVAL
        : statusUpstreamRefreshFailureCooldown(
            statusRemoteRefreshFailures.get(statusRemoteRefreshFailureKey(cacheKey))?.count ?? 1,
          ),
  });

  const readBranchPickerRefs = Effect.fn("GitVcsDriver.readBranchPickerRefs")(
    function* (cwd: string) {
      if (!(yield* fileSystem.exists(cwd))) return null;
      const [refsResult, symbolicHead] = yield* Effect.all(
        [
          executeGit(
            "GitVcsDriver.readBranchPickerRefs",
            cwd,
            [
              "for-each-ref",
              "--format=%(objectname) %(refname) %(symref)",
              "refs/heads",
              "refs/remotes",
              "refs/tags",
            ],
            {
              allowNonZeroExit: true,
              maxOutputBytes: REF_SNAPSHOT_MAX_OUTPUT_BYTES,
            },
          ),
          executeGit(
            "GitVcsDriver.readBranchPickerRefs",
            cwd,
            ["symbolic-ref", "--quiet", "HEAD"],
            { allowNonZeroExit: true },
          ),
        ],
        { concurrency: 2 },
      );
      if (refsResult.exitCode !== 0 || refsResult.stdoutTruncated) return null;
      // Exit 1 means detached HEAD; other failures require a full status read.
      if (symbolicHead.exitCode !== 0 && symbolicHead.exitCode !== 1) return null;
      let detachedHeadOid = "";
      if (symbolicHead.exitCode === 1) {
        const detachedHead = yield* executeGit(
          "GitVcsDriver.readBranchPickerRefs",
          cwd,
          ["rev-parse", "--verify", "--quiet", "HEAD"],
          { allowNonZeroExit: true },
        );
        if (detachedHead.exitCode !== 0) return null;
        detachedHeadOid = detachedHead.stdout;
      } else if (refsResult.stdout.length === 0) {
        return null;
      }
      // Deepening a shallow clone changes ancestry without moving refs.
      const gitCommonDir = yield* resolveGitCommonDir(cwd);
      const shallowPath = path.join(gitCommonDir, "shallow");
      const shallow = (yield* fileSystem.exists(shallowPath))
        ? yield* fileSystem.readFileString(shallowPath)
        : "";
      return `${refsResult.stdout}\0${symbolicHead.stdout}\0${detachedHeadOid}\0${shallow}`;
    },
    Effect.orElseSucceed(() => null),
  );

  const lastRefSnapshotByCwd = new Map<
    string,
    { readonly digest: string; readonly gitCommonDir: string }
  >();
  const readRefSnapshot: GitVcsDriver.GitVcsDriver["Service"]["readRefSnapshot"] = Effect.fn(
    "GitVcsDriver.readRefSnapshot",
  )(
    function* (cwd, refs) {
      const localRefs = refs ?? (yield* readBranchPickerRefs(cwd));
      const previous = lastRefSnapshotByCwd.get(cwd);
      if ((localRefs === null || refs !== undefined) && !(yield* fileSystem.exists(cwd))) {
        const knownCommonDir =
          previous?.gitCommonDir ??
          Option.getOrNull(
            yield* Cache.getOption(repositoryPathsCache, normalizeRepositoryPathsCacheKey(cwd)),
          )?.gitCommonDir;
        lastRefSnapshotByCwd.delete(cwd);
        if (knownCommonDir !== undefined) yield* invalidateListRefsSnapshot(cwd, knownCommonDir);
        return null;
      }
      const gitCommonDir = yield* resolveGitCommonDir(cwd);
      const worktrees =
        localRefs === null
          ? null
          : yield* Cache.get(worktreeBranchPathsCache, gitCommonDir).pipe(
              Effect.timeoutOption(5_000),
              Effect.map(Option.getOrNull),
            );
      const snapshot =
        localRefs === null || worktrees === null ? null : `${localRefs}\0${worktrees.stamp}`;
      // Clients reload the branch list when this changes or is missing, so a coalesced list read
      // before the change must not answer that reload.
      const snapshotDigest = snapshot === null ? null : yield* sha256Hex(snapshot);
      if (
        snapshotDigest === null ||
        previous?.digest !== snapshotDigest ||
        previous.gitCommonDir !== gitCommonDir
      ) {
        lastRefSnapshotByCwd.delete(cwd);
        if (snapshotDigest !== null)
          lastRefSnapshotByCwd.set(cwd, { digest: snapshotDigest, gitCommonDir });
        if (lastRefSnapshotByCwd.size > REPOSITORY_PATHS_CACHE_CAPACITY) {
          const oldestCwd = lastRefSnapshotByCwd.keys().next().value;
          if (oldestCwd !== undefined) lastRefSnapshotByCwd.delete(oldestCwd);
        }
        yield* invalidateListRefsSnapshots(gitCommonDir, currentListRefsGeneration(gitCommonDir));
      }
      return snapshot;
    },
    Effect.orElseSucceed(() => null),
  );

  const hasReadableTrackingRef = (cwd: string, headRef: string) => {
    if (!headRef.startsWith("refs/heads/")) return Effect.succeed(false);
    const branch = headRef.slice("refs/heads/".length);
    return executeGit(
      "GitVcsDriver.refreshStatusUpstreamIfStale.trackingRef",
      cwd,
      ["rev-parse", "--verify", "--quiet", `${branch}@{upstream}`],
      { allowNonZeroExit: true, timeoutMs: 5_000, routine: true },
    ).pipe(
      Effect.map((result) => result.exitCode === 0 && result.stdout.trim().length > 0),
      Effect.orElseSucceed(() => false),
    );
  };

  // Returns the upstream remote name it read, or undefined when it did not read one.
  // Polling reads use stale-while-revalidate: when old refs are already readable they return
  // immediately and refresh in the background; explicit/blocking readers still wait for the fetch.
  const refreshStatusUpstreamIfStale = Effect.fn("refreshStatusUpstreamIfStale")(function* (
    cwd: string,
    knownHeadRef?: string,
    options?: { readonly waitForRemote?: boolean },
  ) {
    if (Duration.isZero(yield* automaticFetchInterval)) return undefined;
    const headRef =
      knownHeadRef ??
      (yield* runGitStdout(
        "GitVcsDriver.refreshStatusUpstreamIfStale.headRef",
        cwd,
        ["symbolic-ref", "--quiet", "HEAD"],
        true,
      ).pipe(Effect.map(trimAsciiWhitespace)));
    if (headRef.length === 0) return undefined;
    const upstreamRemote = yield* executeGit(
      "GitVcsDriver.refreshStatusUpstreamIfStale.upstreamRemote",
      cwd,
      ["for-each-ref", "--format=%(upstream:remotename)", headRef],
      { allowNonZeroExit: true },
    );
    if (upstreamRemote.exitCode !== 0) return undefined;
    const remoteName = trimAsciiWhitespace(upstreamRemote.stdout);
    // Empty means no upstream; `.` means the upstream is a local branch.
    if (remoteName.length === 0 || remoteName === ".") return remoteName;
    const gitCommonDir = yield* resolveGitCommonDir(cwd);
    const cacheKey = new StatusRemoteRefreshCacheKey({ gitCommonDir, remoteName });
    if (options?.waitForRemote === false) {
      const failureKey = statusRemoteRefreshFailureKey(cacheKey);
      const fetchKey = `${gitCommonDir}\0${remoteName}`;
      const now = yield* Clock.currentTimeMillis;
      const freshUntil = statusRemoteRefreshSuccess.get(failureKey);
      if (freshUntil !== undefined && now < freshUntil) return remoteName;
      const failure = statusRemoteRefreshFailures.get(failureKey);
      if (failure && now < failure.retryAt) return remoteName;
      if (statusFetches.has(fetchKey) || statusRemoteRefreshBackground.has(fetchKey)) {
        return remoteName;
      }
      const hasStaleRemoteState =
        statusRemoteRefreshSuccess.has(failureKey) || (yield* hasReadableTrackingRef(cwd, headRef));
      if (hasStaleRemoteState) {
        // Detached from the caller and service-scoped: the fetch survives poll cancellations but
        // ends with the server. Cache/fetch state coalesces concurrent polls into one fetch.
        statusRemoteRefreshBackground.add(fetchKey);
        yield* Cache.get(statusRemoteRefreshCache, cacheKey).pipe(
          Effect.ignoreCause({ log: true }),
          Effect.ensuring(
            Effect.sync(() => {
              statusRemoteRefreshBackground.delete(fetchKey);
            }),
          ),
          Effect.forkIn(serviceScope, { startImmediately: true }),
        );
        return remoteName;
      }
    }
    yield* Cache.get(statusRemoteRefreshCache, cacheKey).pipe(Effect.ignore);
    if (!(yield* GitVcsDriver.AwaitStatusFetch)) return;
    // The cache returns after five seconds while the fetch keeps running.
    const pending = statusFetches.get(`${gitCommonDir}\0${remoteName}`);
    if (pending) yield* Fiber.await(pending.fiber);
    return remoteName;
  });

  const resolveDefaultBranchName = (
    cwd: string,
    remoteName: string,
    gitDirArgs: ReadonlyArray<string> = [],
  ): Effect.Effect<string | null, GitCommandError> =>
    executeGit(
      "GitVcsDriver.resolveDefaultBranchName",
      cwd,
      // Unlike `symbolic-ref`, this fails when the remote deleted the branch HEAD points at.
      [
        ...gitDirArgs,
        "rev-parse",
        "--verify",
        "--quiet",
        "--symbolic-full-name",
        `refs/remotes/${remoteName}/HEAD`,
      ],
      { allowNonZeroExit: true, routine: true },
    ).pipe(
      Effect.map((result) => {
        if (result.exitCode !== 0) {
          return null;
        }
        return parseDefaultBranchFromRemoteHeadRef(result.stdout, remoteName);
      }),
    );

  const remoteBranchExists: GitVcsDriver.GitVcsDriver["Service"]["remoteBranchExists"] = (input) =>
    executeGit(
      "GitVcsDriver.remoteBranchExists",
      input.cwd,
      ["show-ref", "--verify", "--quiet", `refs/remotes/${input.remoteName}/${input.refName}`],
      {
        allowNonZeroExit: true,
      },
    ).pipe(Effect.map((result) => result.exitCode === 0));

  const remoteExists: GitVcsDriver.GitVcsDriver["Service"]["remoteExists"] = (input) =>
    executeGit(
      "GitVcsDriver.remoteExists",
      input.cwd,
      ["remote", "get-url", "--", input.remoteName],
      {
        allowNonZeroExit: true,
      },
    ).pipe(Effect.map((result) => result.exitCode === 0));

  const originRemoteExists = (cwd: string): Effect.Effect<boolean, GitCommandError> =>
    remoteExists({ cwd, remoteName: "origin" });

  const listRemoteNames = (
    cwd: string,
    gitDirArgs: ReadonlyArray<string> = [],
  ): Effect.Effect<ReadonlyArray<string>, GitCommandError> =>
    runGitStdout("GitVcsDriver.listRemoteNames", cwd, [...gitDirArgs, "remote"]).pipe(
      Effect.map(parseRemoteNamesInGitOrder),
    );

  // Only the destination remote's prefix is dropped; `alice/fix` pushed to origin keeps its full name.
  const resolvePublishBranchName = (branchName: string, remoteName: string) =>
    parseRemoteRefWithRemoteNames(branchName, [remoteName])?.branchName ?? branchName;

  const hasAnyRemote = (cwd: string) =>
    resolveRepositoryPaths(cwd).pipe(
      Effect.orElseSucceed(() => null),
      Effect.flatMap((paths) =>
        paths === null
          ? listRemoteNames(cwd).pipe(Effect.map((remoteNames) => remoteNames.length > 0))
          : Cache.get(primaryRemoteExistsCache, paths.gitCommonDir),
      ),
    );

  // Local-only repositories are normal and status polls them, so the span succeeds with null.
  // Callers that need a remote fail in their own span.
  const findPrimaryRemoteName = Effect.fn("resolvePrimaryRemoteName")(function* (cwd: string) {
    if (!(yield* hasAnyRemote(cwd))) {
      return null;
    }
    if (yield* originRemoteExists(cwd)) {
      return "origin";
    }
    const [firstRemote] = yield* listRemoteNames(cwd);
    return firstRemote ?? null;
  });

  const resolvePrimaryDefaultBranchName = Effect.fn("GitVcsDriver.resolvePrimaryDefaultBranchName")(
    function* (
      cwd: string,
      gitDirArgs: ReadonlyArray<string> = [],
      knownOriginDefault?: string | null,
    ) {
      const originDefault =
        knownOriginDefault === undefined
          ? yield* resolveDefaultBranchName(cwd, "origin", gitDirArgs)
          : knownOriginDefault;
      if (originDefault !== null) return originDefault;
      const remoteNames = yield* listRemoteNames(cwd, gitDirArgs);
      const [firstRemote] = remoteNames;
      return firstRemote === undefined || remoteNames.includes("origin")
        ? null
        : yield* resolveDefaultBranchName(cwd, firstRemote, gitDirArgs);
    },
  );

  const resolvePrimaryRemoteName = (cwd: string) =>
    findPrimaryRemoteName(cwd).pipe(
      Effect.filterOrFail(
        (remoteName): remoteName is string => remoteName !== null,
        () =>
          new GitCommandError({
            ...gitCommandContext({
              operation: "GitVcsDriver.resolvePrimaryRemoteName",
              cwd,
              args: ["remote"],
            }),
            detail: "No git remote is configured for this repository.",
          }),
      ),
    );

  const resolveConfiguredPushRemoteName = Effect.fn("resolveConfiguredPushRemoteName")(function* (
    cwd: string,
    refName: string,
  ) {
    const branchPushRemote = yield* runGitStdout(
      "GitVcsDriver.resolvePushRemoteName.branchPushRemote",
      cwd,
      ["config", "--get", `branch.${refName}.pushRemote`],
      true,
    ).pipe(Effect.map(trimAsciiWhitespace));
    if (branchPushRemote.length > 0) {
      return branchPushRemote;
    }

    const pushDefaultRemote = yield* runGitStdout(
      "GitVcsDriver.resolvePushRemoteName.remotePushDefault",
      cwd,
      ["config", "--get", "remote.pushDefault"],
      true,
    ).pipe(Effect.map(trimAsciiWhitespace));
    return pushDefaultRemote.length > 0 ? pushDefaultRemote : null;
  });

  const resolvePushRemoteName = Effect.fn("resolvePushRemoteName")(function* (
    cwd: string,
    refName: string,
    fallbackRemoteName: string | null = null,
  ) {
    const configuredRemote = yield* resolveConfiguredPushRemoteName(cwd, refName);
    if (configuredRemote) {
      return configuredRemote;
    }

    if (fallbackRemoteName) {
      return fallbackRemoteName;
    }

    return yield* resolvePrimaryRemoteName(cwd).pipe(Effect.orElseSucceed(() => null));
  });

  // Deleting the local branch loses its push destination. Different tracked tips need a choice.
  const resolvePublishedBranchRef = Effect.fn("resolvePublishedBranchRef")(function* (
    cwd: string,
    branch: string,
  ) {
    const pushRemoteName = yield* resolveConfiguredPushRemoteName(cwd, branch).pipe(
      Effect.orElseSucceed(() => null),
    );
    const primaryRemoteName = yield* findPrimaryRemoteName(cwd).pipe(
      Effect.orElseSucceed(() => null),
    );
    const remoteNames = yield* listRemoteNames(cwd);
    const refNames = new Set<string>();
    const strippedRefNames = new Set<string>();
    for (const remoteName of [pushRemoteName, primaryRemoteName, ...remoteNames]) {
      if (remoteName === null || !remoteNames.includes(remoteName)) continue;
      refNames.add(`refs/remotes/${remoteName}/${branch}`);
      const stripped = resolvePublishBranchName(branch, remoteName);
      if (stripped !== branch) strippedRefNames.add(`refs/remotes/${remoteName}/${stripped}`);
    }
    // A remote-name prefix can be literal or stripped by T3's push. Different tips are ambiguous.
    let selected: { readonly refName: string; readonly sha: string } | null = null;
    for (const refName of new Set([...refNames, ...strippedRefNames])) {
      const commit = yield* executeGit(
        "GitVcsDriver.resolvePublishedBranchRef.hasCommit",
        cwd,
        ["rev-parse", "--verify", "--quiet", `${refName}^{commit}`],
        { allowNonZeroExit: true },
      );
      if (commit.exitCode !== 0) continue;
      const sha = trimAsciiWhitespace(commit.stdout);
      if (selected !== null && selected.sha !== sha) {
        return yield* new GitCommandError({
          operation: "GitVcsDriver.resolvePublishedBranchRef.ambiguous",
          command: "git rev-parse",
          cwd,
          detail: `The published refs '${selected.refName}' and '${refName}' have different commits. Recreate local branch '${branch}' from the intended ref, then retry.`,
        });
      }
      selected ??= { refName, sha };
    }
    return selected?.refName ?? null;
  });

  const remoteRefContainsHead = (cwd: string, remoteRef: string, head: string) =>
    executeGit(
      "GitVcsDriver.pushCurrentBranch.publishContainsHead",
      cwd,
      ["merge-base", "--is-ancestor", head, `refs/remotes/${remoteRef}`],
      { allowNonZeroExit: true },
    ).pipe(
      Effect.map((result) => result.exitCode === 0),
      Effect.orElseSucceed(() => false),
    );

  // The status fetch does not prune, so the tracking ref outlives a branch deleted elsewhere.
  // `ls-remote --exit-code` exits 2 only when the remote answers and has no such branch, and it
  // writes no ref: an unreachable remote proves nothing.
  const remoteBranchGone = Effect.fn("GitVcsDriver.pushCurrentBranch.remoteBranchGone")(
    function* (cwd: string, remoteName: string, branchName: string) {
      const result = yield* executeGitWithStableDiagnostics(
        "GitVcsDriver.pushCurrentBranch.remoteBranchGone",
        cwd,
        ["ls-remote", "--exit-code", "--heads", "--", remoteName, `refs/heads/${branchName}`],
        { timeoutMs: FETCH_REMOTE_TIMEOUT_MS, allowNonZeroExit: true },
      );
      if (result.exitCode === 2) return true;
      // The pattern also matches a longer ref that ends with it.
      return (
        result.exitCode === 0 &&
        !result.stdoutTruncated &&
        !result.stdout.split("\n").some((line) => line.endsWith(`\trefs/heads/${branchName}`))
      );
    },
    Effect.orElseSucceed(() => false),
  );

  // A fetch reads only the remote's first url, while a push writes every push URL (pushurl, else
  // each url). A fetched ref is evidence of the push destination only when those are the same one.
  const pushesOnlyToFetchUrl = Effect.fn("GitVcsDriver.pushesOnlyToFetchUrl")(
    function* (cwd: string, remoteName: string, expectedRepository?: string) {
      const [fetchUrl, pushUrls] = yield* Effect.all([
        runGitStdout("GitVcsDriver.pushesOnlyToFetchUrl.fetchUrl", cwd, [
          "remote",
          "get-url",
          "--",
          remoteName,
        ]),
        runGitStdout("GitVcsDriver.pushesOnlyToFetchUrl.pushUrls", cwd, [
          "remote",
          "get-url",
          "--push",
          "--all",
          "--",
          remoteName,
        ]),
      ]);
      // Preserve whitespace in URLs and reject ambiguous multiline fetch URLs.
      return (
        fetchUrl.endsWith("\n") &&
        !fetchUrl.slice(0, -1).includes("\n") &&
        pushUrls === fetchUrl &&
        (expectedRepository === undefined ||
          sourceControlDefinitions.repositoryKeyFromRemote(fetchUrl.slice(0, -1)) ===
            expectedRepository)
      );
    },
    Effect.orElseSucceed(() => false),
  );

  const ensureRemote: GitVcsDriver.GitVcsDriver["Service"]["ensureRemote"] = Effect.fn(
    "ensureRemote",
  )(function* (input) {
    const preferredName = sanitizeRemoteName(input.preferredName);
    const normalizedTargetUrl = sourceControlDefinitions.repositoryKeyFromRemote(input.url);
    const listRemoteFetchUrls = runGitStdout(
      "GitVcsDriver.ensureRemote.listRemoteUrls",
      input.cwd,
      ["remote", "-v"],
    ).pipe(Effect.map((stdout) => parseRemoteFetchUrls(stdout)));
    const findMatchingRemote = Effect.fn("GitVcsDriver.ensureRemote.findMatching")(function* (
      remoteFetchUrls: Map<string, string>,
    ) {
      for (const [remoteName, remoteUrl] of remoteFetchUrls) {
        if (sourceControlDefinitions.repositoryKeyFromRemote(remoteUrl) !== normalizedTargetUrl)
          continue;
        if (
          !input.requireMatchingPushUrl ||
          (yield* pushesOnlyToFetchUrl(input.cwd, remoteName, normalizedTargetUrl))
        ) {
          return remoteName;
        }
      }
      return undefined;
    });

    const remoteFetchUrls = yield* listRemoteFetchUrls;
    const existing = yield* findMatchingRemote(remoteFetchUrls);
    if (existing !== undefined) return existing;

    let remoteName = preferredName;
    let suffix = 1;
    while (remoteFetchUrls.has(remoteName)) {
      remoteName = `${preferredName}-${suffix}`;
      suffix += 1;
    }

    const addedRemote = yield* executeGitRetryingConfigLock(
      "GitVcsDriver.ensureRemote.add",
      input.cwd,
      ["remote", "add", "--", remoteName, input.url],
      { writesSharedConfig: true },
    ).pipe(
      Effect.as(remoteName),
      // A parallel launch for the same fork may have added it since the listing above.
      Effect.catch((error) =>
        listRemoteFetchUrls.pipe(
          Effect.flatMap(findMatchingRemote),
          Effect.filterOrFail(
            (added): added is string => added !== undefined,
            () => error,
          ),
        ),
      ),
    );
    if (
      input.requireMatchingPushUrl &&
      !(yield* pushesOnlyToFetchUrl(input.cwd, addedRemote, normalizedTargetUrl))
    ) {
      return yield* new GitCommandError({
        operation: "GitVcsDriver.ensureRemote",
        command: "git remote get-url",
        cwd: input.cwd,
        detail: "The private remote must push only to its expected fetch repository.",
      });
    }
    return addedRemote;
  });

  const resolveComparisonBaseRef = Effect.fn("resolveComparisonBaseRef")(function* (
    cwd: string,
    baseRef: string,
  ) {
    const comparisonRef =
      baseRef.startsWith("refs/heads/") || baseRef.startsWith("refs/remotes/")
        ? baseRef
        : baseRef.includes("/") && !baseRef.startsWith("refs/")
          ? `refs/remotes/${baseRef}`
          : null;
    if (comparisonRef === null) return null;
    const resolved = yield* executeGit(
      "GitVcsDriver.resolveComparisonBaseRef",
      cwd,
      ["show-ref", "--verify", "--quiet", comparisonRef],
      { allowNonZeroExit: true },
    );
    return resolved.exitCode === 0 ? { baseRef, comparisonRef } : null;
  });

  // Tracking may point to a different remote than the primary one. Resolve its
  // full ref so a similarly named local branch or tag cannot shadow it.
  const resolveTrackedRemoteBaseRef = Effect.fn("resolveTrackedRemoteBaseRef")(function* (
    cwd: string,
    refName: string,
  ) {
    const upstream = yield* executeGit(
      "GitVcsDriver.resolveTrackedRemoteBaseRef",
      cwd,
      ["rev-parse", "--symbolic-full-name", `${refName}@{upstream}`],
      { allowNonZeroExit: true },
    );
    const comparisonRef = trimAsciiWhitespace(upstream.stdout);
    if (upstream.exitCode !== 0 || !comparisonRef.startsWith("refs/remotes/")) return null;
    return { baseRef: comparisonRef.slice("refs/remotes/".length), comparisonRef };
  });

  const findBaseBranchForNoUpstream = Effect.fn("resolveBaseBranchForNoUpstream")(function* (
    cwd: string,
    refName: string,
    options?: { readonly allowRemoteOfCurrent?: boolean },
    trace?: { dependsOnRemoteOfCurrent: boolean; degraded: boolean },
  ) {
    const configuredBaseRef = yield* readConfigValue(cwd, `branch.${refName}.t3-merge-base-ref`);
    if (
      configuredBaseRef?.startsWith("refs/heads/") ||
      configuredBaseRef?.startsWith("refs/remotes/")
    ) {
      const base = yield* resolveComparisonBaseRef(cwd, configuredBaseRef);
      if (base !== null) {
        const shortRef = configuredBaseRef.replace(/^refs\/remotes\//, "");
        return {
          ...base,
          baseRef: (yield* branchExists(cwd, shortRef)) ? configuredBaseRef : shortRef,
        };
      }
    }

    const configuredBaseBranch = (yield* readBranchBase(cwd, refName)) ?? "";
    const configuredBase = yield* resolveComparisonBaseRef(cwd, configuredBaseBranch);
    if (
      configuredBase !== null &&
      configuredBaseBranch.includes("/") &&
      !configuredBaseBranch.startsWith("refs/") &&
      (yield* branchExists(cwd, configuredBaseBranch))
    ) {
      const comparisonRef = `refs/heads/${configuredBaseBranch}`;
      return { baseRef: comparisonRef, comparisonRef };
    }
    if (configuredBase !== null) return configuredBase;
    if (configuredBaseBranch.length > 0 && configuredBaseBranch !== refName) {
      const trackedBase = yield* resolveTrackedRemoteBaseRef(cwd, configuredBaseBranch);
      if (trackedBase !== null) return trackedBase;
    }

    const primaryRemoteName = yield* findPrimaryRemoteName(cwd).pipe(
      Effect.orElseSucceed(() => {
        if (trace) trace.degraded = true;
        return null;
      }),
    );
    const candidates = [
      Effect.succeed(configuredBaseBranch),
      primaryRemoteName === null
        ? Effect.succeed(null)
        : resolveDefaultBranchName(cwd, primaryRemoteName),
      ...DEFAULT_BASE_BRANCH_CANDIDATES.map(Effect.succeed),
    ];

    for (const readCandidate of candidates) {
      const candidate = yield* readCandidate;
      if (!candidate) {
        continue;
      }

      const remotePrefix =
        primaryRemoteName && primaryRemoteName !== "origin" ? `${primaryRemoteName}/` : null;
      const normalizedCandidate = candidate.startsWith("origin/")
        ? candidate.slice("origin/".length)
        : remotePrefix && candidate.startsWith(remotePrefix)
          ? candidate.slice(remotePrefix.length)
          : candidate;
      if (normalizedCandidate.length === 0) {
        continue;
      }
      if (normalizedCandidate === refName) {
        // Without allowRemoteOfCurrent the answer it would have given here is unknown.
        if (trace) trace.dependsOnRemoteOfCurrent = true;
        if (options?.allowRemoteOfCurrent) {
          const trackedRemoteBase = yield* resolveTrackedRemoteBaseRef(cwd, refName);
          if (trackedRemoteBase !== null) return trackedRemoteBase;
          if (trace) trace.dependsOnRemoteOfCurrent = false;
          if (
            primaryRemoteName &&
            (yield* remoteBranchExists({
              cwd,
              remoteName: primaryRemoteName,
              refName: normalizedCandidate,
            }))
          ) {
            if (trace) trace.dependsOnRemoteOfCurrent = true;
            return {
              baseRef: `${primaryRemoteName}/${normalizedCandidate}`,
              comparisonRef: `refs/remotes/${primaryRemoteName}/${normalizedCandidate}`,
            };
          }
        }
        continue;
      }

      if (
        primaryRemoteName &&
        (yield* remoteBranchExists({
          cwd,
          remoteName: primaryRemoteName,
          refName: normalizedCandidate,
        }))
      ) {
        return {
          baseRef: `${primaryRemoteName}/${normalizedCandidate}`,
          comparisonRef: `refs/remotes/${primaryRemoteName}/${normalizedCandidate}`,
        };
      }

      if (yield* branchExists(cwd, normalizedCandidate)) {
        return {
          baseRef: normalizedCandidate,
          comparisonRef: `refs/heads/${normalizedCandidate}`,
        };
      }
    }

    return null;
  });

  // Base selection reads config, which refs exist and each remote's HEAD target, never where a ref
  // points, so commits and fetches keep the stamp. packed-refs names are re-read only when the file
  // changes (repack, packed delete); a loose ref shadowing a packed one adds no name. Reftable keeps
  // no names in files, so its table list's stat stands in for them.
  const packedRefNames = new Map<
    string,
    { readonly token: string; readonly hash: string; readonly names: ReadonlySet<string> }
  >();
  const sha256Hex = (text: string) =>
    Effect.map(digest.digest(Digest.sha256, new TextEncoder().encode(text)), Hex.encode);
  const readBaseBranchInputsStamp = Effect.fn("GitVcsDriverCore.readBaseBranchInputsStamp")(
    function* (cwd: string, gitCommonDir: string) {
      const effectiveConfig = yield* executeGit(
        "GitVcsDriver.readBaseBranchInputsStamp",
        cwd,
        ["config", "--list", "-z"],
        { allowNonZeroExit: true },
      );
      if (effectiveConfig.exitCode !== 0 || effectiveConfig.stdoutTruncated) return null;
      const statToken = (target: string) =>
        fileSystem.stat(target).pipe(
          Effect.map(
            (info) =>
              `${Option.getOrElse(info.ino, () => "")}:${info.size}:${Option.match(info.mtime, {
                onNone: () => "",
                onSome: (mtime) => mtime.getTime(),
              })}`,
          ),
          Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("-")),
        );
      const packedRefsPath = path.join(gitCommonDir, "packed-refs");
      const [packedToken, reftableToken] = yield* Effect.all(
        [statToken(packedRefsPath), statToken(path.join(gitCommonDir, "reftable", "tables.list"))],
        { concurrency: "unbounded" },
      );
      let packed = packedRefNames.get(gitCommonDir);
      if (packed?.token !== packedToken) {
        const contents =
          packedToken === "-"
            ? ""
            : yield* fileSystem
                .readFileString(packedRefsPath)
                .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("")));
        const names = contents
          .split("\n")
          .map((line) => line.slice(line.indexOf(" ") + 1))
          .filter((name) => name.startsWith("refs/heads/") || name.startsWith("refs/remotes/"));
        packed = {
          token: packedToken,
          hash: yield* sha256Hex(names.join("\0")),
          names: new Set(names),
        };
        packedRefNames.set(gitCommonDir, packed);
      }
      const remotesDirectory = path.join(gitCommonDir, "refs", "remotes");
      const directories = [path.join(gitCommonDir, "refs", "heads"), remotesDirectory];
      const looseNames: Array<string> = [];
      const remoteHeads: Array<string> = [];
      for (let index = 0; index < directories.length; index++) {
        const directory = directories[index]!;
        const entries = yield* fileSystem
          .readDirectoryEntries(directory)
          .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])));
        for (const entry of entries.toSorted((a, b) => a.name.localeCompare(b.name))) {
          const entryPath = path.join(directory, entry.name);
          if (entry.type === "Directory") {
            directories.push(entryPath);
            continue;
          }
          const name = path.relative(gitCommonDir, entryPath).split(path.sep).join("/");
          if (!packed.names.has(name)) looseNames.push(name);
          // A remote name may contain "/", so its HEAD can sit deeper than refs/remotes/<name>.
          if (entry.name === "HEAD" && directory.startsWith(remotesDirectory + path.sep)) {
            remoteHeads.push(entryPath);
          }
        }
      }
      const remoteHeadTargets = yield* Effect.forEach(
        remoteHeads,
        (head) =>
          fileSystem.readFileString(head).pipe(
            Effect.map((target) => `${head}=${target}`),
            Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(`${head}=-`)),
          ),
        { concurrency: "unbounded" },
      );
      // Hashed: names alone reach ~1 MB in busy repositories, and keys behind a stale stamp
      // linger in the cache until its capacity evicts them.
      return yield* sha256Hex(
        [
          effectiveConfig.stdout,
          packed.hash,
          reftableToken,
          ...looseNames,
          ...remoteHeadTargets,
        ].join("\0"),
      );
    },
  );
  const readCurrentBaseBranchInputsStamp = Effect.fnUntraced(function* (cwd: string) {
    const gitCommonDir = (yield* resolveRepositoryPaths(cwd).pipe(Effect.orElseSucceed(() => null)))
      ?.gitCommonDir;
    if (gitCommonDir === undefined) return null;
    return yield* readBaseBranchInputsStamp(cwd, gitCommonDir).pipe(
      Effect.orElseSucceed(() => null),
    );
  });
  // The stamp lives in the value, not the key: a key per stamp would leave every superseded
  // stamp's entry behind until capacity evicts it, since TTL only expires a key that is read again.
  const baseBranchCache = yield* Cache.makeWith(
    Effect.fnUntraced(function* (key: BaseBranchCacheKey) {
      const inputsStamp = yield* readCurrentBaseBranchInputsStamp(key.cwd);
      const trace = { dependsOnRemoteOfCurrent: false, degraded: false };
      const base = yield* findBaseBranchForNoUpstream(
        key.cwd,
        key.refName,
        { allowRemoteOfCurrent: key.allowRemoteOfCurrent },
        trace,
      );
      return { base, inputsStamp, ...trace };
    }),
    {
      capacity: 2_048,
      timeToLive: Exit.match({
        onSuccess: () => BASE_BRANCH_CACHE_TTL,
        onFailure: () => Duration.zero,
      }),
    },
  );
  const resolveBaseBranchForNoUpstream = Effect.fn("resolveBaseBranchForNoUpstream.cached")(
    function* (
      cwd: string,
      refName: string,
      options?: { readonly allowRemoteOfCurrent?: boolean },
    ) {
      const key = { cwd: normalizeRepositoryPathsCacheKey(cwd), refName };
      const allowRemoteOfCurrent = options?.allowRemoteOfCurrent === true;
      const cacheKey = new BaseBranchCacheKey({ ...key, allowRemoteOfCurrent });
      const cached = yield* Cache.getOption(baseBranchCache, cacheKey);
      if (Option.isSome(cached)) {
        const inputsStamp = yield* readCurrentBaseBranchInputsStamp(cwd);
        if (inputsStamp !== null && inputsStamp === cached.value.inputsStamp) {
          return cached.value.base;
        }
        yield* Cache.invalidate(baseBranchCache, cacheKey);
      }
      const entry = yield* Cache.get(baseBranchCache, cacheKey);
      // A fallback forced by a failed remote lookup must not outlive the failure.
      if (entry.degraded || entry.inputsStamp === null) {
        yield* Cache.invalidate(baseBranchCache, cacheKey);
      } else if (!entry.dependsOnRemoteOfCurrent) {
        yield* Cache.set(
          baseBranchCache,
          new BaseBranchCacheKey({ ...key, allowRemoteOfCurrent: !allowRemoteOfCurrent }),
          entry,
        );
      }
      return entry.base;
    },
  );

  const computeAheadCountAgainstBase = Effect.fn("computeAheadCountAgainstBase")(function* (
    cwd: string,
    refName: string,
    head = "HEAD",
  ) {
    const base = yield* resolveBaseBranchForNoUpstream(cwd, refName);
    if (!base) {
      return 0;
    }

    const result = yield* executeGit(
      "GitVcsDriver.computeAheadCountAgainstBase",
      cwd,
      ["rev-list", "--count", "--end-of-options", `${base.comparisonRef}..${head}`],
      { allowNonZeroExit: true },
    );
    if (result.exitCode !== 0) {
      return 0;
    }

    const parsed = Number.parseInt(result.stdout.trim(), 10);
    return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
  });

  // Shares the caller's span so polling a missing directory adds no trace noise.
  const isMissingDirectoryCwd = Effect.fnUntraced(function* (cwd: string) {
    return yield* fileSystem.stat(cwd).pipe(
      Effect.map((info) => info.type !== "Directory"),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound" || isNotDirectoryCwdCause(error, cwd),
        () => Effect.succeed(true),
      ),
      Effect.orElseSucceed(() => false),
    );
  });

  const readStatusDetailsRemote = Effect.fn("readStatusDetailsRemote")(function* (
    cwd: string,
    refreshUpstream: boolean,
    includeAheadOfDefault = true,
    requireDivergence = false,
  ) {
    if (yield* isMissingDirectoryCwd(cwd)) {
      return NON_REPOSITORY_REMOTE_STATUS_DETAILS;
    }
    const branchResult = yield* executeGitWithStableDiagnostics(
      "GitVcsDriver.statusDetailsRemote.branch",
      cwd,
      ["rev-parse", "--symbolic-full-name", "HEAD"],
      { allowNonZeroExit: true },
    ).pipe(
      Effect.catchTags({
        GitCommandError: (error) =>
          isMissingGitCwdError(error) ? Effect.succeed(null) : Effect.fail(error),
      }),
    );

    if (branchResult === null) {
      return NON_REPOSITORY_REMOTE_STATUS_DETAILS;
    }
    let branch: string | null;
    let headRef: string;
    if (branchResult.exitCode !== 0) {
      if (isNonRepositoryGitStderr(branchResult.stderr)) {
        return NON_REPOSITORY_REMOTE_STATUS_DETAILS;
      }
      if (!isUnbornHeadStderr(branchResult.stderr)) {
        return yield* new GitCommandError({
          ...gitCommandContext({
            operation: "GitVcsDriver.statusDetailsRemote.branch",
            cwd,
            args: ["rev-parse", "--symbolic-full-name", "HEAD"],
          }),
          detail: "Git branch lookup failed.",
          exitCode: branchResult.exitCode,
          stdoutLength: branchResult.stdout.length,
          stderrLength: branchResult.stderr.length,
        });
      }

      const branchValue = yield* runGitStdout(
        "GitVcsDriver.statusDetailsRemote.unbornBranch",
        cwd,
        ["symbolic-ref", "--quiet", "HEAD"],
      );
      branch = branchNameFromHeadRef(branchValue);
      // An unborn branch has no ref, so for-each-ref below cannot report its upstream.
      headRef = "";
    } else {
      branch = branchNameFromHeadRef(branchResult.stdout);
      headRef = trimAsciiWhitespace(branchResult.stdout);
    }
    let upstreamRemoteName: string | undefined;
    if (refreshUpstream) {
      // A detached HEAD prints `HEAD`, which has no upstream to refresh.
      yield* refreshStatusUpstreamIfStale(cwd, headRef.startsWith("refs/") ? headRef : "").pipe(
        Effect.map((remoteName) => {
          upstreamRemoteName = remoteName;
        }),
        Effect.catchTags({
          GitCommandError: (error) =>
            isMissingGitCwdError(error) ? Effect.void : Effect.fail(error),
        }),
        Effect.ignoreCause({ log: true }),
      );
    }
    // Name the branch read above, so a checkout that moves meanwhile cannot swap in another
    // branch's upstream or divergence. `<branch>@{upstream}` rejects a full ref.
    const statusBranch = headRef.startsWith("refs/heads/") && branch ? branch : undefined;
    // `%(upstream:remotename)` is empty exactly when `@{upstream}` does not resolve.
    const { upstreamRef: currentUpstreamRef, originDefault } =
      upstreamRemoteName === ""
        ? { upstreamRef: null, originDefault: undefined }
        : yield* readCurrentUpstreamRefAndOriginDefault(cwd, statusBranch);
    let upstreamRef = currentUpstreamRef;
    // Trimming a remote that starts with Unicode whitespace can leave a leading slash.
    if (currentUpstreamRef?.startsWith("/")) {
      upstreamRef = (yield* resolveCurrentUpstream(cwd, currentUpstreamRef))?.upstreamRef ?? null;
    }
    let aheadCount = 0;
    let behindCount = 0;

    if (upstreamRef) {
      const divergence = yield* executeGit(
        "GitVcsDriver.statusDetailsRemote.divergence",
        cwd,
        [
          "rev-list",
          "--left-right",
          "--count",
          statusBranch ? `${headRef}...${statusBranch}@{upstream}` : "HEAD...@{upstream}",
        ],
        { allowNonZeroExit: true },
      );
      if (divergence.exitCode === 0) {
        const [aheadRaw, behindRaw] = divergence.stdout.trim().split(/\s+/);
        const parsedAhead = Number.parseInt(aheadRaw ?? "0", 10);
        const parsedBehind = Number.parseInt(behindRaw ?? "0", 10);
        aheadCount = Number.isFinite(parsedAhead) ? Math.max(0, parsedAhead) : 0;
        behindCount = Number.isFinite(parsedBehind) ? Math.max(0, parsedBehind) : 0;
      } else if (requireDivergence) {
        return yield* new GitCommandError({
          ...gitCommandContext({
            operation: "GitVcsDriver.statusDetailsRemote.divergence",
            cwd,
            args: ["rev-list", "--left-right", "--count"],
          }),
          detail: `Could not compare ${branch ?? "HEAD"} with ${upstreamRef}.`,
          exitCode: divergence.exitCode,
          stdoutLength: divergence.stdout.length,
          stderrLength: divergence.stderr.length,
        });
      }
    } else if (branch && (includeAheadOfDefault || requireDivergence)) {
      // Pushing without an upstream still needs this count to tell whether there is anything to push.
      aheadCount = yield* computeAheadCountAgainstBase(
        cwd,
        branch,
        statusBranch ? headRef : "HEAD",
      ).pipe(Effect.orElseSucceed(() => 0));
    }

    const hasPrimaryRemote = yield* hasAnyRemote(cwd);
    const defaultBranch = hasPrimaryRemote
      ? yield* resolvePrimaryDefaultBranchName(cwd, [], originDefault)
      : null;
    const isDefaultBranch =
      branch !== null &&
      (branch === defaultBranch ||
        (defaultBranch === null && (branch === "main" || branch === "master")));
    const aheadOfDefaultCount =
      branch && !isDefaultBranch && includeAheadOfDefault
        ? upstreamRef === null
          ? aheadCount
          : yield* computeAheadCountAgainstBase(cwd, branch).pipe(Effect.orElseSucceed(() => 0))
        : 0;

    return {
      isRepo: true,
      hasPrimaryRemote,
      defaultBranch,
      isDefaultBranch,
      branch,
      upstreamRef,
      hasUpstream: upstreamRef !== null,
      aheadCount,
      behindCount,
      aheadOfDefaultCount,
    };
  });

  const encodeStatusInputs = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
  const readStatusInputs = Effect.fn("GitVcsDriver.readStatusInputs")(
    function* (cwd: string, branch: string | null) {
      const operation = "GitVcsDriver.readStatusInputs";
      const env = yield* HostProcess.Environment;
      if (env.GIT_REPLACE_REF_BASE || env.GIT_SHALLOW_FILE || env.GIT_GRAFT_FILE) return null;
      // Only `git config` honors `GIT_CONFIG`; `git remote` reads the full config stack.
      const configEnv: NodeJS.ProcessEnv = { GIT_CONFIG: undefined };
      const [layout, config] = yield* Effect.all(
        [
          executeGit(operation, cwd, [
            "rev-parse",
            "--path-format=absolute",
            "--absolute-git-dir",
            "--git-common-dir",
            "--show-toplevel",
            "--git-path",
            "shallow",
            "--git-path",
            "info/grafts",
            ...(branch === null ? ["HEAD"] : []),
          ]),
          executeGit(operation, cwd, ["config", "--includes", "--list", "-z"], { env: configEnv }),
        ],
        { concurrency: "unbounded" },
      );
      const oid = /^(?:[\da-f]{40}|[\da-f]{64})$/;
      const fields = layout.stdout.replace(/\n$/, "").split("\n");
      const [gitDir, commonDir, root, shallowPath, graftsPath, detachedOid] = fields;
      if (
        gitDir === undefined ||
        commonDir === undefined ||
        root === undefined ||
        shallowPath === undefined ||
        graftsPath === undefined ||
        layout.stdoutTruncated ||
        fields.length !== (branch === null ? 6 : 5) ||
        !fields.slice(0, 5).every(path.isAbsolute) ||
        (branch === null && !oid.test(detachedOid ?? "")) ||
        config.stdoutTruncated ||
        config.stdout.includes("\ufffd")
      )
        return null;
      const gitCommonDir = yield* fileSystem
        .realPath(commonDir)
        .pipe(Effect.orElseSucceed(() => path.normalize(commonDir)));
      const refsGeneration = currentListRefsGeneration(gitCommonDir);

      const branchPrefix = `branch.${branch}.`;
      const isCurrentBranchKey = (key: string) =>
        branch !== null && key.slice(0, key.lastIndexOf(".") + 1) === branchPrefix;
      const configRows = config.stdout.split("\0").map((row) => {
        const separator = row.indexOf("\n");
        return separator < 0
          ? ([row, ""] as const)
          : ([row.slice(0, separator), row.slice(separator + 1)] as const);
      });
      // `git remote` lists `remote.<name>.*` subsections in byte order, skipping names Git
      // rejects for starting with "/".
      const remoteNameSet = new Set<string>();
      for (const [key] of configRows) {
        if (!key.startsWith("remote.") || key.startsWith("remote./")) continue;
        const lastDot = key.lastIndexOf(".");
        if (lastDot > "remote.".length) {
          remoteNameSet.add(key.slice("remote.".length, lastDot));
        }
      }
      const remoteNames = [...remoteNameSet].toSorted((left, right) =>
        Buffer.compare(Buffer.from(left), Buffer.from(right)),
      );
      const branchConfig = new Map(configRows.filter(([key]) => isCurrentBranchKey(key)));
      const configValue = (key: string) => trimAsciiWhitespace(branchConfig.get(key) ?? "");
      const configuredBaseRef = configValue(`${branchPrefix}t3-merge-base-ref`);
      const configuredBase =
        configValue(branchBaseConfigKey(branch ?? "")) ||
        configValue(legacyBranchBaseConfigKey(branch ?? ""));
      const explicitBase = configuredBaseRef || configuredBase || null;
      const isBranchRef = (ref: string) =>
        /^refs\/(?:heads|remotes)\/[^\s*?[\\\ufffd]+$/u.test(ref);
      // A same-named local branch changes the label for an explicitly recorded remote base.
      const explicitBaseAlias = configuredBaseRef?.startsWith("refs/remotes/")
        ? configuredBaseRef.replace(/^refs\/remotes\//, "refs/heads/")
        : null;
      const headRef = branch === null ? null : `refs/heads/${branch}`;
      const primaryRemote = remoteNames.includes("origin") ? "origin" : (remoteNames[0] ?? null);
      const primaryHead = primaryRemote === null ? null : `refs/remotes/${primaryRemote}/HEAD`;
      const upstreamRemote = branchConfig.get(`${branchPrefix}remote`);
      const mergeRef = branchConfig.get(`${branchPrefix}merge`);
      const expectedUpstream =
        upstreamRemote === "."
          ? mergeRef
          : upstreamRemote && mergeRef?.startsWith("refs/heads/")
            ? `refs/remotes/${upstreamRemote}/${mergeRef.slice("refs/heads/".length)}`
            : undefined;
      const candidates = DEFAULT_BASE_BRANCH_CANDIDATES.flatMap((name) => [
        `refs/heads/${name}`,
        ...(primaryRemote === null ? [] : [`refs/remotes/${primaryRemote}/${name}`]),
      ]);
      const refsRequested = new Set(
        [
          headRef,
          primaryHead,
          "refs/remotes/origin/HEAD",
          expectedUpstream,
          explicitBase,
          explicitBaseAlias,
          ...candidates,
        ].filter((ref): ref is string => ref != null && isBranchRef(ref)),
      );
      if (headRef !== null && !refsRequested.has(headRef)) return null;
      if (primaryHead !== null && !refsRequested.has(primaryHead)) return null;

      const readGraphFile = (file: string) =>
        fileSystem
          .readFileString(file)
          .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("")));
      const [refs, shallow, grafts] = yield* Effect.all(
        [
          executeGit(
            operation,
            cwd,
            [
              "for-each-ref",
              "--format=%(refname)%00%(objectname)%00%(symref)%00%(upstream)%00%(upstream:track,nobracket)",
              "--",
              ...refsRequested,
              "refs/replace",
            ],
            { env: { LC_ALL: "C" }, maxOutputBytes: 64 * 1024 },
          ),
          readGraphFile(shallowPath),
          readGraphFile(graftsPath),
        ],
        { concurrency: "unbounded" },
      );
      if (refs.stdoutTruncated || refs.stderr.length > 0 || refs.stdout.includes("\ufffd"))
        return null;
      const byName = new Map(
        refs.stdout.split("\n").flatMap((row) => {
          const [name, commit, symref, upstream, tracking] = row.split("\0");
          return name &&
            commit &&
            symref !== undefined &&
            upstream !== undefined &&
            tracking !== undefined
            ? [[name, { commit, symref, upstream, tracking }] as const]
            : [];
        }),
      );
      if ([...byName.keys()].some((name) => name.startsWith("refs/replace/"))) return null;
      const exactOids = new Map<string, string | null>();
      const readRefOid = Effect.fnUntraced(function* (ref: string) {
        const listed = byName.get(ref);
        if (listed) return listed.commit;
        const previous = exactOids.get(ref);
        if (previous !== undefined) return previous;
        // Ref filters compare names literally. A loose ref can resolve under another
        // spelling on a case-insensitive filesystem.
        const result = yield* executeGit(operation, cwd, ["show-ref", "--verify", "--hash", ref], {
          allowNonZeroExit: true,
        });
        const output = trimAsciiWhitespace(result.stdout);
        const commit = result.exitCode === 0 && oid.test(output) ? output : null;
        exactOids.set(ref, commit);
        return commit;
      });

      const head = headRef === null ? undefined : byName.get(headRef);
      const headOid = detachedOid ?? head?.commit ?? null;
      if (head?.symref || (headRef && !head && (yield* readRefOid(headRef)))) return null;
      // An unborn branch has no ref, so for-each-ref cannot see the upstream that
      // `branch.<name>.remote` still names. The full read reports that upstream.
      if (headRef && !head && expectedUpstream !== undefined) return null;

      const readDefault = Effect.fnUntraced(function* (remote: string) {
        const row = byName.get(`refs/remotes/${remote}/HEAD`);
        return row
          ? parseDefaultBranchFromRemoteHeadRef(row.symref, remote)
          : yield* resolveDefaultBranchName(cwd, remote);
      });
      const primaryDefault = primaryRemote === null ? null : yield* readDefault(primaryRemote);
      if (
        primaryDefault?.startsWith("origin/") ||
        (primaryRemote !== null && primaryDefault?.startsWith(`${primaryRemote}/`))
      )
        return null;
      const defaultBranch =
        primaryRemote === null || primaryRemote === "origin"
          ? primaryDefault
          : ((yield* readDefault("origin")) ?? primaryDefault);
      const isDefaultBranch =
        branch !== null &&
        (branch === defaultBranch ||
          (defaultBranch === null &&
            DEFAULT_BASE_BRANCH_CANDIDATES.some((name) => name === branch)));
      if (head?.upstream && head.upstream !== expectedUpstream) return null;

      const upstreamName = head?.upstream ?? "";
      const upstream = head?.tracking === "gone" || !upstreamName ? null : byName.get(upstreamName);
      if (upstream === undefined) return null;
      // The full read resolves aliases and unusual refspec layouts with rev-parse.
      if (upstream?.symref) return null;
      const upstreamRef =
        upstream === null ? null : upstreamName.replace(/^refs\/(?:heads|remotes)\//, "");
      const tracking = head?.tracking ?? "";
      const counts = /^(?:ahead (\d+))?(?:, )?(?:behind (\d+))?$/.exec(tracking);
      if (upstreamRef !== null && counts === null) return null;
      const needsRemoteBase = upstreamRef === null || !isDefaultBranch;
      const baseFor = Effect.fnUntraced(function* (allowCurrent: boolean) {
        if (branch === null || headOid === null) return null;
        for (const name of [primaryDefault, ...DEFAULT_BASE_BRANCH_CANDIDATES]) {
          if (name === null || (name === branch && !allowCurrent)) continue;
          if (
            name === branch &&
            head?.upstream.startsWith("refs/remotes/") &&
            head.tracking !== "gone"
          ) {
            const commit = yield* readRefOid(head.upstream);
            if (commit !== null) return [head.upstream, commit] as const;
          }
          if (primaryRemote !== null) {
            const remote = `refs/remotes/${primaryRemote}/${name}`;
            const remoteHead =
              name === primaryDefault
                ? byName.get(`refs/remotes/${primaryRemote}/HEAD`)
                : undefined;
            const commit = remoteHead?.commit ?? (yield* readRefOid(remote));
            if (commit !== null) return [remote, commit] as const;
          }
          if (name !== branch) {
            const local = `refs/heads/${name}`;
            const commit = yield* readRefOid(local);
            if (commit !== null) return [local, commit] as const;
          }
        }
        return null;
      });

      let localBase: readonly [ref: string, commit: string, label?: string] | null;
      let remoteBase: string | null;
      const explicitOid =
        explicitBase !== null && isBranchRef(explicitBase) ? yield* readRefOid(explicitBase) : null;
      if (explicitBase !== null && explicitOid !== null) {
        localBase = [explicitBase, explicitOid];
        remoteBase = needsRemoteBase ? explicitBase : null;
      } else if (branch !== null && headOid !== null && explicitBase !== null) {
        // Short bases (including ones written by createWorktree) can resolve through
        // another branch's upstream before the default candidates are considered.
        const trace = { dependsOnRemoteOfCurrent: false, degraded: false };
        const selected = yield* findBaseBranchForNoUpstream(
          cwd,
          branch,
          { allowRemoteOfCurrent: true },
          trace,
        );
        const remote =
          needsRemoteBase && trace.dependsOnRemoteOfCurrent
            ? yield* findBaseBranchForNoUpstream(cwd, branch, undefined, trace)
            : selected;
        const selectedOid = selected === null ? null : yield* readRefOid(selected.comparisonRef);
        if (trace.degraded || (selected !== null && selectedOid === null)) return null;
        localBase =
          selected && selectedOid ? [selected.comparisonRef, selectedOid, selected.baseRef] : null;
        remoteBase = needsRemoteBase ? (remote?.comparisonRef ?? null) : null;
      } else {
        localBase = yield* baseFor(true);
        remoteBase = needsRemoteBase ? ((yield* baseFor(false))?.[0] ?? null) : null;
      }
      const stamp = yield* encodeStatusInputs([
        gitDir,
        root,
        branch,
        headOid,
        shallow,
        grafts,
        remoteNames,
        defaultBranch,
        localBase,
        explicitBaseAlias !== null && (yield* readRefOid(explicitBaseAlias)) !== null,
        configRows.filter(([key]) => !key.startsWith("branch.") || isCurrentBranchKey(key)),
      ]).pipe(Effect.flatMap(sha256Hex));
      return {
        stamp,
        remoteBase,
        gitCommonDir,
        refsGeneration,
        details: {
          isRepo: true,
          branch,
          hasPrimaryRemote: primaryRemote !== null,
          defaultBranch,
          isDefaultBranch,
          upstreamRef,
          hasUpstream: upstreamRef !== null,
          aheadCount: upstreamRef === null ? 0 : Number(counts?.[1] ?? 0),
          behindCount: upstreamRef === null ? 0 : Number(counts?.[2] ?? 0),
          aheadOfDefaultCount: 0,
        } satisfies GitVcsDriver.GitRemoteStatusDetails,
      };
    },
    Effect.orElseSucceed(() => null),
  );

  const readStatusPoll: GitVcsDriver.GitVcsDriver["Service"]["readStatusPoll"] = Effect.fn(
    "GitVcsDriver.readStatusPoll",
  )(
    function* (cwd, branch, refreshUpstream) {
      if (!(yield* fileSystem.exists(cwd))) return null;
      if (refreshUpstream) {
        yield* refreshStatusUpstreamIfStale(cwd, branch === null ? "" : `refs/heads/${branch}`, {
          waitForRemote: false,
        }).pipe(Effect.ignoreCause({ log: true }));
      }
      const inputs = yield* readStatusInputs(cwd, branch);
      if (inputs === null) return null;
      const { details, remoteBase } = inputs;
      const needsBaseCount =
        remoteBase !== null && (!details.hasUpstream || !details.isDefaultBranch);
      const baseAheadCount = needsBaseCount
        ? yield* executeGit(
            "GitVcsDriver.computeAheadCountAgainstBase",
            cwd,
            ["rev-list", "--count", "--end-of-options", `${remoteBase}..HEAD`],
            { allowNonZeroExit: true },
          ).pipe(Effect.map((result) => (result.exitCode === 0 ? Number(result.stdout.trim()) : 0)))
        : 0;
      return {
        inputStamp: inputs.stamp,
        inputStampAfterLookup: Effect.gen(function* () {
          if (currentListRefsGeneration(inputs.gitCommonDir) === inputs.refsGeneration) {
            return inputs.stamp;
          }
          return (yield* readStatusInputs(cwd, branch))?.stamp ?? null;
        }),
        refsGeneration: inputs.refsGeneration,
        details: {
          ...details,
          aheadCount: details.hasUpstream ? details.aheadCount : baseAheadCount,
          aheadOfDefaultCount: details.isDefaultBranch ? 0 : baseAheadCount,
        },
      };
    },
    Effect.orElseSucceed(() => null),
  );

  const indexFileStamp = (file: string) => {
    const { dev, ino, size, mtimeNs, ctimeNs } = NodeFS.statSync(file, { bigint: true });
    return { size, mtimeNs, key: `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}` };
  };

  const readIndexStamp = (cwd: string, indexPath: string) =>
    Effect.try({
      try: () => indexFileStamp(indexPath).key,
      catch: (cause) =>
        new GitCommandError({
          operation: "GitVcsDriver.review.indexStamp",
          command: "stat index",
          cwd,
          detail: "Failed to read the index.",
          cause,
        }),
    });

  // Refresh a private copy so status reads can save stale stat data without holding index.lock
  // while Git re-hashes files. Hard links and byte-identical swaps can both wake the index watcher.
  let indexRefreshCopies = 0;
  const saveIndexRefresh = (cwd: string, indexPath: string, env?: NodeJS.ProcessEnv) => {
    const saveFailed = (cause: unknown) =>
      new GitCommandError({
        operation: "GitVcsDriver.statusDetails.saveIndexRefresh",
        command: "swap refreshed index",
        cwd,
        detail: "Failed to save the refreshed index.",
        cause,
      });
    return Effect.acquireUseRelease(
      Effect.tryPromise({
        try: async () => {
          const original = indexFileStamp(indexPath);
          const copyPath = `${indexPath}.t3-refresh-${process.pid}-${++indexRefreshCopies}`;
          await NodeFS.promises.copyFile(indexPath, copyPath, NodeFS.constants.COPYFILE_EXCL);
          return { copyPath, original };
        },
        catch: saveFailed,
      }),
      ({ copyPath, original }) =>
        Effect.gen(function* () {
          const copied = yield* Effect.try({
            try: () => {
              // A newer timestamp can make Git trust racily clean entries. Round down again
              // to whole seconds if the filesystem rounds the subsecond timestamp up.
              const mtime = Number(original.mtimeNs / 1000n) / 1e6;
              NodeFS.utimesSync(copyPath, mtime, mtime);
              const copied = indexFileStamp(copyPath);
              if (copied.mtimeNs <= original.mtimeNs) return copied;
              const seconds = Math.floor(mtime);
              NodeFS.utimesSync(copyPath, seconds, seconds);
              return indexFileStamp(copyPath);
            },
            catch: saveFailed,
          });
          if (copied.mtimeNs > original.mtimeNs) return;
          yield* executeGit(
            "GitVcsDriver.statusDetails.refreshIndex",
            cwd,
            [
              // Keep fsmonitor off for index writes and leave the untracked cache alone.
              "-c",
              "core.fsmonitor=false",
              "-c",
              "core.untrackedCache=keep",
              // The real index keeps its shared index until the swap, which may not happen.
              "-c",
              "splitIndex.sharedIndexExpire=never",
              "update-index",
              "-q",
              "--ignore-submodules",
              "--refresh",
            ],
            { allowNonZeroExit: true, env: { ...env, GIT_INDEX_FILE: copyPath } },
          );
          const refreshed = yield* Effect.try({
            try: () => indexFileStamp(copyPath),
            catch: saveFailed,
          });
          // A size change can mean Git dropped an extension.
          if (refreshed.key === copied.key || refreshed.size !== original.size) return;
          const [refreshedBytes, currentBytes] = yield* Effect.all(
            [fileSystem.readFile(copyPath), fileSystem.readFile(indexPath)],
            { concurrency: 2 },
          );
          if (Buffer.from(refreshedBytes).equals(currentBytes)) return;
          yield* Effect.try({
            try: () => {
              const lockPath = `${indexPath}.lock`;
              const lock = NodeFS.openSync(lockPath, "wx");
              try {
                NodeFS.closeSync(lock);
                // Rename the file Git wrote to keep its timestamp and avoid a shared inode.
                if (indexFileStamp(indexPath).key === original.key)
                  NodeFS.renameSync(copyPath, indexPath);
              } finally {
                NodeFS.rmSync(lockPath, { force: true });
              }
            },
            catch: saveFailed,
          });
        }),
      ({ copyPath }) => fileSystem.remove(copyPath, { force: true }).pipe(Effect.ignore),
    ).pipe(Effect.ignore({ log: "Debug" }));
  };

  // Nested status inherits -c even if the submodule opted out. A gitlink can outlive
  // .gitmodules, so check modes once per index version across the whole worktree.
  const indexWithoutGitlinks = yield* Cache.makeWith(
    ({ root, modesOnly }: { root: string; stamp: string; modesOnly: boolean }) =>
      executeGit(
        "GitVcsDriver.statusDetails.gitlinks",
        root,
        [
          ...WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
          "ls-files",
          modesOnly ? "--format=%(objectmode)" : "--stage",
          "-z",
        ],
        { maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES },
      ).pipe(
        Effect.map(
          ({ stdout, stdoutTruncated }) => !stdoutTruncated && !/(?:^|\0)160000[ \0]/.test(stdout),
        ),
        // Oversized listings stay ineligible until the index changes. Retry transient failures.
        Effect.catchIf(
          (error) => error.outputLength !== undefined,
          () => Effect.succeed(false),
        ),
      ),
    {
      capacity: STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
    },
  );

  const readStatusDetailsLocal = Effect.fn("readStatusDetailsLocal")(function* (
    cwd: string,
    options?: GitVcsDriver.GitLocalStatusOptions,
  ) {
    if (yield* isMissingDirectoryCwd(cwd)) {
      return NON_REPOSITORY_STATUS_DETAILS;
    }
    const includeDivergence = options?.includeDivergence !== false;
    const readPaths = (...args: string[]) =>
      executeGitWithStableDiagnostics(
        "GitVcsDriver.statusDetails.indexPath",
        cwd,
        ["rev-parse", ...args],
        { allowNonZeroExit: true },
      ).pipe(
        Effect.catchTags({
          GitCommandError: (error) =>
            isMissingGitCwdError(error) ? Effect.succeed(null) : Effect.fail(error),
        }),
      );
    // Pin the parallel diff to the commit we may compare against the merge base.
    const pinHead = options?.includeBranchChanges === true;
    const includeNumstat = pinHead || options?.includeNumstat !== false;
    const hostEnv = yield* HostProcess.Environment;
    // Only `git config` honors `GIT_CONFIG`; `status` and `update-index` read the full config stack.
    const configEnv: NodeJS.ProcessEnv = { GIT_CONFIG: undefined };
    for (const key of Object.keys(hostEnv)) {
      if (key.toUpperCase() === "GIT_CONFIG") configEnv[key] = undefined;
    }
    const [configResult, paths] = yield* Effect.all(
      [
        executeGit(
          "GitVcsDriver.statusDetails.config",
          cwd,
          [
            "config",
            "--null",
            "--get-regexp",
            "^(status\\.showuntrackedfiles|core\\.(trustctime|checkstat|fsmonitor|untrackedcache))$",
          ],
          { allowNonZeroExit: true, env: configEnv },
        ).pipe(Effect.orElseSucceed(() => null)),
        readPaths(
          "--path-format=absolute",
          "--git-path",
          "index",
          "--git-common-dir",
          "--show-toplevel",
          ...(pinHead ? ["--verify", "--quiet", "HEAD"] : []),
        ),
      ],
      { concurrency: "unbounded" },
    );
    if (paths === null || (paths.exitCode !== 0 && isNonRepositoryGitStderr(paths.stderr))) {
      return NON_REPOSITORY_STATUS_DETAILS;
    }
    const configLookupOk =
      configResult !== null && (configResult.exitCode === 0 || configResult.exitCode === 1);
    const config = configResult?.exitCode === 0 ? configResult.stdout : "";
    // The last value of a key wins, as with `git config --get`. A valueless key reads as null and
    // an explicitly empty one as "", which Git treats as false.
    const configValues = new Map(
      config
        .split("\0")
        .filter(Boolean)
        .map((entry) => {
          const newline = entry.indexOf("\n");
          return newline === -1
            ? [entry, null]
            : [entry.slice(0, newline), entry.slice(newline + 1)];
        }),
    );
    // Hidden untracked files could not be committed; `all` stays as configured.
    const untrackedFilesHidden = untrackedFilesHiddenByConfig(
      configValues.get("status.showuntrackedfiles")?.trim() || null,
    );
    // With weaker stat checks, an in-place edit restoring size and mtime matches stats a skipped
    // refresh left behind, so only a full refresh keeps the index's stats current.
    const indexRefreshReusable =
      configLookupOk &&
      /^true$/i.test(configValues.get("core.trustctime")?.trim() ?? "true") &&
      /^default$/i.test(configValues.get("core.checkstat")?.trim() ?? "default");
    const fields = paths.stdout.replace(/\n$/, "").split("\n");
    const pinnedHead =
      pinHead && paths.exitCode === 0 && /^(?:[\da-f]{40}|[\da-f]{64})$/.test(fields.at(-1) ?? "")
        ? fields.pop()
        : undefined;
    // --verify exits 1 after printing the paths on an unborn branch. Old Git may echo
    // --path-format, and paths can contain newlines, so keep the separate lookups.
    const [index, commonDir, root] =
      (paths.exitCode === 0 || (pinHead && paths.exitCode === 1)) &&
      fields.length === 3 &&
      fields.every(path.isAbsolute)
        ? fields
        : [];
    const indexResult = index === undefined ? yield* readPaths("--git-path", "index") : undefined;
    if (indexResult === null) return NON_REPOSITORY_STATUS_DETAILS;
    const indexPath =
      index ?? (indexResult?.exitCode === 0 ? indexResult.stdout.replace(/\n$/, "") : undefined);
    if (indexPath) {
      const lockPath = `${path.resolve(cwd, indexPath)}.lock`;
      const lockError = new GitCommandError({
        operation: "GitVcsDriver.statusDetails.indexPath",
        command: "git",
        cwd,
        detail: "Git index is locked. Status will resume when the index lock is removed.",
      });
      // Status can succeed while locked, repeatedly running LFS clean filters without caching.
      if (
        yield* fileSystem.exists(lockPath).pipe(
          Effect.mapError(
            (cause) =>
              new GitCommandError({
                ...lockError,
                detail: "Failed to check the Git index lock.",
                cause,
              }),
          ),
        )
      ) {
        return yield* lockError;
      }
    }
    // Recheck the executable on each eligible read. Before Git 2.37, "true" can run as a
    // hook and hide edits. Pin the boolean so a config change cannot substitute a command.
    const readStatusConfig = Effect.gen(function* () {
      const monitor = /^true$/i.test(configValues.get("core.fsmonitor") ?? "");
      const untracked = /^true$/i.test(configValues.get("core.untrackedcache") ?? "");
      if (
        includeDivergence ||
        !indexRefreshReusable ||
        (!monitor && !untracked) ||
        index === undefined ||
        root === undefined
      ) {
        return WORKSPACE_GIT_HARDENED_CONFIG_ARGS;
      }
      const version = yield* executeGit("GitVcsDriver.version", cwd, ["version"]);
      if (!gitVersionAtLeast(version.stdout, 37)) return WORKSPACE_GIT_HARDENED_CONFIG_ARGS;
      // Git 2.38 added --format, avoiding paths and hashes in the bounded listing.
      const modesOnly = gitVersionAtLeast(version.stdout, 38);
      const stamp = yield* readIndexStamp(cwd, index);
      const eligible = yield* Cache.get(indexWithoutGitlinks, { root, stamp, modesOnly });
      if (!eligible || (yield* readIndexStamp(cwd, index)) !== stamp) {
        return WORKSPACE_GIT_HARDENED_CONFIG_ARGS;
      }
      return ["-c", `core.fsmonitor=${monitor}`, "-c", `core.untrackedCache=${untracked}`];
    }).pipe(Effect.orElseSucceed(() => WORKSPACE_GIT_HARDENED_CONFIG_ARGS));
    const repositoryPaths =
      commonDir && root
        ? {
            gitCommonDir: yield* fileSystem
              .realPath(commonDir)
              .pipe(Effect.orElseSucceed(() => path.normalize(commonDir))),
            worktreeRoot: path.normalize(root),
          }
        : yield* resolveRepositoryPaths(cwd).pipe(
            Effect.catchTags({ GitCommandError: () => Effect.succeed(null) }),
          );
    const statusCacheKey = repositoryPaths?.gitCommonDir;
    const refsGeneration =
      statusCacheKey === undefined ? undefined : currentListRefsGeneration(statusCacheKey);
    const readStatus = (env: NodeJS.ProcessEnv | undefined, args: readonly string[]) =>
      executeGitWithStableDiagnostics("GitVcsDriver.statusDetails.status", cwd, args, {
        allowNonZeroExit: true,
        maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES,
        ...(env ? { env } : {}),
      }).pipe(
        Effect.catchTags({
          GitCommandError: (error) =>
            isMissingGitCwdError(error) ? Effect.succeed(null) : Effect.fail(error),
        }),
      );
    // Porcelain diff rewrites indexes despite GIT_OPTIONAL_LOCKS=0; plumbing with -M preserves rename detection.
    const readNumstat = (
      ref: string,
      env: NodeJS.ProcessEnv | undefined,
      statusConfig: readonly string[] = WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
    ) =>
      executeGitWithStableDiagnostics(
        "GitVcsDriver.statusDetails.numstat",
        cwd,
        [...statusConfig, "diff-index", "-M", "--numstat", "-z", ref, "--"],
        {
          allowNonZeroExit: true,
          maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES,
          ...(env ? { env } : {}),
        },
      );
    const readWorkingTree = (
      ref: string,
      env: NodeJS.ProcessEnv | undefined,
      config?: readonly string[],
    ) =>
      readNumstat(ref, env, config).pipe(
        Effect.filterOrElse(
          (result) => result.exitCode === 0 || !isUnbornHeadStderr(result.stderr),
          () => Effect.flatMap(readEmptyTreeHash(cwd), (empty) => readNumstat(empty, env)),
        ),
        Effect.flatMap((result) => {
          if (result.exitCode === 0) {
            return Effect.succeed(parseReviewNumstatWithMeta(result.stdout).files);
          }
          return Effect.fail(
            new GitCommandError({
              ...gitCommandContext({
                operation: "GitVcsDriver.statusDetails.numstat",
                cwd,
                args: ["diff-index", "-M", "--numstat", "-z", ref, "--"],
              }),
              detail: "git diff-index HEAD --numstat failed.",
              exitCode: result.exitCode,
              stdoutLength: result.stdout.length,
              stderrLength: result.stderr.length,
            }),
          );
        }),
      );
    // git-lfs's clean filter copies each file into <lfs.storage>/tmp while hashing it and strands
    // that copy when killed. Give the scan storage that is removed with it; tmp_objdir- lets gc
    // collect it if the server dies first.
    const privateLfs = repositoryPaths
      ? fileSystem
          .makeTempDirectory({
            directory: path.join(repositoryPaths.gitCommonDir, "objects"),
            prefix: "tmp_objdir-t3-status-",
          })
          .pipe(Effect.orElseSucceed(() => undefined))
      : Effect.undefined;
    const withPrivateLfs = <A, E, R>(
      use: (env: NodeJS.ProcessEnv | undefined) => Effect.Effect<A, E, R>,
    ) =>
      Effect.acquireUseRelease(
        privateLfs,
        (directory) =>
          use(
            directory === undefined
              ? undefined
              : gitConfigEnv(hostEnv, "lfs.storage", directory, hostPlatform),
          ),
        (directory) =>
          directory === undefined
            ? Effect.void
            : fileSystem.remove(directory, { recursive: true, force: true }).pipe(Effect.ignore),
      );
    // Each reader re-hashes every stat-stale file itself, so the refresh saves the hashes first.
    // diff-index does not read status output, so both spawn together; a non-repository discards it.
    const [[statusResult, numstatResult, args], [hasPrimaryRemote, defaultBranch]] =
      yield* withPrivateLfs((env) =>
        Effect.all(
          [
            (indexPath
              ? saveIndexRefresh(cwd, path.resolve(cwd, indexPath), env)
              : Effect.void
            ).pipe(
              Effect.andThen(
                Effect.gen(function* () {
                  // The index can gain a gitlink while the private refresh runs.
                  const config = yield* readStatusConfig;
                  const args = [
                    ...config,
                    "status",
                    "--porcelain=2",
                    "--branch",
                    "-z",
                    ...(untrackedFilesHidden ? ["--untracked-files=normal"] : []),
                    ...(includeDivergence ? [] : ["--no-ahead-behind"]),
                  ];
                  const [status, numstat] = yield* Effect.all(
                    [
                      readStatus(env, args),
                      (includeNumstat
                        ? readWorkingTree(pinnedHead ?? "HEAD", env, config)
                        : Effect.succeed([])
                      ).pipe(Effect.result),
                    ],
                    { concurrency: "unbounded" },
                  );
                  return [status, numstat, args] as const;
                }),
              ),
            ),
            (statusCacheKey
              ? Cache.get(primaryRemoteExistsCache, statusCacheKey)
              : listRemoteNames(cwd).pipe(Effect.map((remoteNames) => remoteNames.length > 0))
            ).pipe(
              Effect.orElseSucceed(() => false),
              Effect.flatMap((hasRemote) =>
                (hasRemote
                  ? statusCacheKey
                    ? Cache.get(defaultBranchCache, statusCacheKey)
                    : resolvePrimaryDefaultBranchName(cwd)
                  : Effect.succeed(null)
                ).pipe(
                  Effect.orElseSucceed(() => null),
                  Effect.map((defaultBranch) => [hasRemote, defaultBranch] as const),
                ),
              ),
            ),
          ],
          { concurrency: "unbounded" },
        ),
      );
    if (statusResult === null) {
      return NON_REPOSITORY_STATUS_DETAILS;
    }

    if (statusResult.exitCode !== 0) {
      if (isNonRepositoryGitStderr(statusResult.stderr)) {
        return NON_REPOSITORY_STATUS_DETAILS;
      }
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.statusDetails.status",
          cwd,
          args,
        }),
        detail: "Git status failed.",
        exitCode: statusResult.exitCode,
        stdoutLength: statusResult.stdout.length,
        stderrLength: statusResult.stderr.length,
      });
    }

    const statusStdout = statusResult.stdout;

    let refName: string | null = null;
    let upstreamRef: string | null = null;
    // Git omits branch.ab when the upstream ref is gone, e.g. deleted after its PR merged,
    // and also for an unborn HEAD, which can still track a fetched upstream.
    let upstreamRefExists = false;
    let isUnbornHead = false;
    let headOid: string | null = null;
    let aheadCount = 0;
    let behindCount = 0;
    let aheadOfDefaultCount = 0;
    let hasWorkingTreeChanges = false;
    const changedFilesWithoutNumstat = new Set<string>();
    const untrackedRoots: string[] = [];

    const statusRecords = statusStdout.split("\0");
    for (let index = 0; index < statusRecords.length; index++) {
      const line = statusRecords[index]!;
      if (line === "# branch.oid (initial)") {
        isUnbornHead = true;
        continue;
      }
      if (line.startsWith("# branch.oid ")) {
        headOid = line.slice("# branch.oid ".length).trim();
        continue;
      }
      if (line.startsWith("# branch.head ")) {
        const value = trimAsciiWhitespace(line.slice("# branch.head ".length));
        // `(unknown)` is printed while HEAD names no resolvable branch, e.g. mid-`git clone`.
        refName = value === "(detached)" || value === "(unknown)" ? null : value;
        continue;
      }
      if (line.startsWith("# branch.upstream ")) {
        const value = trimAsciiWhitespace(line.slice("# branch.upstream ".length));
        upstreamRef = value.length > 0 ? value : null;
        continue;
      }
      if (line.startsWith("# branch.ab ")) {
        upstreamRefExists = true;
        if (includeDivergence) {
          const parsed = parseBranchAb(line.slice("# branch.ab ".length).trim());
          aheadCount = parsed.ahead;
          behindCount = parsed.behind;
        }
        continue;
      }
      if (line.length > 0 && !line.startsWith("#")) {
        hasWorkingTreeChanges = true;
        const pathValue = parsePorcelainPath(line);
        if (pathValue) {
          changedFilesWithoutNumstat.add(pathValue);
          if (line.startsWith("? ")) untrackedRoots.push(pathValue);
        }
        // A rename record is followed by its original path as a separate record. Listing it
        // keeps the deletion selectable when committing only some files.
        if (line.startsWith("2 ")) {
          const originalPath = statusRecords[++index];
          if (originalPath) changedFilesWithoutNumstat.add(originalPath);
        }
      }
    }

    yield* invalidateChangedCheckoutRefs(cwd, repositoryPaths, refName).pipe(Effect.ignore);

    if (commonDir && root && repositoryPaths?.worktreeRoot) {
      const { gitCommonDir, worktreeRoot } = repositoryPaths;
      const cacheKey = normalizeRepositoryPathsCacheKey(cwd);
      if (!(yield* Cache.has(repositoryPathsCache, cacheKey))) {
        const isAtRepositoryRoot = yield* fileSystem.realPath(cwd).pipe(
          Effect.map((physicalCwd) => path.relative(worktreeRoot, physicalCwd) === ""),
          Effect.orElseSucceed(() => undefined),
        );
        if (
          currentListRefsGeneration(gitCommonDir) === refsGeneration &&
          !(yield* Cache.has(repositoryPathsCache, cacheKey))
        ) {
          yield* Cache.set(repositoryPathsCache, cacheKey, {
            gitCommonDir,
            worktreeRoot,
            isAtRepositoryRoot,
          });
        }
      }
    }

    if (!upstreamRefExists && !isUnbornHead) upstreamRef = null;

    // Refreshes that skip totals still see the roots change, so a returning root is scanned again.
    const totalsCwd = repositoryPaths?.worktreeRoot ?? cwd;
    const untrackedRootsKey = untrackedRoots.join("\0");
    const failedTotals = untrackedTotalsFailures.get(totalsCwd);
    // Keep the backoff when roots are only added; a removed root may now count.
    if (
      failedTotals !== undefined &&
      !untrackedRootsKeyIncludes(untrackedRootsKey, failedTotals.roots)
    ) {
      untrackedTotalsFailures.delete(totalsCwd);
    }
    let rootsGeneration = untrackedRootsGenerations.get(totalsCwd);
    if (rootsGeneration?.roots !== untrackedRootsKey) {
      const generation = ++untrackedRootsGeneration;
      rootsGeneration = {
        roots: untrackedRootsKey,
        generation,
        keptSince:
          rootsGeneration !== undefined &&
          untrackedRootsKeyIncludes(untrackedRootsKey, rootsGeneration.roots)
            ? rootsGeneration.keptSince
            : generation,
      };
      untrackedRootsGenerations.delete(totalsCwd);
      untrackedRootsGenerations.set(totalsCwd, rootsGeneration);
      if (untrackedRootsGenerations.size > STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY) {
        const oldestKey = untrackedRootsGenerations.keys().next().value;
        if (oldestKey !== undefined) untrackedRootsGenerations.delete(oldestKey);
      }
    }

    // A checkout or commit between rev-parse and status invalidates the pinned diff.
    const numstatEntries =
      pinnedHead !== undefined && pinnedHead !== headOid
        ? yield* withPrivateLfs((env) => readWorkingTree("HEAD", env))
        : yield* Effect.fromResult(numstatResult);
    const fileStatMap = new Map<string, { insertions: number; deletions: number }>();
    for (const entry of numstatEntries) {
      const stat = fileStatMap.get(entry.path) ?? { insertions: 0, deletions: 0 };
      stat.insertions += entry.additions;
      stat.deletions += entry.deletions;
      fileStatMap.set(entry.path, stat);
    }

    let insertions = 0;
    let deletions = 0;
    const files = Array.from(fileStatMap.entries()).map(([filePath, stat]) => {
      insertions += stat.insertions;
      deletions += stat.deletions;
      return { path: filePath, insertions: stat.insertions, deletions: stat.deletions };
    });

    const isDefaultBranch =
      refName !== null &&
      (refName === defaultBranch ||
        (defaultBranch === null && (refName === "main" || refName === "master")));
    const needsFallbackAhead = includeDivergence && !upstreamRef && refName !== null;
    const needsAheadOfDefault = includeDivergence && refName !== null && !isDefaultBranch;
    const currentFailedTotals = options?.includeBranchChanges
      ? untrackedTotalsFailures.get(totalsCwd)
      : undefined;
    const untrackedTotalsBackingOff =
      currentFailedTotals !== undefined &&
      untrackedRootsKeyIncludes(untrackedRootsKey, currentFailedTotals.roots) &&
      (yield* Clock.currentTimeMillis) < currentFailedTotals.retryAt;
    const [baseAheadCount, branchChanges] = yield* Effect.all(
      [
        refName !== null && (needsFallbackAhead || needsAheadOfDefault)
          ? computeAheadCountAgainstBase(cwd, refName).pipe(Effect.orElseSucceed(() => 0))
          : Effect.succeed(0),
        options?.includeBranchChanges && !untrackedTotalsBackingOff
          ? withPrivateLfs((env) =>
              readBranchChangeTotals(totalsCwd, refName, {
                untrackedRoots,
                untrackedRootsGeneration: rootsGeneration.generation,
                headOid,
                ...(cwd === repositoryPaths?.worktreeRoot && pinnedHead === headOid
                  ? { workingTreeTotals: { insertions, deletions } }
                  : {}),
                ...(index ? { indexPath: index } : {}),
                ...(env ? { env } : {}),
              }),
            ).pipe(Effect.orElseSucceed(() => undefined))
          : Effect.undefined,
      ],
      { concurrency: "unbounded" },
    );

    if (needsFallbackAhead) {
      aheadCount = baseAheadCount;
      behindCount = 0;
    }
    if (needsAheadOfDefault) {
      aheadOfDefaultCount = baseAheadCount;
    }

    for (const filePath of changedFilesWithoutNumstat) {
      if (fileStatMap.has(filePath)) continue;
      files.push({ path: filePath, insertions: 0, deletions: 0 });
    }
    files.sort((a, b) => a.path.localeCompare(b.path));

    return {
      isRepo: true,
      ...(repositoryPaths?.gitCommonDir ? { repositoryId: repositoryPaths.gitCommonDir } : {}),
      hasOriginRemote: hasPrimaryRemote,
      isDefaultBranch,
      branch: refName,
      upstreamRef,
      hasWorkingTreeChanges,
      workingTree: {
        ...(repositoryPaths?.worktreeRoot ? { rootPath: repositoryPaths.worktreeRoot } : {}),
        files,
        insertions,
        deletions,
      },
      ...(branchChanges ? { branchChanges } : {}),
      hasUpstream: upstreamRef !== null,
      aheadCount,
      behindCount,
      aheadOfDefaultCount,
    };
  });

  const statusDetailsLocal: GitVcsDriver.GitVcsDriver["Service"]["statusDetailsLocal"] = Effect.fn(
    "statusDetailsLocal",
  )(function* (cwd, options) {
    return yield* readStatusDetailsLocal(cwd, options);
  });

  const refreshStatusUpstream = (cwd: string) =>
    refreshStatusUpstreamIfStale(cwd).pipe(
      Effect.catchTags({
        GitCommandError: (error) =>
          isMissingGitCwdError(error) ? Effect.void : Effect.fail(error),
      }),
      Effect.ignoreCause({ log: true }),
    );

  const statusDetails: GitVcsDriver.GitVcsDriver["Service"]["statusDetails"] = Effect.fn(
    "statusDetails",
  )(function* (cwd, options) {
    if (yield* isMissingDirectoryCwd(cwd)) {
      return NON_REPOSITORY_STATUS_DETAILS;
    }
    yield* refreshStatusUpstream(cwd);
    return yield* readStatusDetailsLocal(cwd, options);
  });

  const statusDetailsRemote: GitVcsDriver.GitVcsDriver["Service"]["statusDetailsRemote"] =
    Effect.fn("statusDetailsRemote")(function* (cwd, options) {
      return yield* readStatusDetailsRemote(
        cwd,
        options?.refreshUpstream !== false,
        options?.includeAheadOfDefault !== false,
      );
    });

  const status: GitVcsDriver.GitVcsDriver["Service"]["status"] = (input) =>
    statusDetails(input.cwd).pipe(
      Effect.map((details) => ({
        isRepo: details.isRepo,
        ...(details.repositoryId ? { repositoryId: details.repositoryId } : {}),
        hasPrimaryRemote: details.hasOriginRemote,
        isDefaultRef: details.isDefaultBranch,
        refName: details.branch,
        hasWorkingTreeChanges: details.hasWorkingTreeChanges,
        workingTree: details.workingTree,
        hasUpstream: details.hasUpstream,
        aheadCount: details.aheadCount,
        behindCount: details.behindCount,
        aheadOfDefaultCount: details.aheadOfDefaultCount,
        pr: null,
      })),
    );

  let gitVersionOutput: string | undefined;
  const gitAtLeast = Effect.fn("GitVcsDriver.gitAtLeast")(function* (cwd: string, minor: number) {
    if (gitVersionOutput === undefined) {
      const version = yield* executeGit("GitVcsDriver.version", cwd, ["version"]).pipe(
        Effect.option,
      );
      if (Option.isNone(version)) return false;
      gitVersionOutput = version.value.stdout;
    }
    return gitVersionAtLeast(gitVersionOutput, minor);
  });
  // git add takes --pathspec-from-file from Git 2.25; older Git keeps the argument form.
  const supportsPathspecFromFile = (cwd: string) => gitAtLeast(cwd, 25);

  const stageCommitChanges = Effect.fnUntraced(function* (
    cwd: string,
    filePaths?: readonly string[],
    env?: NodeJS.ProcessEnv,
  ) {
    const config = env
      ? ["-c", "core.splitIndex=false", "-c", "splitIndex.sharedIndexExpire=never"]
      : [];
    if (filePaths && filePaths.length > 0) {
      const fromStdin = yield* supportsPathspecFromFile(cwd);
      const selection = commitPathspecs(filePaths, fromStdin);
      if (env) {
        const head = yield* executeGit(
          "GitVcsDriver.prepareCommitContext.head",
          cwd,
          ["rev-parse", "--verify", "--quiet", "HEAD"],
          { allowNonZeroExit: true },
        );
        // Even with GIT_INDEX_FILE, reset clears the repository's merge state.
        yield* runGit(
          "GitVcsDriver.prepareCommitContext.readTree",
          cwd,
          [...config, "read-tree", ...(head.exitCode === 0 ? ["HEAD"] : ["--empty"])],
          { env },
        );
      } else {
        const inProgressHeads = [
          { head: "MERGE_HEAD", operation: "merge" },
          { head: "CHERRY_PICK_HEAD", operation: "cherry-pick" },
          { head: "REVERT_HEAD", operation: "revert" },
          // A conflicted multi-commit `cherry-pick --no-commit` writes only the sequencer; reset
          // would clear its unmerged entries, so `--continue` would walk past the conflict.
          { head: "sequencer", operation: "cherry-pick or revert" },
        ] as const;
        const headPaths = yield* runGitStdout("GitVcsDriver.commit.mergeHead", cwd, [
          "rev-parse",
          ...inProgressHeads.flatMap(({ head }) => ["--git-path", head]),
        ]);
        const resolvedHeadPaths = headPaths.trim().split("\n");
        // Git's relative paths use the physical cwd, even when the project uses a symlink.
        const physicalCwd = yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => cwd));
        // Reftable keeps CHERRY_PICK_HEAD and REVERT_HEAD as refs with no file under .git. A
        // same-named branch resolves to its full name; an ambiguity warning would blank stdout.
        const operationRefs = new Set<string>(["CHERRY_PICK_HEAD", "REVERT_HEAD"]);
        const isOperationRef = (head: string) =>
          runGitStdout(
            "GitVcsDriver.commit.operationRef",
            cwd,
            [
              "-c",
              "core.warnAmbiguousRefs=false",
              "rev-parse",
              "--verify",
              "--quiet",
              "--symbolic-full-name",
              head,
            ],
            true,
          ).pipe(Effect.map((ref) => ref.trim() === head));
        const inProgress = yield* Effect.findFirst(inProgressHeads, ({ head }, index) =>
          fileSystem.exists(path.resolve(physicalCwd, resolvedHeadPaths[index] ?? "")).pipe(
            Effect.filterOrElse(
              (exists) => exists || !operationRefs.has(head),
              () => isOperationRef(head),
            ),
          ),
        ).pipe(
          Effect.mapError(
            (cause) =>
              new GitCommandError({
                operation: "GitVcsDriver.commit.mergeHead",
                command: "git commit",
                cwd,
                detail: "Could not check whether a merge, cherry-pick or revert is in progress.",
                cause,
              }),
          ),
        );
        // Like git commit --only, reject partial commits before reset can discard their state.
        if (Option.isSome(inProgress)) {
          const { operation } = inProgress.value;
          return yield* new GitCommandError({
            operation: "GitVcsDriver.commit",
            command: "git commit",
            cwd,
            detail: `Cannot commit selected files during a ${operation}. Commit all files to finish the ${operation}.`,
          });
        }
        // A deletion already staged no longer matches git add unless we restore its index entry.
        yield* runGit("GitVcsDriver.commit.reset", cwd, ["reset", "--quiet", ...selection.args], {
          stdin: selection.stdin,
        });
      }
      yield* runGit(
        "GitVcsDriver.commit.addSelected",
        cwd,
        [...config, "add", "-A", ...selection.args],
        { env, stdin: selection.stdin },
      );
      return { ...selection, filePaths, fromStdin };
    } else {
      // add -A marks unmerged paths resolved, so refuse while one still has conflict markers.
      const unmergedPaths = (yield* runGitStdoutWithOptions(
        "GitVcsDriver.commit.unmergedPaths",
        cwd,
        ["-c", "diff.relative=false", "diff", "--name-only", "--diff-filter=U", "-z"],
        env ? { env } : {},
      ))
        .split("\0")
        .filter((file) => file.length > 0);
      if (unmergedPaths.length > 0) {
        const check = yield* executeGit(
          "GitVcsDriver.commit.conflictMarkers",
          cwd,
          [
            "-c",
            "diff.relative=false",
            "diff",
            "--check",
            "--no-color",
            "--",
            ...unmergedPaths.map((file) => `:(top,literal)${file}`),
          ],
          {
            ...(env ? { env } : {}),
            allowNonZeroExit: true,
            maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES,
            appendTruncationMarker: true,
          },
        );
        const reports = check.stdout.split("\n");
        const conflicted: string[] = [];
        let emptyTree: string | undefined;
        for (const file of unmergedPaths) {
          const markerLines = new Set(
            reports.flatMap((line) => {
              const match = line.startsWith(`${file}:`)
                ? /^(\d+): leftover conflict marker$/.exec(line.slice(file.length + 1))
                : null;
              return match ? [Number(match[1]) - 1] : [];
            }),
          );
          if (markerLines.size === 0) continue;
          emptyTree ??= yield* readEmptyTreeHash(cwd);
          // --check numbers lines after working-tree-encoding and clean filters; a diff from the
          // empty tree prints that view. Read it in full so large resolved files can still commit.
          const fileDiff = yield* runGitStdoutWithOptions(
            "GitVcsDriver.commit.conflictMarkers",
            cwd,
            [
              "-c",
              "diff.relative=false",
              "diff",
              "--no-color",
              "--no-ext-diff",
              "--no-textconv",
              "--text",
              emptyTree,
              "--",
              `:(top,literal)${file}`,
            ],
            { ...(env ? { env } : {}), maxOutputBytes: Number.POSITIVE_INFINITY },
          ).pipe(
            Effect.mapError(
              (cause) =>
                new GitCommandError({
                  operation: "GitVcsDriver.commit.conflictMarkers",
                  command: "git commit",
                  cwd,
                  detail: `Could not check ${file} for conflict markers.`,
                  cause,
                }),
            ),
          );
          const diffLines = fileDiff.split("\n");
          const lines = diffLines
            .slice(diffLines.findIndex((line) => line.startsWith("@@")) + 1)
            .filter((line) => line.startsWith("+"))
            .map((line) => line.slice(1));
          // Git also reports a lone "=======", which is valid content such as a heading underline.
          const reported = (marker: string) =>
            lines.some((line, index) => markerLines.has(index) && line.startsWith(marker));
          if (reported("<") && reported(">")) conflicted.push(file);
        }
        if (conflicted.length > 0) {
          return yield* new GitCommandError({
            operation: "GitVcsDriver.commit",
            command: "git commit",
            cwd,
            detail: `Cannot commit with unresolved merge conflicts in ${conflicted.join(", ")}. Resolve them, then commit.`,
          });
        }
      }
      yield* runGit(
        "GitVcsDriver.commit.addAll",
        cwd,
        [...config, "add", "-A"],
        env ? { env } : {},
      );
    }
  });

  const prepareCommitContext: GitVcsDriver.GitVcsDriver["Service"]["prepareCommitContext"] =
    Effect.fn("prepareCommitContext")(function* (cwd, filePaths, options) {
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const [indexValue = "", objectsValue = ""] = (yield* runGitStdout(
            "GitVcsDriver.prepareCommitContext.gitPaths",
            cwd,
            ["rev-parse", "--git-path", "index", "--git-path", "objects"],
          )).split("\n");
          // Git's relative paths use the physical cwd, even when the project uses a symlink.
          const physicalCwd = yield* fileSystem.realPath(cwd);
          const indexPath = path.resolve(physicalCwd, indexValue.trim());
          const directory = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3code-commit-index-",
          });
          const tempIndexPath = path.join(directory, "index");
          // Staging writes blobs; put them in the temp directory so a draft leaves nothing behind.
          const objectDirectories = yield* runGitStdout(
            "GitVcsDriver.prepareCommitContext.alternates",
            cwd,
            ["count-objects", "-v"],
          );
          const tempObjectsPath = path.join(directory, "objects");
          yield* fileSystem.makeDirectory(tempObjectsPath);
          const env = {
            GIT_INDEX_FILE: tempIndexPath,
            ...privateObjectDirectoryEnv(
              tempObjectsPath,
              path.resolve(physicalCwd, objectsValue.trim()),
              objectDirectories,
            ),
          } satisfies NodeJS.ProcessEnv;
          const config = [
            "-c",
            "core.splitIndex=false",
            "-c",
            "splitIndex.sharedIndexExpire=never",
          ];
          if (yield* fileSystem.exists(indexPath)) {
            const { mtime } = yield* fileSystem.stat(indexPath);
            yield* fileSystem.copyFile(indexPath, tempIndexPath);
            const indexTime = Option.isSome(mtime)
              ? Math.max(0, Math.floor(mtime.value.getTime() / 1000))
              : 0;
            yield* fileSystem.utimes(tempIndexPath, indexTime, indexTime);
            yield* runGit(
              "GitVcsDriver.prepareCommitContext.expandSplitIndex",
              cwd,
              [...config, "update-index", "--no-split-index"],
              { env },
            );
          } else {
            yield* runGit(
              "GitVcsDriver.prepareCommitContext.emptyIndex",
              cwd,
              [...config, "read-tree", "--empty"],
              { env },
            );
          }
          yield* stageCommitChanges(cwd, filePaths, env);

          const stagedSummary = yield* runGitStdoutWithOptions(
            "GitVcsDriver.prepareCommitContext.stagedSummary",
            cwd,
            // cwd can be a subdirectory; diff.relative would hide changes outside it.
            ["-c", "diff.relative=false", "diff", "--cached", "--name-status"],
            { env, maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES },
          ).pipe(Effect.map((stdout) => stdout.trim()));
          if (stagedSummary.length === 0) {
            // Like git commit, a merge resolved to HEAD's tree still records its merge commit.
            const mergeHeadPath = yield* runGitStdout(
              "GitVcsDriver.prepareCommitContext.mergeHead",
              cwd,
              ["rev-parse", "--git-path", "MERGE_HEAD"],
            );
            if (!(yield* fileSystem.exists(path.resolve(physicalCwd, mergeHeadPath.trim())))) {
              return null;
            }
          }

          // A user-supplied message needs change detection, but no patch for generation.
          if (options?.includePatch === false) return { stagedSummary, stagedPatch: "" };

          const stagedPatch = yield* runGitStdoutWithOptions(
            "GitVcsDriver.prepareCommitContext.stagedPatch",
            cwd,
            [
              "-c",
              "diff.relative=false",
              "diff",
              "--no-color",
              "--no-ext-diff",
              "--no-textconv",
              "--cached",
              "--patch",
              "--minimal",
            ],
            {
              env,
              maxOutputBytes: PREPARED_COMMIT_PATCH_MAX_OUTPUT_BYTES,
              appendTruncationMarker: true,
            },
          ).pipe(Effect.map(collapseBinaryFormatPatches));

          return {
            stagedSummary,
            stagedPatch,
          };
        }),
      ).pipe(
        Effect.catchTags({
          PlatformError: (cause) =>
            new GitCommandError({
              operation: "GitVcsDriver.prepareCommitContext",
              command: "git",
              cwd,
              detail: "Failed to prepare the temporary commit index.",
              cause,
            }),
        }),
      );
    });

  // Keep the index mtime so Git's racy-clean check still distrusts entries from that second.
  const copyIndexFile = Effect.fnUntraced(function* (from: string, to: string) {
    const { mtime } = yield* fileSystem.stat(from);
    yield* fileSystem.copyFile(from, to);
    const indexTime = Option.match(mtime, {
      onNone: () => 0,
      onSome: (date) => Math.max(0, Math.floor(date.getTime() / 1000)),
    });
    yield* fileSystem.utimes(to, indexTime, indexTime);
  });

  // A failed git commit rolls back its index lock. Staging into the real index beforehand needs
  // the same rollback, or a rejected commit replaces what the user had staged.
  const snapshotCommitIndex = Effect.fn("GitVcsDriver.commit.snapshotIndex")(
    function* (cwd: string) {
      const indexLocation = yield* runGitStdout("GitVcsDriver.commit.snapshotIndex", cwd, [
        "rev-parse",
        "--git-path",
        "index",
      ]);
      const physicalCwd = yield* fileSystem.realPath(cwd);
      const indexLink = path.resolve(physicalCwd, indexLocation.replace(/\n$/, ""));
      const hasIndex = yield* fileSystem.exists(indexLink);
      const indexPath = hasIndex
        ? yield* fileSystem.realPath(indexLink)
        : path.join(yield* fileSystem.realPath(path.dirname(indexLink)), path.basename(indexLink));
      const directory = yield* fileSystem.makeTempDirectoryScoped({
        directory: path.dirname(indexPath),
        prefix: "t3code-commit-index-",
      });
      const backup = path.join(directory, "index");
      if (hasIndex) {
        yield* copyIndexFile(indexPath, backup);
      } else {
        // A repository that never staged anything has no index yet; an empty one restores the same state.
        yield* runGit("GitVcsDriver.commit.snapshotIndex", cwd, ["read-tree", "--empty"], {
          env: { GIT_INDEX_FILE: backup },
        });
      }
      // A split index only points at its sharedindex base, which staging may expire. Unsplit it.
      yield* runGit(
        "GitVcsDriver.commit.snapshotIndex",
        cwd,
        ["-c", "core.splitIndex=false", "update-index", "--no-split-index"],
        { env: { GIT_INDEX_FILE: backup } },
      );
      const readHead = executeGit(
        "GitVcsDriver.commit.snapshotIndex",
        cwd,
        ["rev-parse", "--verify", "--quiet", "HEAD"],
        { allowNonZeroExit: true },
      ).pipe(Effect.map((result) => result.stdout.trim()));
      const head = yield* readHead;
      const lockPath = `${indexPath}.lock`;
      // The rename replaces the whole index, so compare and patch it from the repository root.
      const root = (yield* runGitStdout("GitVcsDriver.commit.snapshotIndex", cwd, [
        "rev-parse",
        "--show-toplevel",
      ])).replace(/\n$/, "");
      const listEntries = executeGit(
        "GitVcsDriver.commit.snapshotIndex",
        root,
        ["ls-files", "--stage", "-z"],
        { maxOutputBytes: Number.POSITIVE_INFINITY },
      ).pipe(Effect.map((result) => indexEntriesByPath(result.stdout)));
      let staged: Map<string, string> | undefined;
      const restore = Effect.acquireUseRelease(
        fileSystem.writeFile(lockPath, new Uint8Array(), { flag: "wx" }),
        () =>
          Effect.gen(function* () {
            // The index belongs to whatever is checked out now; a stale snapshot would undo a switch.
            if ((yield* readHead) !== head) return;
            if (staged !== undefined) {
              // Git unlocks the index while pre-commit runs. Keep entries others staged meanwhile.
              const current = yield* listEntries;
              const records: string[] = [];
              for (const file of new Set([...staged.keys(), ...current.keys()])) {
                const entries = current.get(file);
                const stagedEntries = staged.get(file);
                if (entries === stagedEntries) continue;
                // Mode 0 removes the path; any full-length object id is accepted with it.
                const objectId = (entries ?? stagedEntries ?? "").split(" ")[1];
                records.push(`0 ${objectId}\t${file}\0`, entries ?? "");
              }
              if (records.length > 0) {
                yield* runGit(
                  "GitVcsDriver.commit.snapshotIndex",
                  root,
                  ["-c", "core.splitIndex=false", "update-index", "-z", "--index-info"],
                  { env: { GIT_INDEX_FILE: backup }, stdin: records.join("") },
                );
              }
            }
            yield* fileSystem.rename(backup, indexPath).pipe(Effect.uninterruptible);
          }),
        () => fileSystem.remove(lockPath).pipe(Effect.ignore({ log: "Debug" })),
      ).pipe(Effect.ignore({ log: true }));
      return {
        recordStaged: listEntries.pipe(
          Effect.map((entries) => {
            staged = entries;
          }),
        ),
        restore,
      };
    },
    (effect, cwd) =>
      effect.pipe(
        Effect.catchTags({
          PlatformError: (cause) =>
            new GitCommandError({
              operation: "GitVcsDriver.commit.snapshotIndex",
              command: "git commit",
              cwd,
              detail: "Could not save the Git index before staging the commit.",
              cause,
            }),
        }),
      ),
  );

  const withLockedCommitIndex = Effect.fnUntraced(function* (
    cwd: string,
    update: (env: NodeJS.ProcessEnv) => Effect.Effect<boolean, GitCommandError>,
  ) {
    const operation = "GitVcsDriver.commit.syncSelectedIndex";
    const indexLocation = yield* runGitStdout(operation, cwd, ["rev-parse", "--git-path", "index"]);
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const physicalCwd = yield* fileSystem.realPath(cwd);
        const indexPath = yield* fileSystem.realPath(
          path.resolve(physicalCwd, indexLocation.replace(/\n$/, "")),
        );
        const lockPath = `${indexPath}.lock`;
        const directory = yield* fileSystem.makeTempDirectoryScoped({
          directory: path.dirname(indexPath),
          prefix: "t3code-commit-index-",
        });
        const copy = path.join(directory, "index");
        // Git owns writes to the scratch index. Hold the real lock across the snapshot and install.
        return yield* Effect.acquireUseRelease(
          fileSystem.writeFile(lockPath, new Uint8Array(), { flag: "wx" }),
          () =>
            Effect.gen(function* () {
              yield* copyIndexFile(indexPath, copy);
              const indexSyncFailed = yield* update({ GIT_INDEX_FILE: copy });
              // Node's rename can still publish after interruption. Keep the lock until it returns.
              yield* fileSystem.rename(copy, indexPath).pipe(Effect.uninterruptible);
              return indexSyncFailed;
            }),
          () => fileSystem.remove(lockPath).pipe(Effect.ignore({ log: "Debug" })),
        );
      }),
    ).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new GitCommandError({
            operation,
            command: "git reset",
            cwd,
            detail: "Could not lock or update the Git index after the partial commit.",
            cause,
          }),
      }),
    );
  });

  const commit: GitVcsDriver.GitVcsDriver["Service"]["commit"] = Effect.fn("commit")(function* (
    cwd,
    subject,
    body,
    options?: GitVcsDriver.GitCommitOptions,
  ) {
    const diff = ["-c", "diff.relative=false", "diff", "--no-ext-diff", "--no-textconv"];
    const diffCached = [...diff, "--cached"];
    const requireExpectedBranch = Effect.fnUntraced(function* () {
      if (
        options?.expectedBranch !== undefined &&
        (yield* readCurrentBranch("GitVcsDriver.commit.branch", cwd)) !== options.expectedBranch
      ) {
        return yield* new GitCommandError({
          ...gitCommandContext({ operation: "GitVcsDriver.commit", cwd, args: ["commit"] }),
          detail: `${options.expectedBranch} is no longer checked out at ${cwd}. Nothing was committed.`,
        });
      }
    });
    yield* requireExpectedBranch();
    if (options?.stage?.unverified) {
      const indexMatchesHead =
        (yield* executeGit("GitVcsDriver.commit.indexChanges", cwd, [...diffCached, "--quiet"], {
          allowNonZeroExit: true,
        })).exitCode === 0;
      // Staging an empty result would overwrite what is already staged, so check a scratch index.
      if (
        !indexMatchesHead &&
        (yield* prepareCommitContext(cwd, options.stage.filePaths, { includePatch: false })) ===
          null
      ) {
        return yield* new GitVcsDriver.GitNothingToCommitError({
          operation: "GitVcsDriver.commit",
          cwd,
          detail: "Staging found no changes.",
        });
      }
    }
    const { selection, result } = yield* Effect.scoped(
      Effect.gen(function* () {
        const snapshot = options?.stage !== undefined ? yield* snapshotCommitIndex(cwd) : undefined;
        return yield* Effect.gen(function* () {
          const selection =
            options?.stage !== undefined
              ? yield* stageCommitChanges(cwd, options.stage.filePaths)
              : undefined;
          if (snapshot) yield* snapshot.recordStaged;
          const hasStagedChanges = selection
            ? yield* runGit(
                "GitVcsDriver.commit.stagedChanges",
                cwd,
                [
                  "commit",
                  "--dry-run",
                  "--short",
                  "--untracked-files=no",
                  "--only",
                  ...selection.args,
                ],
                { stdin: selection.stdin, appendTruncationMarker: true },
              ).pipe(
                Effect.as(true),
                Effect.catchIf(
                  (error) => error.exitCode === 1,
                  () => Effect.succeed(false),
                ),
              )
            : (yield* executeGit(
                "GitVcsDriver.commit.stagedChanges",
                cwd,
                [...diffCached, "--quiet"],
                {
                  allowNonZeroExit: true,
                },
              )).exitCode !== 0;
          if (!hasStagedChanges) {
            // Like git commit, a merge resolved to HEAD's tree still records its merge commit.
            const mergeHeadPath = yield* runGitStdout("GitVcsDriver.commit.mergeHead", cwd, [
              "rev-parse",
              "--git-path",
              "MERGE_HEAD",
            ]);
            const merging = yield* fileSystem.realPath(cwd).pipe(
              Effect.orElseSucceed(() => cwd),
              Effect.flatMap((physicalCwd) =>
                fileSystem.exists(path.resolve(physicalCwd, mergeHeadPath.trim())),
              ),
              Effect.mapError(
                (cause) =>
                  new GitCommandError({
                    operation: "GitVcsDriver.commit.mergeHead",
                    command: "git commit",
                    cwd,
                    detail: "Could not check whether a merge is in progress.",
                    cause,
                  }),
              ),
            );
            if (!merging) {
              return yield* new GitVcsDriver.GitNothingToCommitError({
                operation: "GitVcsDriver.commit",
                cwd,
                detail: "Staging found no changes.",
              });
            }
          }
          // Staging can take a while, and another client may switch the checkout meanwhile.
          yield* requireExpectedBranch();
          // Git labels the UTF-8 bytes passed to -m with i18n.commitEncoding without converting them.
          const args = [
            ...(selection ? ["-c", "core.abbrev=no"] : []),
            "-c",
            "i18n.commitEncoding=UTF-8",
            "commit",
            "-m",
            subject,
          ];
          const trimmedBody = body.replace(/^(?:[ \t]*\n)+/, "").trimEnd();
          if (trimmedBody.length > 0) {
            args.push("-m", trimmedBody);
          }
          if (selection) {
            args.push("--only", ...selection.args);
          }
          const progress =
            options?.progress?.onOutputLine === undefined
              ? options?.progress
              : {
                  ...options.progress,
                  onStdoutLine: (line: string) =>
                    options.progress?.onOutputLine?.({ stream: "stdout", text: line }) ??
                    Effect.void,
                  onStderrLine: (line: string) =>
                    options.progress?.onOutputLine?.({ stream: "stderr", text: line }) ??
                    Effect.void,
                };
          const result = yield* executeGit("GitVcsDriver.commit.commit", cwd, args, {
            maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES,
            stdin: selection?.stdin,
            ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
            ...(progress ? { progress } : {}),
          });
          return { selection, result };
        }).pipe(Effect.onError(() => snapshot?.restore ?? Effect.void));
      }),
    );
    // Git prints the commit it created even when a post-commit hook has already moved HEAD.
    const [summary, another] = result.stdout.matchAll(
      /^\[[^\r\n]*? ([0-9a-f]{40}(?:[0-9a-f]{24})?)\](?: |$)/gmu,
    );
    const created = selection && !another ? summary?.[1] : undefined;
    const head = yield* runGitStdout(
      "GitVcsDriver.commit.revParseHead",
      cwd,
      created ? ["rev-list", "--parents", "-1", created, "--"] : ["rev-parse", "--verify", "HEAD"],
    );
    const [commitSha = "", parent] = head.trim().split(" ");
    const syncSelectedIndex = Effect.fnUntraced(function* () {
      if (!selection) return false;
      const resetIndex = (paths: ReturnType<typeof commitPathspecs>, env?: NodeJS.ProcessEnv) =>
        runGit(
          "GitVcsDriver.commit.syncSelectedIndex",
          cwd,
          [
            // The real index still references its shared base until the scratch index is published.
            ...(env ? ["-c", "splitIndex.sharedIndexExpire=never"] : []),
            "reset",
            "--quiet",
            "HEAD",
            ...paths.args,
          ],
          { stdin: paths.stdin, env },
        );
      if (!created) {
        return yield* resetIndex(selection).pipe(Effect.as(false));
      }
      // --only commits from the hook's temporary index. Keep excluded entries that already
      // differed from the parent in the real index, even if the hook committed another version.
      const base = parent ?? (yield* readEmptyTreeHash(cwd));
      const names = ["--name-only", "--no-renames", "--ignore-submodules=none", "-z"];
      const output = {
        maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES,
        appendTruncationMarker: true,
      };
      const committed = yield* executeGit(
        "GitVcsDriver.commit.committedPaths",
        cwd,
        [...diff, ...names, base, commitSha, "--"],
        output,
      );
      const selected = new Set(selection.filePaths);
      const isSelected = (file: string) =>
        selected.has(file) || [...gitPathParents(file)].some((parent) => selected.has(parent));
      const extraPaths = splitNullSeparatedGitStdoutPaths(committed).filter(
        (file) => !isSelected(file),
      );
      let comparisonTruncated = false;
      if (extraPaths.length === 0) {
        yield* resetIndex(selection);
      } else {
        comparisonTruncated = yield* withLockedCommitIndex(cwd, (env) =>
          Effect.gen(function* () {
            const currentHead = (yield* runGitStdout("GitVcsDriver.commit.checkHead", cwd, [
              "rev-parse",
              "--verify",
              "HEAD",
            ])).trim();
            let advancedPaths: string[] = [];
            if (currentHead !== commitSha) {
              const ancestry = yield* executeGit(
                "GitVcsDriver.commit.checkAncestry",
                cwd,
                ["merge-base", "--is-ancestor", commitSha, currentHead],
                { allowNonZeroExit: true },
              );
              if (ancestry.exitCode !== 0) {
                return yield* resetIndex(selection, env).pipe(Effect.as(false));
              }
              const advanced = yield* executeGit(
                "GitVcsDriver.commit.advancedPaths",
                cwd,
                [...diff, ...names, commitSha, currentHead, "--"],
                output,
              );
              if (advanced.stdoutTruncated) {
                return yield* resetIndex(selection, env).pipe(Effect.as(true));
              }
              advancedPaths = splitNullSeparatedGitStdoutPaths(advanced);
            }
            const staged = yield* executeGit(
              "GitVcsDriver.commit.stagedPaths",
              cwd,
              [...diffCached, ...names, base, "--"],
              { ...output, env },
            );
            if (staged.stdoutTruncated) {
              return yield* resetIndex(selection, env).pipe(Effect.as(true));
            }
            const excluded = new Set([
              ...splitNullSeparatedGitStdoutPaths(staged).filter((file) => !isSelected(file)),
              ...advancedPaths,
            ]);
            const excludedDirectories = new Set(
              [...excluded].flatMap((file) => [...gitPathParents(file)]),
            );
            // A hook can replace a directory with a file, or vice versa.
            const safePaths = extraPaths.filter(
              (file) =>
                !excluded.has(file) &&
                !excludedDirectories.has(file) &&
                ![...gitPathParents(file)].some((parent) => excluded.has(parent)),
            );
            yield* resetIndex(
              commitPathspecs([...selection.filePaths, ...safePaths], selection.fromStdin),
              env,
            );
            return false;
          }),
        );
      }
      return committed.stdoutTruncated || comparisonTruncated;
    });
    // The commit is already recorded, so a failed sync is reported, not raised.
    const indexSyncFailed = yield* syncSelectedIndex().pipe(
      Effect.catch((cause) =>
        Effect.logWarning("committed, but could not sync the selected paths in the index", {
          cause,
        }).pipe(Effect.as(true)),
      ),
    );

    return { commitSha, indexSyncFailed };
  });

  // `push -u` exits 0 without the upstream when another writer holds the config lock.
  const recordPushedUpstream = Effect.fn("recordPushedUpstream")(
    function* (cwd: string, branch: string, remoteName: string, publishBranch: string) {
      // Without a prior upstream, Git ignores a merge ref with no remote, so losing the second
      // write leaves none rather than a wrong one.
      yield* writeConfigValue({
        cwd,
        key: `branch.${branch}.merge`,
        value: `refs/heads/${publishBranch}`,
      });
      yield* writeConfigValue({ cwd, key: `branch.${branch}.remote`, value: remoteName });
      // Matches what `push -u` sets for a remote upstream.
      const autoSetupRebase = yield* readConfigValue(cwd, "branch.autoSetupRebase");
      if (autoSetupRebase === "always" || autoSetupRebase === "remote") {
        yield* writeConfigValue({ cwd, key: `branch.${branch}.rebase`, value: "true" });
      }
      if ((yield* readCurrentUpstreamRef(cwd)) !== null) {
        return true;
      }
      // A remote with a separate push URL cannot fetch what was pushed from its fetch URL.
      if (!(yield* pushesOnlyToFetchUrl(cwd, remoteName))) {
        return true;
      }

      const mappedUpstream = yield* runGitStdout(
        "GitVcsDriver.pushCurrentBranch.readUpstreamMapping",
        cwd,
        ["for-each-ref", "--format=%(upstream)", `refs/heads/${branch}`],
      ).pipe(Effect.map((stdout) => stdout.trim()));
      if (mappedUpstream.length === 0) {
        // Use a glob refspec so subsequent remote fetches keep working after the branch is deleted.
        const fetchRefspec = `+refs/heads/${publishBranch}*:refs/remotes/${remoteName}/${publishBranch}*`;
        yield* executeGitRetryingConfigLock(
          "GitVcsDriver.pushCurrentBranch.recordFetchMapping",
          cwd,
          [
            "config",
            "--fixed-value",
            "--replace-all",
            `remote.${remoteName}.fetch`,
            fetchRefspec,
            fetchRefspec,
          ],
          { writesSharedConfig: true },
        );
      }
      yield* runGit(
        "GitVcsDriver.pushCurrentBranch.fetchUpstream",
        cwd,
        ["fetch", "--no-tags", "--no-auto-gc", "--", remoteName, `refs/heads/${publishBranch}`],
        { timeoutMs: null },
      );
      return (yield* readCurrentUpstreamRef(cwd)) !== null;
    },
    Effect.catch((cause) =>
      Effect.logWarning("pushed, but could not record the branch upstream", { cause }).pipe(
        Effect.as(false),
      ),
    ),
  );

  const resolvePrivatePullRequestPushDestination = Effect.fn(
    "resolvePrivatePullRequestPushDestination",
  )(function* (cwd: string, branch: string) {
    const url = yield* readConfigValue(cwd, privatePullRequestPushConfigKey(branch));
    if (url === null) return null;
    const [remoteName, pushRemote, mergeRef] = yield* Effect.all([
      readConfigValue(cwd, `branch.${branch}.remote`),
      readConfigValue(cwd, `branch.${branch}.pushRemote`),
      readConfigValue(cwd, `branch.${branch}.merge`),
    ]);
    const branchName = mergeRef?.startsWith("refs/heads/")
      ? mergeRef.slice("refs/heads/".length)
      : null;
    if (
      !remoteName ||
      remoteName !== pushRemote ||
      !branchName ||
      !(yield* pushesOnlyToFetchUrl(
        cwd,
        remoteName,
        sourceControlDefinitions.repositoryKeyFromRemote(url),
      ))
    ) {
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.resolvePrivatePullRequestPushDestination",
          cwd,
          args: ["push"],
        }),
        detail:
          "The private pull request's push remote has changed. Reopen the pull request to restore it.",
      });
    }
    return {
      remoteName,
      branchName,
      publishes: false,
      upstream: { remoteName, branchName, upstreamRef: `${remoteName}/${branchName}` },
      pushRemote: null,
    };
  });

  const pushesToUpstreamHead = (
    cwd: string,
    branch: string,
    upstreamBranch: string,
    upstreamRef: string,
  ) => {
    if (isAliasOfUpstreamHead(branch, upstreamBranch, upstreamRef)) return Effect.succeed(true);
    if (!isPrivatePullRequestWorktreeBranchName(upstreamBranch)) return Effect.succeed(false);
    return readConfigValue(cwd, directPullRequestUpstreamConfigKey(branch)).pipe(
      Effect.map((expected) => expected === upstreamRef),
    );
  };

  // `publishes` is false only when HEAD goes to the head of its current `upstream`.
  const resolvePushDestination = Effect.fn("resolvePushDestination")(function* (
    cwd: string,
    branch: string,
    hasUpstream: boolean,
  ) {
    const privateDestination = yield* resolvePrivatePullRequestPushDestination(cwd, branch);
    if (privateDestination) return privateDestination;
    if (!hasUpstream) {
      // A deleted upstream keeps its config: republish to it when it was this branch's own,
      // otherwise it was the base, so keep that before publishing.
      let goneUpstream: { remoteName: string; branchName: string } | null = null;
      let goneBaseUpstream: { remoteName: string; branchName: string; upstreamRef: string } | null =
        null;
      const mergeRef = yield* readConfigValue(cwd, `branch.${branch}.merge`);
      const mergeBranch = mergeRef?.startsWith("refs/heads/")
        ? mergeRef.slice("refs/heads/".length)
        : null;
      const configuredRemoteName = yield* readConfigValue(cwd, `branch.${branch}.remote`);
      if (mergeBranch && configuredRemoteName && configuredRemoteName !== ".") {
        if (
          yield* pushesToUpstreamHead(
            cwd,
            branch,
            mergeBranch,
            `${configuredRemoteName}/${mergeBranch}`,
          )
        ) {
          goneUpstream = { remoteName: configuredRemoteName, branchName: mergeBranch };
        } else {
          goneBaseUpstream = {
            remoteName: configuredRemoteName,
            branchName: mergeBranch,
            upstreamRef: `${configuredRemoteName}/${mergeBranch}`,
          };
        }
      }
      const remoteName = yield* resolvePushRemoteName(cwd, branch, goneUpstream?.remoteName);
      if (!remoteName) return null;
      // A gone local upstream still gets the full local name, as below.
      const branchName =
        goneUpstream?.branchName ??
        (configuredRemoteName === "." ? branch : resolvePublishBranchName(branch, remoteName));
      return {
        remoteName,
        branchName,
        publishes: true,
        upstream: goneBaseUpstream,
        pushRemote: null,
      };
    }

    if ((yield* readConfigValue(cwd, `branch.${branch}.remote`)) === ".") {
      const localUpstream = yield* readCurrentUpstreamRef(cwd, branch).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (localUpstream === null) return null;
      // A local upstream is a base; publish under the full local name so `origin/main` never lands on remote `main`.
      const remoteName = yield* resolvePushRemoteName(cwd, branch).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (!remoteName) return null;
      return {
        remoteName,
        branchName: branch,
        publishes: true,
        upstream: { remoteName: ".", branchName: localUpstream, upstreamRef: localUpstream },
        pushRemote: null,
      };
    }

    // Read the named branch's upstream, not HEAD's, which may have moved since `branch` was read.
    const upstreamRef = yield* readCurrentUpstreamRef(cwd, branch).pipe(
      Effect.orElseSucceed(() => null),
    );
    const upstream =
      upstreamRef === null
        ? null
        : yield* resolveCurrentUpstream(cwd, upstreamRef).pipe(Effect.orElseSucceed(() => null));
    if (!upstream) return null;
    if (yield* pushesToUpstreamHead(cwd, branch, upstream.branchName, upstream.upstreamRef)) {
      // A fork workflow pushes to the configured push remote and keeps the upstream for pulls, as plain `git push` does.
      const configuredPushRemote = yield* resolveConfiguredPushRemoteName(cwd, branch).pipe(
        Effect.orElseSucceed(() => null),
      );
      const pushRemote =
        configuredPushRemote && configuredPushRemote !== upstream.remoteName
          ? configuredPushRemote
          : null;
      return {
        remoteName: pushRemote ?? upstream.remoteName,
        branchName: upstream.branchName,
        publishes: false,
        upstream,
        pushRemote,
      };
    }
    const publishRemoteName = yield* resolvePushRemoteName(cwd, branch).pipe(
      Effect.orElseSucceed(() => null),
    );
    const remoteName = publishRemoteName ?? upstream.remoteName;
    return {
      remoteName,
      branchName: resolvePublishBranchName(branch, remoteName),
      publishes: true,
      upstream,
      pushRemote: null,
    };
  });

  const resolvePushTarget: GitVcsDriver.GitVcsDriver["Service"]["resolvePushTarget"] = Effect.fn(
    "resolvePushTarget",
  )(function* (cwd, current) {
    const destination = yield* resolvePushDestination(cwd, current.branch, current.hasUpstream);
    return destination
      ? {
          remoteName: destination.remoteName,
          branchName: destination.branchName,
          viaPushRemote: destination.pushRemote !== null,
        }
      : null;
  });

  const pushCurrentBranch: GitVcsDriver.GitVcsDriver["Service"]["pushCurrentBranch"] = Effect.fn(
    "pushCurrentBranch",
  )(function* (cwd, fallbackBranch, options) {
    // Refresh first so the branch, upstream and divergence reads below stay close together.
    yield* refreshStatusUpstream(cwd);
    const details = yield* readStatusDetailsRemote(cwd, false, false, true);
    if (options?.expectedBranch !== undefined && details.branch !== options.expectedBranch) {
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pushCurrentBranch",
          cwd,
          args: ["push"],
        }),
        detail: `${options.expectedBranch} is no longer checked out at ${cwd}. Nothing was pushed.`,
      });
    }
    const branch = details.branch ?? fallbackBranch;
    if (!branch) {
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pushCurrentBranch",
          cwd,
          args: ["push"],
        }),
        detail: "Cannot push from detached HEAD.",
      });
    }

    // The branch read above is compared and pushed by its own ref, so a checkout that changes
    // meanwhile cannot send, or vouch for, another branch's commits.
    const source = details.branch ? `refs/heads/${details.branch}` : "HEAD";
    // Callers pass exact Git remote names; trim() would strip Unicode whitespace Git allows.
    const requestedRemoteName = options?.remoteName || null;
    const privateDestination = requestedRemoteName
      ? yield* resolvePrivatePullRequestPushDestination(cwd, branch)
      : null;
    if (privateDestination && requestedRemoteName !== privateDestination.remoteName) {
      return yield* new GitCommandError({
        ...gitCommandContext({ operation: "GitVcsDriver.pushCurrentBranch", cwd, args: ["push"] }),
        detail: "A private pull request can only be pushed to its companion repository.",
      });
    }
    if (requestedRemoteName && !privateDestination) {
      const publishBranch = resolvePublishBranchName(branch, requestedRemoteName);
      yield* executeGitWithStableDiagnostics(
        "GitVcsDriver.pushCurrentBranch.pushWithRequestedRemote",
        cwd,
        ["push", "--", requestedRemoteName, `${source}:refs/heads/${publishBranch}`],
        { timeoutMs: null, pushes: true },
      );
      return {
        status: "pushed" as const,
        branch,
        upstreamBranch: `${requestedRemoteName}/${publishBranch}`,
        setUpstream: yield* recordPushedUpstream(cwd, branch, requestedRemoteName, publishBranch),
      };
    }

    const hasNoLocalDelta = details.aheadCount === 0 && details.behindCount === 0;
    const destination =
      privateDestination ?? (yield* resolvePushDestination(cwd, branch, details.hasUpstream));
    if (hasNoLocalDelta && details.hasUpstream) {
      if (!destination?.pushRemote) {
        // A local upstream and a separate push URL both leave the publish destination unchecked.
        if (
          !destination ||
          (destination.upstream?.remoteName !== "." &&
            (yield* pushesOnlyToFetchUrl(cwd, destination.remoteName)) &&
            // A branch that tracks a base has no remote branch of its own yet: nothing was deleted.
            (destination.publishes ||
              !(yield* remoteBranchGone(cwd, destination.remoteName, destination.branchName))))
        ) {
          return {
            status: "skipped_up_to_date" as const,
            branch,
            ...(details.upstreamRef ? { upstreamBranch: details.upstreamRef } : {}),
          };
        }
      } else {
        const { pushRemote, branchName } = destination;
        const pushRemoteRef = `${pushRemote}/${branchName}`;
        // The local ref can be stale when the branch was deleted or rewound elsewhere.
        const pushRemoteHasHead =
          (yield* pushesOnlyToFetchUrl(cwd, pushRemote)) &&
          (yield* fetchRemoteTrackingBranch({
            cwd,
            remoteName: pushRemote,
            remoteBranch: branchName,
          }).pipe(
            Effect.andThen(remoteRefContainsHead(cwd, pushRemoteRef, source)),
            Effect.orElseSucceed(() => false),
          ));
        if (pushRemoteHasHead) {
          return {
            status: "skipped_up_to_date" as const,
            branch,
            upstreamBranch: pushRemoteRef,
            pushRemote,
          };
        }
      }
    } else if (hasNoLocalDelta) {
      const comparableBaseBranch = yield* resolveBaseBranchForNoUpstream(cwd, branch).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (comparableBaseBranch) {
        if (!destination) {
          return {
            status: "skipped_up_to_date" as const,
            branch,
          };
        }

        // The configured diff base can contain HEAD while the publish branch is still behind.
        if (
          (yield* remoteRefContainsHead(
            cwd,
            `${destination.remoteName}/${destination.branchName}`,
            source,
          )) &&
          (yield* pushesOnlyToFetchUrl(cwd, destination.remoteName))
        ) {
          return {
            status: "skipped_up_to_date" as const,
            branch,
          };
        }
      }
    }

    if (
      !destination &&
      (!details.hasUpstream || (yield* readConfigValue(cwd, `branch.${branch}.remote`)) === ".")
    ) {
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pushCurrentBranch",
          cwd,
          args: ["push"],
        }),
        detail: "Cannot push because no git remote is configured for this repository.",
      });
    }

    if (destination?.publishes) {
      const { remoteName, branchName: publishBranch, upstream } = destination;
      // Publishing retargets the upstream, so preserve its comparison base first.
      if (upstream && (yield* readBranchBase(cwd, branch)) === null) {
        yield* writeConfigValue({
          cwd,
          key: branchBaseConfigKey(branch),
          value: upstream.branchName,
        });
        if (!(yield* readConfigValue(cwd, `branch.${branch}.t3-merge-base-ref`))) {
          yield* writeConfigValue({
            cwd,
            key: `branch.${branch}.t3-merge-base-ref`,
            value:
              upstream.remoteName === "."
                ? `refs/heads/${upstream.branchName}`
                : `refs/remotes/${upstream.upstreamRef}`,
          });
        }
      }
      yield* executeGitWithStableDiagnostics(
        upstream
          ? "GitVcsDriver.pushCurrentBranch.pushOwnBranch"
          : "GitVcsDriver.pushCurrentBranch.pushWithUpstream",
        cwd,
        ["push", "--", remoteName, `${source}:refs/heads/${publishBranch}`],
        { timeoutMs: null, pushes: true },
      );
      return {
        status: "pushed" as const,
        branch,
        upstreamBranch: `${remoteName}/${publishBranch}`,
        setUpstream: yield* recordPushedUpstream(cwd, branch, remoteName, publishBranch),
      };
    }

    if (destination?.upstream) {
      yield* executeGitWithStableDiagnostics(
        "GitVcsDriver.pushCurrentBranch.pushUpstream",
        cwd,
        ["push", "--", destination.remoteName, `${source}:refs/heads/${destination.branchName}`],
        { timeoutMs: null, pushes: true },
      );
      return {
        status: "pushed" as const,
        branch,
        ...(destination.pushRemote
          ? {
              upstreamBranch: `${destination.remoteName}/${destination.branchName}`,
              pushRemote: destination.pushRemote,
            }
          : { upstreamBranch: destination.upstream.upstreamRef }),
        setUpstream: false,
      };
    }

    if (options?.expectedBranch !== undefined) {
      // A plain push sends whatever is checked out now, which may no longer be the expected branch.
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pushCurrentBranch",
          cwd,
          args: ["push"],
        }),
        detail: `Could not resolve where to push ${options.expectedBranch}. Nothing was pushed.`,
      });
    }
    yield* executeGitWithStableDiagnostics("GitVcsDriver.pushCurrentBranch.push", cwd, ["push"], {
      timeoutMs: null,
      pushes: true,
    });
    return {
      status: "pushed" as const,
      branch,
      ...(details.upstreamRef ? { upstreamBranch: details.upstreamRef } : {}),
      setUpstream: false,
    };
  });

  const pullCurrentBranch: GitVcsDriver.GitVcsDriver["Service"]["pullCurrentBranch"] = Effect.fn(
    "pullCurrentBranch",
  )(function* (cwd) {
    const [refName, currentUpstreamRef] = yield* Effect.all(
      [
        readCurrentBranch("GitVcsDriver.pullCurrentBranch.branch", cwd),
        readCurrentUpstreamRef(cwd),
      ],
      { concurrency: 2 },
    );
    let upstreamRef = currentUpstreamRef;
    // `@{upstream}` needs the tracking ref, which `git pull` fetches when it is missing
    // (an unborn branch's first pull, or a deleted or pruned ref).
    if (upstreamRef === null && refName) {
      const [configuredRemote, mergeRef] = yield* Effect.all([
        readConfigValue(cwd, `branch.${refName}.remote`),
        readConfigValue(cwd, `branch.${refName}.merge`),
      ]);
      const mergeBranch = mergeRef?.replace(/^refs\/heads\//, "");
      if (configuredRemote && mergeBranch) {
        upstreamRef = configuredRemote === "." ? mergeBranch : `${configuredRemote}/${mergeBranch}`;
      }
    }
    if (!refName) {
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pullCurrentBranch",
          cwd,
          args: ["pull", "--ff-only"],
        }),
        detail: "Cannot pull from detached HEAD.",
      });
    }
    if (upstreamRef === null) {
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pullCurrentBranch",
          cwd,
          args: ["pull", "--ff-only"],
        }),
        detail: "Current branch has no upstream configured. Push with upstream first.",
      });
    }
    const remote = yield* readConfigValue(cwd, `branch.${refName}.remote`);
    // The upstream-only retry leaves other remote-tracking refs stale, so a claimed status
    // fetch must still run after it.
    let fetchedUpstreamOnly = false;
    if (remote) {
      const gitCommonDir = yield* resolveGitCommonDir(cwd);
      const pending = statusFetches.get(`${gitCommonDir}\0${remote}`);
      // The status wait can finish while its fetch still owns reference locks.
      // Let our existing writer finish before starting the pull's fetch.
      if (pending) {
        const claimed = yield* Effect.uninterruptible(
          Effect.gen(function* () {
            if (pending.state.phase !== "queued") return false;
            pending.state.phase = "claimed";
            yield* Effect.addFinalizer((exit) =>
              Deferred.succeed(
                pending.state.finished,
                Exit.isSuccess(exit) && !fetchedUpstreamOnly,
              ),
            );
            yield* Deferred.succeed(pending.state.claimed, undefined);
            return true;
          }),
        );
        if (!claimed) yield* Fiber.await(pending.fiber);
      }
    }
    const beforeSha = yield* runGitStdout(
      "GitVcsDriver.pullCurrentBranch.beforeSha",
      cwd,
      ["rev-parse", "HEAD"],
      true,
    ).pipe(Effect.map((stdout) => stdout.trim()));
    // After a successful pull, HEAD before and after decides the result, so its output is not
    // needed. A large fast-forward's diffstat can exceed the output cap, which must not fail a
    // pull Git applied.
    // A deadline would kill git mid-checkout (e.g. a slow LFS smudge) and strand a half-updated tree.
    const options = {
      timeoutMs: null,
      appendTruncationMarker: true,
      allowNonZeroExit: true,
    };
    let args = ["pull", "--ff-only"];
    let result = yield* executeGitWithStableDiagnostics(
      "GitVcsDriver.pullCurrentBranch.pull",
      cwd,
      args,
      options,
    );
    if (result.exitCode !== 0 && isRefLockFailure(result.stderr)) {
      const [remote, mergeRefs, currentBranch, currentSha] = yield* Effect.all([
        readConfigValue(cwd, `branch.${refName}.remote`),
        runGitStdout(
          "GitVcsDriver.pullCurrentBranch.mergeRefs",
          cwd,
          ["config", "--get-all", `branch.${refName}.merge`],
          true,
        ).pipe(Effect.map((stdout) => trimAsciiWhitespace(stdout).split("\n").filter(Boolean))),
        runGitStdout(
          "GitVcsDriver.pullCurrentBranch.currentBranch",
          cwd,
          ["symbolic-ref", "--quiet", "HEAD"],
          true,
        ).pipe(Effect.map(branchNameFromHeadRef)),
        runGitStdout("GitVcsDriver.pullCurrentBranch.currentSha", cwd, ["rev-parse", "HEAD"]).pipe(
          Effect.map((stdout) => stdout.trim()),
        ),
      ]);
      // A full fetch can fail on an unrelated branch's lock. Keep that fetch as the
      // default, but retry only the configured upstream before any checkout movement.
      const [mergeRef] = mergeRefs;
      if (
        remote &&
        mergeRef &&
        mergeRefs.length === 1 &&
        currentBranch === refName &&
        currentSha === beforeSha
      ) {
        args = ["pull", "--ff-only", "--", remote, mergeRef];
        fetchedUpstreamOnly = true;
        result = yield* executeGitWithStableDiagnostics(
          "GitVcsDriver.pullCurrentBranch.pull",
          cwd,
          args,
          options,
        );
      }
    }
    if (result.exitCode !== 0) {
      const reason = classifyGitFailure(result.stderr);
      return yield* new GitCommandError({
        ...gitCommandContext({ operation: "GitVcsDriver.pullCurrentBranch.pull", cwd, args }),
        ...(reason === null ? {} : { reason }),
        detail: fetchFailureDetail(result.stderr) ?? "git pull failed",
        exitCode: result.exitCode,
        stdoutLength: result.stdout.length,
        stderrLength: result.stderr.length,
      });
    }
    const afterSha = yield* runGitStdout(
      "GitVcsDriver.pullCurrentBranch.afterSha",
      cwd,
      ["rev-parse", "HEAD"],
      true,
    ).pipe(Effect.map((stdout) => stdout.trim()));

    return {
      status:
        beforeSha.length > 0 && beforeSha === afterSha
          ? ("skipped_up_to_date" as const)
          : ("pulled" as const),
      refName,
      upstreamRef,
    };
  }, Effect.scoped);

  const readRangeContext: GitVcsDriver.GitVcsDriver["Service"]["readRangeContext"] = Effect.fn(
    "readRangeContext",
  )(function* (cwd, baseRef) {
    const commitRange = `${baseRef}..HEAD`;
    const diffRange = `${baseRef}...HEAD`;
    const [commitSummary, diffSummary, diffPatch] = yield* Effect.all(
      [
        runGitStdoutWithOptions(
          "GitVcsDriver.readRangeContext.log",
          cwd,
          [
            "log",
            "--oneline",
            "--no-color",
            "--no-decorate",
            "--no-show-signature",
            "--encoding=UTF-8",
            "--end-of-options",
            commitRange,
          ],
          {
            maxOutputBytes: RANGE_COMMIT_SUMMARY_MAX_OUTPUT_BYTES,
            appendTruncationMarker: true,
          },
        ),
        runGitStdoutWithOptions(
          "GitVcsDriver.readRangeContext.diffStat",
          cwd,
          [
            "-c",
            "diff.relative=false",
            "diff",
            "--stat",
            "--no-color",
            "--end-of-options",
            diffRange,
          ],
          {
            maxOutputBytes: RANGE_DIFF_SUMMARY_MAX_OUTPUT_BYTES,
            appendTruncationMarker: true,
          },
        ),
        runGitStdoutWithOptions(
          "GitVcsDriver.readRangeContext.diffPatch",
          cwd,
          [
            "-c",
            "diff.relative=false",
            "diff",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--patch",
            "--minimal",
            "--end-of-options",
            diffRange,
          ],
          {
            maxOutputBytes: RANGE_DIFF_PATCH_MAX_OUTPUT_BYTES,
            appendTruncationMarker: true,
          },
        ).pipe(Effect.map(collapseBinaryFormatPatches)),
      ],
      { concurrency: "unbounded" },
    );

    return {
      commitSummary,
      diffSummary,
      diffPatch,
    };
  });

  const prepareReviewIndex = Effect.fn("prepareReviewIndex")(function* (
    cwd: string,
    untrackedPaths: ReadonlyArray<string>,
    allowPartial: boolean,
    knownIndexPath: string | undefined,
    isolated: boolean,
    gitConfigArgs: ReadonlyArray<string>,
  ) {
    const [stagedDeletionsStdout, indexValue] = yield* Effect.all(
      [
        isolated
          ? Effect.succeed("")
          : runGitStdoutWithOptions(
              "GitVcsDriver.readUnifiedWorkingTreeReviewDiff.stagedDeletions",
              cwd,
              [
                ...gitConfigArgs,
                "diff",
                "--cached",
                "--no-renames",
                "--name-only",
                "--diff-filter=D",
                "-z",
                "HEAD",
                "--",
              ],
              { allowNonZeroExit: true, maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES },
            ),
        isolated || knownIndexPath !== undefined
          ? Effect.succeed(knownIndexPath ?? "")
          : runGitStdout("GitVcsDriver.readUnifiedWorkingTreeReviewDiff.indexPath", cwd, [
              "rev-parse",
              "--git-path",
              "index",
            ]),
      ],
      { concurrency: 2 },
    );
    const stagedDeletions = new Set(stagedDeletionsStdout.split("\0").filter(Boolean));
    // Staged deletions never enter the index, so their worktree copies must not spend the budget.
    // A nested repository (listed with a trailing slash) with no commits cannot be indexed:
    // Git before 2.53 fails the add, and later versions accept it and then fail every diff.
    const candidates = yield* Effect.filter(
      untrackedPaths.filter((relativePath) => !stagedDeletions.has(relativePath)),
      (relativePath) =>
        relativePath.endsWith("/")
          ? executeGit(
              "GitVcsDriver.readUnifiedWorkingTreeReviewDiff.nestedRepositoryHead",
              path.resolve(cwd, relativePath),
              ["rev-parse", "--verify", "--quiet", "HEAD"],
              { allowNonZeroExit: true },
            ).pipe(Effect.map((result) => result.exitCode !== 1))
          : Effect.succeed(true),
      { concurrency: 16 },
    );
    const stats = yield* Effect.forEach(
      candidates,
      (relativePath) =>
        fileSystem.lstat(path.resolve(cwd, relativePath)).pipe(
          Effect.map((info) => ({
            relativePath,
            size: info.type === "File" ? Number(info.size) : 0,
          })),
          // A path deleted since ls-files listed it would fail the whole intent-to-add.
          Effect.catchTags({
            PlatformError: (error) =>
              Effect.succeed(error.reason._tag === "NotFound" ? null : { relativePath, size: 0 }),
          }),
        ),
      { concurrency: 16 },
    );
    const sizes = stats.filter((stat) => stat !== null);
    // Smallest first, so which files fit does not depend on how their names sort.
    const pathsToAdd: string[] = [];
    let bytes = 0;
    for (const { relativePath, size } of sizes.toSorted((left, right) => left.size - right.size)) {
      bytes += size;
      if (bytes > REVIEW_UNTRACKED_MAX_BYTES) break;
      pathsToAdd.push(relativePath);
    }
    const omitted = pathsToAdd.length < sizes.length;
    if (pathsToAdd.length === 0 || (omitted && !allowPartial)) return { env: undefined, omitted };

    const prefix = `t3code-review-index-${process.pid}-`;
    // The pathspec excludes every other entry, so an index holding only the added paths diffs
    // the same as a copy of the real one. Git reads the missing file as an empty index.
    const tempIndexPath = isolated
      ? path.join(yield* fileSystem.makeTempDirectoryScoped({ prefix }), "index")
      : yield* fileSystem.makeTempFileScoped({ prefix });
    const env = { GIT_INDEX_FILE: tempIndexPath } satisfies NodeJS.ProcessEnv;
    const tempIndexConfig = [
      ...gitConfigArgs,
      "-c",
      "core.splitIndex=false",
      "-c",
      "splitIndex.sharedIndexExpire=never",
    ];
    if (!isolated) {
      const indexPath = knownIndexPath ?? path.resolve(cwd, indexValue.replace(/\n$/, ""));
      const indexExists = yield* fileSystem.exists(indexPath);
      if (indexExists) {
        const { mtime } = yield* fileSystem.stat(indexPath);
        yield* fileSystem.copyFile(indexPath, tempIndexPath);
        // stat truncates bigint times to ms; floor seconds to avoid making preceding-second files racy.
        const indexTime = Option.isSome(mtime)
          ? Math.max(0, Math.floor(mtime.value.getTime() / 1000))
          : 0;
        yield* fileSystem.utimes(tempIndexPath, indexTime, indexTime);
      } else {
        yield* executeGit(
          "GitVcsDriver.review.emptyIndex",
          cwd,
          [...gitConfigArgs, "read-tree", "--empty"],
          { env },
        );
      }
      yield* executeGit(
        "GitVcsDriver.readUnifiedWorkingTreeReviewDiff.expandSplitIndex",
        cwd,
        [...tempIndexConfig, "update-index", "--no-split-index"],
        { env },
      );
    }
    const addSparse = yield* gitAtLeast(cwd, 34);
    const added = yield* executeGit(
      "GitVcsDriver.readUnifiedWorkingTreeReviewDiff.addUntracked",
      cwd,
      [
        ...tempIndexConfig,
        // Avoid redundant tracked-entry pathspec matching in this disposable index.
        "-c",
        "core.preloadIndex=false",
        // Sparse checkout refuses to add untracked files outside the cone (Git 2.34+), failing the
        // whole review. Turning sparse checkout off instead corrupts a sparse index's directory entries.
        ...(addSparse ? [] : ["-c", "core.sparseCheckout=false"]),
        "--literal-pathspecs",
        "add",
        ...(addSparse ? ["--sparse"] : []),
        "--intent-to-add",
        "--pathspec-from-file=-",
        "--pathspec-file-nul",
      ],
      { env, stdin: `${pathsToAdd.join("\0")}\0`, allowNonZeroExit: true },
    );
    // One listed path that vanished or became ignored since ls-files fails the whole add.
    if (added.exitCode !== 0) {
      return { unavailable: "Untracked files changed while they were being counted." };
    }
    return { env, omitted };
  });

  const readEmptyTreeHash = Effect.fn("readEmptyTreeHash")(function* (cwd: string) {
    const stdout = yield* runGitStdout("GitVcsDriver.review.emptyTree", cwd, [
      "hash-object",
      "-t",
      "tree",
      "/dev/null",
    ]);
    return stdout.trim();
  });

  const listUntrackedReviewPaths = (
    cwd: string,
    pathArgs: ReadonlyArray<string>,
    isolated: boolean,
    gitConfigArgs: ReadonlyArray<string> = [],
  ) => {
    const listUntracked = (withTree: boolean) =>
      executeGit(
        "GitVcsDriver.review.listUntracked",
        cwd,
        [
          ...gitConfigArgs,
          "ls-files",
          "--others",
          "--exclude-standard",
          ...(withTree ? ["--with-tree=HEAD"] : []),
          "-z",
          "--",
          ...pathArgs,
        ],
        { maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES, allowNonZeroExit: withTree },
      );
    // An isolated index skips prepareReviewIndex's staged-deletion read, so --with-tree drops them
    // here. It fails only without a HEAD, where nothing can be a staged deletion.
    return (
      isolated
        ? listUntracked(true).pipe(
            Effect.filterOrElse(
              (result) => result.exitCode === 0,
              () => listUntracked(false),
            ),
          )
        : listUntracked(false)
    ).pipe(Effect.map(splitNullSeparatedGitStdoutPaths));
  };

  const prepareUntrackedReviewIndexOrReason = Effect.fn("prepareUntrackedReviewIndex")(function* (
    cwd: string,
    pathArgs: ReadonlyArray<string>,
    onlyPath: string | undefined,
    allowPartial: boolean,
    knownIndexPath?: string,
    gitConfigArgs: ReadonlyArray<string> = [],
    /** What `pathArgs` name, when all of it is already listed as untracked. */
    listed?: ReadonlyArray<string>,
  ) {
    // Only the untracked path itself in the pathspec: a rename's tracked previous path needs its
    // real index entry.
    const isolated = listed !== undefined || (onlyPath !== undefined && pathArgs.length === 1);
    const untracked =
      listed ??
      (yield* listUntrackedReviewPaths(cwd, pathArgs, isolated, gitConfigArgs).pipe(
        Effect.catchTags({
          GitCommandError: (error) =>
            Effect.succeed({ unavailable: `Could not list untracked files: ${error.detail}` }),
        }),
      ));
    if ("unavailable" in untracked) return untracked;
    // ls-files lists a nested repository with a trailing slash; its diff path has none.
    const paths = untracked.filter(
      (candidate) =>
        onlyPath === undefined || candidate === onlyPath || candidate === `${onlyPath}/`,
    );
    if (paths.length === 0) return { env: undefined, omitted: false };
    if (paths.length > REVIEW_UNTRACKED_MAX_FILES)
      return { unavailable: "Too many untracked files to count." };
    const index = yield* prepareReviewIndex(
      cwd,
      paths,
      allowPartial,
      knownIndexPath,
      isolated,
      gitConfigArgs,
    ).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          Effect.fail(
            new GitCommandError({
              operation: "GitVcsDriver.prepareReviewIndex",
              cwd,
              command: "git diff",
              detail: "Could not prepare the review index.",
              cause,
            }),
          ),
      }),
    );
    if ("unavailable" in index) return index;
    if (index.omitted && !allowPartial)
      return { unavailable: "Untracked files are too large to count." };
    return index;
  });
  const prepareUntrackedReviewIndex = (
    cwd: string,
    pathArgs: ReadonlyArray<string>,
    onlyPath: string | undefined,
    listed: ReadonlyArray<string> | undefined,
  ) =>
    prepareUntrackedReviewIndexOrReason(
      cwd,
      pathArgs,
      onlyPath,
      true,
      undefined,
      undefined,
      listed,
    ).pipe(Effect.map((result) => ("unavailable" in result ? null : result)));

  const resolveReviewMergeBase = Effect.fn("resolveReviewMergeBase")(function* (
    cwd: string,
    branch: string | null,
    explicitBaseRef?: string,
  ) {
    const base =
      explicitBaseRef !== undefined
        ? ((yield* resolveComparisonBaseRef(cwd, explicitBaseRef)) ?? {
            baseRef: explicitBaseRef,
            comparisonRef:
              !explicitBaseRef.startsWith("refs/") && (yield* branchExists(cwd, explicitBaseRef))
                ? `refs/heads/${explicitBaseRef}`
                : explicitBaseRef,
          })
        : branch
          ? yield* resolveBaseBranchForNoUpstream(cwd, branch, {
              allowRemoteOfCurrent: true,
            }).pipe(Effect.orElseSucceed(() => null))
          : null;
    if (base === null) return { baseRef: null, mergeBase: "HEAD" };
    const { baseRef, comparisonRef } = base;
    const args = ["merge-base", "--end-of-options", comparisonRef, "HEAD"];
    const result = yield* executeGit("GitVcsDriver.resolveReviewMergeBase", cwd, args, {
      allowNonZeroExit: true,
    });
    const mergeBase = result.stdout.trim();
    if (result.exitCode !== 0 || mergeBase.length === 0) {
      const head = yield* executeGit(
        "GitVcsDriver.resolveReviewMergeBase.head",
        cwd,
        ["rev-parse", "--verify", "--quiet", "HEAD"],
        { allowNonZeroExit: true },
      );
      if (explicitBaseRef === undefined && head.exitCode !== 0) {
        return { baseRef: null, mergeBase: "HEAD" };
      }
      return yield* new GitCommandError({
        ...gitCommandContext({ operation: "GitVcsDriver.resolveReviewMergeBase", cwd, args }),
        detail: `Could not find a common commit between '${baseRef}' and HEAD.`,
        exitCode: result.exitCode,
      });
    }
    return { baseRef, mergeBase };
  });

  const readBranchChangeTotals = Effect.fn("readBranchChangeTotals")(function* (
    cwd: string,
    branch: string | null,
    options?: {
      readonly untrackedRoots: ReadonlyArray<string>;
      readonly untrackedRootsGeneration: number;
      readonly headOid: string | null;
      readonly workingTreeTotals?: { readonly insertions: number; readonly deletions: number };
      readonly indexPath?: string;
      readonly env?: NodeJS.ProcessEnv;
    },
  ) {
    const resolved = yield* resolveReviewMergeBase(cwd, branch);
    // A rename after `git status` read HEAD moves the base config away, so the base was guessed.
    const { baseRef, mergeBase } =
      branch === null || (yield* branchExists(cwd, branch))
        ? resolved
        : { baseRef: null, mergeBase: "HEAD" };
    // Untracked files need a temporary index. Otherwise the same base gives the same totals.
    if (
      options?.workingTreeTotals &&
      options.untrackedRoots.length === 0 &&
      (mergeBase === "HEAD" || mergeBase === options.headOid)
    ) {
      return { baseRef, ...options.workingTreeTotals };
    }
    // A moved HEAD or merge base skips the backoff and diffs again.
    const diffKey = options?.headOid ? `${options.headOid}\0${mergeBase}` : null;
    const diffFailure = branchTotalsDiffFailures.get(cwd);
    if (
      diffFailure !== undefined &&
      diffFailure.key === diffKey &&
      (yield* Clock.currentTimeMillis) < diffFailure.retryAt
    ) {
      return yield* new GitCommandError({
        operation: "GitVcsDriver.readBranchChangeTotals",
        command: "git diff --numstat",
        cwd,
        detail: diffFailure.detail,
      });
    }
    const roots = options?.untrackedRoots ?? [];
    // Bound pathspec matching work and stay below Windows' command-line limit.
    const pathspecs =
      roots.length <= 128 && roots.reduce((length, root) => length + root.length + 16, 0) < 8_000
        ? roots.map((root) => `:(top,literal)${root}`)
        : [];
    // A failed scan keeps its backoff while every root it scanned is still untracked.
    const rootsKey = roots.join("\0");
    const remembered = untrackedTotalsFailures.get(cwd);
    if (
      remembered !== undefined &&
      untrackedRootsKeyIncludes(rootsKey, remembered.roots) &&
      (yield* Clock.currentTimeMillis) < remembered.retryAt
    ) {
      return yield* new GitCommandError({
        operation: "GitVcsDriver.readBranchChangeTotals",
        command: "git ls-files",
        cwd,
        detail: remembered.detail,
      });
    }
    // Status always lists untracked files, so no roots means there are none to scan.
    const untracked =
      roots.length === 0
        ? { env: undefined, omitted: false }
        : yield* prepareUntrackedReviewIndexOrReason(
            cwd,
            pathspecs,
            undefined,
            false,
            options?.indexPath,
            WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
          );
    if ("unavailable" in untracked) {
      const latestRoots = untrackedRootsGenerations.get(cwd);
      // A listing that overlapped a removed root is stale, even if the root came back.
      if (
        latestRoots !== undefined &&
        options !== undefined &&
        latestRoots.keptSince <= options.untrackedRootsGeneration &&
        untrackedRootsKeyIncludes(latestRoots.roots, rootsKey)
      ) {
        const count =
          remembered !== undefined && untrackedRootsKeyIncludes(rootsKey, remembered.roots)
            ? remembered.count + 1
            : 1;
        untrackedTotalsFailures.delete(cwd);
        untrackedTotalsFailures.set(cwd, {
          roots: rootsKey,
          count,
          retryAt:
            (yield* Clock.currentTimeMillis) +
            Math.min(
              UNTRACKED_TOTALS_RETRY_MIN_MS * 2 ** (count - 1),
              UNTRACKED_TOTALS_RETRY_MAX_MS,
            ),
          detail: untracked.unavailable,
        });
        if (untrackedTotalsFailures.size > STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY) {
          const oldestKey = untrackedTotalsFailures.keys().next().value;
          if (oldestKey !== undefined) untrackedTotalsFailures.delete(oldestKey);
        }
      }
      return yield* new GitCommandError({
        operation: "GitVcsDriver.readBranchChangeTotals",
        command: "git ls-files",
        cwd,
        detail: untracked.unavailable,
      });
    }
    untrackedTotalsFailures.delete(cwd);
    const readNumstat = (ref: string) =>
      executeGit(
        "GitVcsDriver.readBranchChangeTotals",
        cwd,
        // Plumbing: porcelain diff refreshes and rewrites the real index, taking index.lock.
        [...WORKSPACE_GIT_HARDENED_CONFIG_ARGS, "diff-index", "-M", "--numstat", "-z", ref, "--"],
        {
          allowNonZeroExit: true,
          maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES,
          env: { ...options?.env, ...untracked.env },
        },
      );
    let result = yield* readNumstat(mergeBase).pipe(
      Effect.tapError((error) =>
        Effect.gen(function* () {
          if (diffKey === null) return;
          const count = diffFailure?.key === diffKey ? diffFailure.count + 1 : 1;
          branchTotalsDiffFailures.delete(cwd);
          branchTotalsDiffFailures.set(cwd, {
            key: diffKey,
            count,
            retryAt:
              (yield* Clock.currentTimeMillis) +
              Math.min(
                UNTRACKED_TOTALS_RETRY_MIN_MS * 2 ** (count - 1),
                UNTRACKED_TOTALS_RETRY_MAX_MS,
              ),
            detail: error.detail,
          });
          if (branchTotalsDiffFailures.size > STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY) {
            const oldestKey = branchTotalsDiffFailures.keys().next().value;
            if (oldestKey !== undefined) branchTotalsDiffFailures.delete(oldestKey);
          }
        }),
      ),
    );
    branchTotalsDiffFailures.delete(cwd);
    if (result.exitCode !== 0 && mergeBase === "HEAD" && isUnbornHeadStderr(result.stderr)) {
      result = yield* readNumstat(yield* readEmptyTreeHash(cwd));
    }
    if (result.exitCode !== 0) {
      return yield* new GitCommandError({
        operation: "GitVcsDriver.readBranchChangeTotals",
        command: "git diff --numstat",
        cwd,
        detail: "Could not read Changes totals.",
        exitCode: result.exitCode,
      });
    }
    let insertions = 0;
    let deletions = 0;
    for (const file of parseReviewNumstatWithMeta(result.stdout).files) {
      insertions += file.additions;
      deletions += file.deletions;
    }
    return { baseRef, insertions, deletions };
  }, Effect.scoped);

  const reviewCommitError = (cwd: string, detail: string) =>
    new GitCommandError({
      operation: "GitVcsDriver.reviewCommit",
      command: "git cat-file",
      cwd,
      detail,
    });

  const resolveReviewCommit = Effect.fn("resolveReviewCommit")(function* (
    cwd: string,
    sha: string,
  ) {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(sha)) {
      return yield* reviewCommitError(cwd, "Selected commit is invalid or no longer available.");
    }
    const object = yield* executeGit(
      "GitVcsDriver.reviewCommit.parents",
      cwd,
      ["cat-file", "commit", sha],
      { allowNonZeroExit: true, env: { GIT_NO_LAZY_FETCH: "1" } },
    );
    if (object.exitCode !== 0) {
      return yield* reviewCommitError(cwd, "Selected commit is invalid or no longer available.");
    }
    // The raw object keeps the parents a shallow clone grafts away, so a boundary is not a root.
    const secondLine = object.stdout.split("\n", 2)[1];
    const firstParent = secondLine?.startsWith("parent ") ? secondLine.slice(7) : undefined;
    if (firstParent !== undefined) {
      const parent = yield* executeGit(
        "GitVcsDriver.reviewCommit.parent",
        cwd,
        ["cat-file", "-e", `${firstParent}^{commit}`],
        { allowNonZeroExit: true, env: { GIT_NO_LAZY_FETCH: "1" } },
      );
      if (parent.exitCode !== 0) {
        return yield* reviewCommitError(cwd, "Selected commit's parent is not available locally.");
      }
    }
    return { sha: sha.toLowerCase(), parent: firstParent ?? (yield* readEmptyTreeHash(cwd)) };
  });

  const readReviewCommitMessage = Effect.fn("GitVcsDriver.readReviewCommitMessage")(function* (
    cwd: string,
    sha: string,
  ) {
    const result = yield* executeGit(
      "GitVcsDriver.readReviewCommitMessage",
      cwd,
      ["show", "-s", "--no-notes", "--no-show-signature", "--encoding=UTF-8", "--format=%s", sha],
      { maxOutputBytes: 8_192, appendTruncationMarker: true },
    );
    const endOfSubject = result.stdout.indexOf("\n");
    return {
      subject: truncateReviewSubject(
        result.stdout.slice(0, endOfSubject < 0 ? undefined : endOfSubject),
      ),
    };
  });

  const getReviewBranchCommits = Effect.fn("getReviewBranchCommits")(function* (
    input: ReviewBranchCommitsInput,
  ) {
    const repository = yield* resolveReviewRepository(input.cwd, true);
    if (!repository?.worktreeRoot) return { commits: [], truncated: false };
    const cwd = repository.worktreeRoot;
    const head = yield* executeGit(
      "GitVcsDriver.getReviewBranchCommits.head",
      cwd,
      ["rev-parse", "--verify", "--quiet", "HEAD"],
      { allowNonZeroExit: true },
    );
    if (head.exitCode !== 0) {
      if (head.exitCode === 1 && head.stderr.trim() === "") {
        return { commits: [], truncated: false };
      }
      return yield* reviewCommitError(cwd, "Could not resolve the current branch commit.");
    }
    const { mergeBase } = yield* resolveReviewMergeBase(
      cwd,
      repository.currentBranch,
      input.baseRef,
    );
    const result = yield* executeGit(
      "GitVcsDriver.getReviewBranchCommits",
      cwd,
      [
        "log",
        "-z",
        "--no-notes",
        "--no-show-signature",
        "--encoding=UTF-8",
        "--format=%H%x00%s%x00%cI",
        `--max-count=${REVIEW_BRANCH_COMMIT_LIMIT + 1}`,
        `${mergeBase}..HEAD`,
      ],
      {
        maxOutputBytes: REVIEW_BRANCH_COMMIT_MAX_OUTPUT_BYTES,
        appendTruncationMarker: true,
      },
    );
    if (!result.stdoutTruncated && result.stdout.length > 0 && !result.stdout.endsWith("\0")) {
      return yield* reviewCommitError(cwd, "Could not read branch commit metadata.");
    }
    const fields = result.stdout.split("\0");
    const completeFieldCount = fields.length - 1;
    const commits: Array<{ sha: string; subject: string; committedAt: string }> = [];
    for (
      let index = 0;
      index + 2 < completeFieldCount && commits.length <= REVIEW_BRANCH_COMMIT_LIMIT;
      index += 3
    ) {
      const sha = fields[index];
      const subject = fields[index + 1];
      const committedAt = fields[index + 2];
      if (
        !sha ||
        subject === undefined ||
        !committedAt ||
        !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(sha)
      ) {
        return yield* reviewCommitError(cwd, "Could not read branch commit metadata.");
      }
      commits.push({ sha, subject: truncateReviewSubject(subject), committedAt });
    }
    if (result.stdoutTruncated && commits.length === 0) {
      return yield* reviewCommitError(cwd, "Branch commit metadata exceeds the response limit.");
    }
    return {
      commits: commits.slice(0, REVIEW_BRANCH_COMMIT_LIMIT),
      truncated: result.stdoutTruncated || commits.length > REVIEW_BRANCH_COMMIT_LIMIT,
    };
  });

  type ReviewTrackedDiff = {
    readonly stdout: string;
    readonly stdoutTruncated: boolean;
    readonly files: ReadonlyArray<ReviewDiffFileStat>;
  };
  // A trackedOnly read, kept by its completionToken so the complete read that follows it adds
  // only the untracked files. Taken once, so a later complete read always reads fresh.
  const trackedReviewPreviews = new Map<
    string,
    {
      readonly key: string;
      readonly expiresAt: number;
      readonly repository: { readonly worktreeRoot: string; readonly currentBranch: string | null };
      readonly review: { readonly baseRef: string | null; readonly mergeBase: string | null };
      readonly dirty: ReviewTrackedDiff;
      readonly base: ReviewTrackedDiff;
    }
  >();
  const trackedReviewPreviewKey = (input: ReviewDiffPreviewInput) =>
    JSON.stringify([
      input.cwd,
      input.baseRef ?? null,
      input.sourceKind ?? null,
      input.ignoreWhitespace === true,
      input.metadataOnly === true,
      input.includeFileFingerprints === true,
    ]);
  const takeTrackedReviewPreview = Effect.fn("takeTrackedReviewPreview")(function* (
    input: ReviewDiffPreviewInput,
  ) {
    if (input.completionToken === undefined || input.trackedOnly) return undefined;
    const entry = trackedReviewPreviews.get(input.completionToken);
    if (entry === undefined) return undefined;
    trackedReviewPreviews.delete(input.completionToken);
    if (entry.key !== trackedReviewPreviewKey(input)) return undefined;
    if ((yield* Clock.currentTimeMillis) > entry.expiresAt) return undefined;
    return entry;
  });

  const hashReviewDiff = (cwd: string, diff: string, files: ReadonlyArray<ReviewDiffFileStat>) =>
    digest.digest(Digest.sha256, new TextEncoder().encode(JSON.stringify([diff, files]))).pipe(
      Effect.map(Hex.encode),
      Effect.mapError(
        (cause) =>
          new GitCommandError({
            operation: "GitVcsDriver.getReviewDiffPreview.hash",
            command: "crypto.digest SHA-256",
            cwd,
            detail: "Failed to hash review diff.",
            cause,
          }),
      ),
    );

  const reviewPathspecs = (files: ReadonlyArray<ReviewDiffFileInput>) =>
    files
      .flatMap((file) => [file.path, ...(file.previousPath ? [file.previousPath] : [])])
      .map((path) => `:(top,literal)${path}`);

  // `group` holds `input.file` and any files read with it, which then share its Git processes.
  // `untracked` lists them as `ls-files` does when Git tracks none of them.
  const readReviewDiffPreview = Effect.fn("readReviewDiffPreview")(function* (
    input: ReviewDiffPreviewInput,
    group: ReadonlyArray<ReviewDiffFileInput> = input.file ? [input.file] : [],
    untracked?: ReadonlyArray<string>,
  ) {
    const pathArgs = reviewPathspecs(group);
    const patchLimit = input.file
      ? REVIEW_DIFF_FILE_MAX_OUTPUT_BYTES
      : REVIEW_DIFF_PATCH_MAX_OUTPUT_BYTES;
    if (
      input.sourceKind !== undefined &&
      input.file &&
      input.file.sourceKind !== input.sourceKind
    ) {
      return yield* new GitCommandError({
        operation: "GitVcsDriver.getReviewDiffPreview",
        command: "git diff",
        cwd: input.cwd,
        detail: "Review source selectors must agree.",
      });
    }
    const sourceKind = input.file?.sourceKind ?? input.sourceKind;
    const previewMergeBase =
      input.file?.sourceKind === "branch-range" ? input.mergeBase : undefined;
    const needsCurrentBranch =
      input.commitSha === undefined &&
      input.file?.sourceKind !== "commit" &&
      sourceKind !== "working-tree" &&
      previewMergeBase === undefined;
    const reusesTracked = input.file === undefined && input.commitSha === undefined;
    const tracked = reusesTracked ? yield* takeTrackedReviewPreview(input) : undefined;
    const repository =
      tracked?.repository ??
      (yield* resolveReviewRepository(input.cwd, needsCurrentBranch).pipe(
        Effect.catchTags({
          GitCommandError: (error) =>
            isMissingGitCwdError(error) ? Effect.succeed(null) : Effect.fail(error),
        }),
      ));
    if (!repository?.worktreeRoot) {
      return {
        cwd: input.cwd,
        generatedAt: yield* DateTime.now,
        sources: [],
      };
    }

    const cwd = repository.worktreeRoot;
    // Share one 1 MiB content-hash budget and per-path caches across comparison sources in a
    // single preview request so omitting `sourceKind` never doubles working-tree reads. A group
    // has room to hash each of its files twice: before the patch and to confirm it afterwards.
    let unreservedHashBytes = Math.max(
      REVIEW_FILE_FINGERPRINT_TOTAL_BYTES,
      group.length * 2 * REVIEW_FILE_FINGERPRINT_MAX_BYTES,
    );
    // Serialize reads that grow beyond their stat reservation so concurrent growing files
    // cannot starve each other or overshoot the shared 1 MiB budget.
    const growthSemaphore = Semaphore.makeUnsafe(1);
    type HashedContent = { readonly hash: string; readonly bytes: Uint8Array };
    const workingTreeHashCache = new Map<string, Deferred.Deferred<HashedContent | null>>();
    const symlinkTargetHashCache = new Map<string, Deferred.Deferred<HashedContent | null>>();
    // What a file read's fingerprints hashed, so the patch's header can confirm that Git
    // diffed the same blobs and modes.
    type FingerprintedContent = {
      readonly meta: ParsedReviewRawMeta;
      readonly binary: boolean;
      // A blob OID from `--raw`, or hashed worktree bytes (`path` null: a raw symlink target).
      readonly newContent:
        | string
        | {
            readonly bytes: Uint8Array;
            readonly path: string | null;
            // The index holds LF-only text or the empty blob, so it cannot inhibit CRLF conversion.
            readonly lfIndex: boolean;
          };
    };
    const fingerprintedContent = new WeakMap<ReviewDiffFileStat, FingerprintedContent>();
    const normalizedCwd = path.resolve(cwd);
    type ParsedPathAttributes = {
      readonly encoded: string;
      readonly filter: string | null;
      readonly autoEol: boolean | undefined;
    };
    type ConversionConfig = {
      readonly digest: string;
      readonly externalCleanFilters: ReadonlySet<string>;
      readonly autoCrlf: boolean;
    };
    const combinedConversionHashCache = new Map<string, string>();
    let conversionConfigDeferred: Deferred.Deferred<ConversionConfig | null> | undefined;
    const resolveRepoFilePath = (repoRelativePath: string): string | null => {
      const fullPath = path.resolve(normalizedCwd, repoRelativePath);
      const relative = path.relative(normalizedCwd, fullPath);
      if (
        relative === "" ||
        relative === ".." ||
        relative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relative)
      ) {
        return null;
      }
      return fullPath;
    };
    const formatFingerprint = (
      oldTag: string,
      contentTag: string,
      conversionHash: string,
      status: string,
    ): string => `${oldTag}:${contentTag}-${conversionHash}:${status}`;
    const parseCheckAttrOutput = (
      stdout: string,
      expectedPaths: ReadonlyArray<string>,
    ): Map<string, ParsedPathAttributes> | null => {
      if (stdout.length > 0 && !stdout.endsWith("\0")) return null;
      const fields = stdout.length === 0 ? [] : stdout.slice(0, -1).split("\0");
      if (fields.length % 3 !== 0) return null;
      const byPath = new Map<
        string,
        { entries: Array<string>; filter: string | null; autoEol?: boolean }
      >();
      for (const expectedPath of expectedPaths) {
        byPath.set(expectedPath, { entries: [], filter: null });
      }
      for (let index = 0; index < fields.length; index += 3) {
        const filePath = fields[index]!;
        const attr = fields[index + 1]!;
        const value = fields[index + 2]!;
        const entry = byPath.get(filePath);
        if (entry === undefined) return null;
        entry.entries.push(`${attr.length}:${attr}=${value.length}:${value}`);
        if (attr === "filter") {
          entry.filter = value;
        } else if (attr === "text") {
          entry.autoEol = value === "auto";
        } else if (attr === "eol" || attr === "crlf") {
          entry.autoEol ??= false;
        }
      }
      const parsed = new Map<string, ParsedPathAttributes>();
      for (const [filePath, entry] of byPath) {
        entry.entries.sort();
        parsed.set(filePath, {
          encoded: entry.entries.join("\0"),
          filter: entry.filter,
          autoEol: entry.autoEol,
        });
      }
      return parsed;
    };
    const parseConversions = (stdout: string) => {
      let autoCrlf = false;
      if (stdout.length > 0 && !stdout.endsWith("\0")) return null;
      const cleanActive = new Map<string, boolean>();
      const processActive = new Map<string, boolean>();
      for (const record of stdout.slice(0, -1).split("\0")) {
        const newlineIndex = record.indexOf("\n");
        const key = newlineIndex === -1 ? record : record.slice(0, newlineIndex);
        const value = newlineIndex === -1 ? null : record.slice(newlineIndex + 1);
        if (key === "core.autocrlf") {
          autoCrlf = value === null || /^(?:true|yes|on|1|input)$/i.test(value);
        }
        if (!key.startsWith("filter.")) continue;
        // Treat valueless keys (omitting `\n`) as active so malformed config fails closed;
        // an explicit empty value (`""`) disables an inherited clean/process filter.
        const isActive = value === null || value.length > 0;
        if (key.endsWith(".clean") && key.length >= "filter.".length + ".clean".length) {
          cleanActive.set(key.slice("filter.".length, -".clean".length), isActive);
        } else if (key.endsWith(".process") && key.length >= "filter.".length + ".process".length) {
          processActive.set(key.slice("filter.".length, -".process".length), isActive);
        }
      }
      const filters = new Set<string>();
      for (const [name, active] of cleanActive) {
        if (active) filters.add(name);
      }
      for (const [name, active] of processActive) {
        if (active) filters.add(name);
      }
      return { externalCleanFilters: filters, autoCrlf };
    };
    const readConversionConfig = Effect.fnUntraced(function* () {
      if (conversionConfigDeferred !== undefined) {
        return yield* Deferred.await(conversionConfigDeferred);
      }
      const deferred = Deferred.makeUnsafe<ConversionConfig | null>();
      conversionConfigDeferred = deferred;
      return yield* Effect.gen(function* () {
        const hostEnv = yield* HostProcess.Environment;
        // Only `git config` honors `GIT_CONFIG`; `git diff` reads the full config stack.
        const env: NodeJS.ProcessEnv = { GIT_CONFIG: undefined };
        // Replace refs change diffed content without changing the OIDs fingerprints hash.
        if (hostEnv.GIT_REPLACE_REF_BASE) return null;
        const [result, replaceRefs] = yield* Effect.all(
          [
            executeGit(
              "GitVcsDriver.getReviewDiffPreview.conversionConfig",
              cwd,
              ["config", "--includes", "--null", "--get-regexp", "^(core\\.|diff\\.|filter\\.)"],
              {
                allowNonZeroExit: true,
                maxOutputBytes: REVIEW_FILE_FINGERPRINT_MAX_BYTES,
                env,
              },
            ),
            executeGit("GitVcsDriver.getReviewDiffPreview.replaceRefs", cwd, [
              "for-each-ref",
              "--count=1",
              "--format=%(refname)",
              "refs/replace/",
            ]),
          ],
          { concurrency: 2 },
        ).pipe(Effect.orElseSucceed(() => [null, null] as const));
        if (replaceRefs === null || replaceRefs.stdout !== "") return null;
        if (result === null || result.stdoutTruncated) return null;
        // Git exits 1 when no key matches, even if tracing wrote to stderr.
        if (result.exitCode === 1 && result.stdout === "") {
          return {
            digest: "",
            externalCleanFilters: new Set<string>(),
            autoCrlf: false,
          };
        }
        if (result.exitCode !== 0) return null;
        const config = parseConversions(result.stdout);
        if (config === null) return null;
        const configDigest = yield* digest
          .digest(Digest.sha256, new TextEncoder().encode(result.stdout))
          .pipe(
            Effect.map(Hex.encode),
            Effect.orElseSucceed(() => null),
          );
        if (configDigest === null) return null;
        return {
          digest: configDigest,
          ...config,
        };
      }).pipe(
        Effect.tap((value) => Deferred.succeed(deferred, value)),
        Effect.ensuring(
          Effect.sync(() => {
            Deferred.doneUnsafe(deferred, Effect.succeed(null));
          }),
        ),
      );
    });
    // Batches a per-path Git lookup and caches each answer for this request, scoped by index file.
    // A path missing from the lookup's map, or a failed lookup, resolves to null (unknown).
    const makePathLookup = <A>(
      lookup: (
        repoPaths: ReadonlyArray<string>,
        env: NodeJS.ProcessEnv | undefined,
      ) => Effect.Effect<ReadonlyMap<string, A> | null>,
    ) => {
      const cache = new Map<string, Deferred.Deferred<A | null>>();
      const read = Effect.fnUntraced(function* (
        repoPaths: ReadonlyArray<string>,
        env?: NodeJS.ProcessEnv,
      ) {
        const cacheKeyFor = (repoPath: string) => `${env?.GIT_INDEX_FILE ?? ""}\0${repoPath}`;
        const missing: Array<readonly [string, Deferred.Deferred<A | null>]> = [];
        for (const repoPath of repoPaths) {
          const cacheKey = cacheKeyFor(repoPath);
          if (!cache.has(cacheKey)) {
            const deferred = Deferred.makeUnsafe<A | null>();
            cache.set(cacheKey, deferred);
            missing.push([repoPath, deferred]);
          }
        }
        if (missing.length > 0) {
          yield* lookup(
            missing.map(([repoPath]) => repoPath),
            env,
          ).pipe(
            Effect.tap((found) =>
              Effect.sync(() => {
                if (found === null) return;
                for (const [repoPath, deferred] of missing) {
                  Deferred.doneUnsafe(deferred, Effect.succeed(found.get(repoPath) ?? null));
                }
              }),
            ),
            Effect.ensuring(
              Effect.sync(() => {
                for (const [, deferred] of missing) {
                  Deferred.doneUnsafe(deferred, Effect.succeed(null));
                }
              }),
            ),
          );
        }
        const resolved = new Map<string, A | null>();
        yield* Effect.forEach(
          repoPaths,
          (repoPath) => {
            const deferred = cache.get(cacheKeyFor(repoPath));
            if (deferred === undefined) {
              resolved.set(repoPath, null);
              return Effect.void;
            }
            return Deferred.await(deferred).pipe(
              Effect.tap((value) => Effect.sync(() => resolved.set(repoPath, value))),
            );
          },
          { concurrency: "unbounded" },
        );
        return resolved;
      });
      return { read, clear: () => cache.clear() };
    };
    const pathAttributes = makePathLookup((repoPaths, env) =>
      executeGitWithStableDiagnostics(
        "GitVcsDriver.getReviewDiffPreview.attributes",
        cwd,
        ["check-attr", "--all", "-z", "--stdin"],
        {
          allowNonZeroExit: true,
          stdin: `${repoPaths.join("\0")}\0`,
          maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES,
          env,
        },
      ).pipe(
        Effect.map((result) =>
          result.exitCode !== 0 ||
          result.stdoutTruncated ||
          /(?:^|\n)warning: unable to access /i.test(result.stderr)
            ? null
            : parseCheckAttrOutput(result.stdout, repoPaths),
        ),
        Effect.orElseSucceed(() => null),
      ),
    );
    // Index entries (`mode oid stage` per stage, "" when absent) for hashed worktree files: Git's
    // automatic CRLF conversion keeps CRLF when the index entry already has it. With `eol`,
    // `lfIndex` says the path's only entry is a regular stage-0 blob with no CRLF.
    const readIndexEntries = (
      repoPaths: ReadonlyArray<string>,
      env: NodeJS.ProcessEnv | undefined,
      eol = false,
    ) => {
      // ls-files takes no pathspecs on stdin; stay well below Windows' command-line limit.
      const chunks: Array<Array<string>> = [];
      let chunkLength = 0;
      for (const repoPath of repoPaths) {
        const pathspec = `:(top,literal)${repoPath}`;
        const chunk = chunks.at(-1);
        if (chunk === undefined || chunkLength + pathspec.length > 8_000) {
          chunks.push([pathspec]);
          chunkLength = pathspec.length;
        } else {
          chunk.push(pathspec);
          chunkLength += pathspec.length + 1;
        }
      }
      return Effect.forEach(
        chunks,
        (chunk) =>
          executeGit(
            "GitVcsDriver.getReviewDiffPreview.indexEntries",
            cwd,
            ["ls-files", "--stage", ...(eol ? ["--eol"] : []), "-z", "--", ...chunk],
            {
              allowNonZeroExit: true,
              maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES,
              // `--eol` reads the index blob; a missing one must not fetch it, just fail the proof.
              env: eol ? { ...env, GIT_NO_LAZY_FETCH: "1" } : env,
            },
          ),
        { concurrency: 4 },
      ).pipe(
        Effect.map((results) => {
          const entries = new Map(
            repoPaths.map((repoPath) => [repoPath, { entry: "", lfIndex: false }]),
          );
          for (const result of results) {
            if (result.exitCode !== 0 || result.stdoutTruncated) return null;
            for (const record of result.stdout.split("\0")) {
              if (record === "") continue;
              const tab = record.indexOf("\t");
              const nameStart = eol ? record.indexOf("\t", tab + 1) + 1 : tab + 1;
              if (tab === -1 || nameStart === 0) return null;
              const filePath = record.slice(nameStart);
              const current = entries.get(filePath);
              // A literal pathspec also matches entries below a directory of that name.
              if (current === undefined) continue;
              const stage = record.slice(0, tab);
              entries.set(filePath, {
                entry: `${current.entry}${stage};`,
                lfIndex:
                  eol &&
                  current.entry === "" &&
                  /^100(?:644|755) [0-9a-f]+ 0$/.test(stage) &&
                  // Missing blobs can also report i/none. Accept only the known empty blob.
                  (record.startsWith("i/lf ", tab + 1) ||
                    stage.endsWith(" e69de29bb2d1d6434b8b29ae775ad8c2e48c5391 0")),
              });
            }
          }
          return entries;
        }),
        Effect.orElseSucceed(() => null),
      );
    };
    const indexEntries = makePathLookup(readIndexEntries);
    // Per-file helper covered by the enclosing GitVcsDriver.getReviewDiffPreview.fingerprints span.
    const readBoundedFile = Effect.fnUntraced(function* (
      fullPath: string,
      reservation: { remaining: number },
    ) {
      const releaseUnusedBudget = () => {
        if (reservation.remaining > 0) {
          unreservedHashBytes += reservation.remaining;
          reservation.remaining = 0;
        }
      };
      const reserveUnreserved = (requested: number): number => {
        const granted = Math.min(requested, unreservedHashBytes);
        unreservedHashBytes -= granted;
        reservation.remaining += granted;
        return granted;
      };
      const refundOwned = (bytes: number) => {
        const released = Math.min(bytes, reservation.remaining);
        if (released > 0) {
          reservation.remaining -= released;
          unreservedHashBytes += released;
        }
      };
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const file = yield* fileSystem.open(fullPath, { flag: "r" });
          const chunks: Array<Uint8Array> = [];
          let totalRead = 0;
          let reachedEof = false;

          while (reservation.remaining > 0) {
            const readSize = Math.min(
              reservation.remaining,
              REVIEW_FILE_FINGERPRINT_READ_CHUNK_BYTES,
            );
            const chunk = new Uint8Array(readSize);
            const bytesRead = yield* file.read(chunk);
            if (bytesRead === 0) {
              reachedEof = true;
              releaseUnusedBudget();
              break;
            }
            reservation.remaining -= bytesRead;
            chunks.push(bytesRead === readSize ? chunk : chunk.subarray(0, bytesRead));
            totalRead += bytesRead;
          }

          if (!reachedEof) {
            const probe = new Uint8Array(1);
            if (totalRead >= REVIEW_FILE_FINGERPRINT_MAX_BYTES) {
              const probeRead = yield* file.read(probe);
              if (probeRead > 0) {
                const charged = reserveUnreserved(probeRead);
                reservation.remaining -= Math.min(reservation.remaining, charged);
                return null;
              }
            } else {
              const probeReserved = reserveUnreserved(1);
              const probeRead = yield* file.read(probe);
              if (probeRead === 0) {
                refundOwned(probeReserved);
              } else {
                // Charge only what this probe reserved so overflow checks cannot steal from peers.
                reservation.remaining -= Math.min(reservation.remaining, probeRead);
                const grewWithinBudget = yield* growthSemaphore.withPermits(1)(
                  Effect.gen(function* () {
                    if (probeReserved < probeRead) {
                      const deficit = probeRead - probeReserved;
                      const deferredReserved = reserveUnreserved(deficit);
                      if (deferredReserved < deficit) {
                        refundOwned(deferredReserved);
                        return false;
                      }
                      reservation.remaining -= deferredReserved;
                    }
                    chunks.push(probe.subarray(0, probeRead));
                    totalRead += probeRead;

                    let growthEof = false;
                    while (totalRead < REVIEW_FILE_FINGERPRINT_MAX_BYTES) {
                      const readSize = reserveUnreserved(
                        Math.min(
                          REVIEW_FILE_FINGERPRINT_MAX_BYTES - totalRead,
                          REVIEW_FILE_FINGERPRINT_READ_CHUNK_BYTES,
                        ),
                      );
                      if (readSize === 0) break;
                      const chunk = new Uint8Array(readSize);
                      const bytesRead = yield* file.read(chunk);
                      reservation.remaining -= bytesRead;
                      refundOwned(readSize - bytesRead);
                      if (bytesRead === 0) {
                        growthEof = true;
                        break;
                      }
                      chunks.push(bytesRead === readSize ? chunk : chunk.subarray(0, bytesRead));
                      totalRead += bytesRead;
                    }
                    if (growthEof) return true;
                    const overflowReserved = reserveUnreserved(1);
                    const overflowProbe = new Uint8Array(1);
                    const extra = yield* file.read(overflowProbe);
                    if (extra > 0) {
                      reservation.remaining -= Math.min(reservation.remaining, extra);
                      return false;
                    }
                    refundOwned(overflowReserved);
                    return true;
                  }),
                );
                if (!grewWithinBudget) return null;
              }
            }
          }

          if (totalRead === 0) return new Uint8Array(0);
          const [onlyChunk] = chunks;
          if (chunks.length === 1 && onlyChunk !== undefined) return onlyChunk;
          const combined = new Uint8Array(totalRead);
          let offset = 0;
          for (const chunk of chunks) {
            combined.set(chunk, offset);
            offset += chunk.byteLength;
          }
          return combined;
        }),
      ).pipe(Effect.ensuring(Effect.sync(releaseUnusedBudget)));
    });
    const attachFileFingerprints = Effect.fn("GitVcsDriver.getReviewDiffPreview.fingerprints")(
      function* (
        parsed: ParsedReviewNumstat,
        options: {
          readonly comparesWorktree: boolean;
          readonly probeEol?: boolean;
          readonly env?: NodeJS.ProcessEnv | undefined;
        },
      ) {
        // File reads attach the same fingerprint so clients can match a patch to its preview.
        if (!input.includeFileFingerprints) return parsed.files;
        const withFingerprint = (
          file: ReviewDiffFileStat,
          fingerprint: string,
          newContent: FingerprintedContent["newContent"],
        ): ReviewDiffFileStat => {
          const next = { ...file, fingerprint };
          const meta = parsed.rawByPath.get(file.path);
          if (input.file !== undefined && meta !== undefined) {
            fingerprintedContent.set(next, {
              meta,
              binary: parsed.binaryPaths.has(file.path),
              newContent,
            });
          }
          return next;
        };
        const inspected = yield* Effect.forEach(
          parsed.files,
          (file) =>
            Effect.gen(function* () {
              const meta = parsed.rawByPath.get(file.path);
              if (meta === undefined) return { _tag: "done" as const, file };
              const oldTag = `${meta.oldMode}:${meta.newMode}:${meta.oldOid.slice(0, 16)}`;
              // Worktree gitlinks can report a non-zero submodule commit OID even while dirty, so
              // omit their fingerprint and let clients re-read them on every refresh.
              if (
                meta.newMode === "160000" &&
                (options.comparesWorktree || ZERO_GIT_OID_PATTERN.test(meta.newOid))
              ) {
                return { _tag: "done" as const, file };
              }
              const fullPath = resolveRepoFilePath(file.path);
              if (fullPath === null) return { _tag: "done" as const, file };
              const previousFullPath =
                file.previousPath === null ? null : resolveRepoFilePath(file.previousPath);
              if (file.previousPath !== null && previousFullPath === null) {
                return { _tag: "done" as const, file };
              }
              // Rename detection hashes an added worktree file only when the diff also deletes a
              // file, so its OID depends on the rest of the diff; hash the worktree file instead.
              const hashesWorktree =
                ZERO_GIT_OID_PATTERN.test(meta.newOid) ||
                (options.comparesWorktree && meta.status === "A");
              if (meta.newMode === "000000" || !hashesWorktree) {
                return {
                  _tag: "resolved" as const,
                  file,
                  oldTag,
                  contentTag: meta.newOid.slice(0, 16),
                  newContent: meta.newOid,
                  status: meta.status,
                };
              }
              if (meta.newMode === "120000") {
                let link = symlinkTargetHashCache.get(fullPath);
                if (link === undefined) {
                  const deferred = Deferred.makeUnsafe<HashedContent | null>();
                  symlinkTargetHashCache.set(fullPath, deferred);
                  link = deferred;
                  yield* fileSystem.readLink(fullPath).pipe(
                    Effect.flatMap((target) => {
                      const bytes = new TextEncoder().encode(target);
                      return digest.digest(Digest.sha256, bytes).pipe(
                        Effect.map((digestBytes) => ({
                          hash: Hex.encode(digestBytes).slice(0, 16),
                          bytes,
                        })),
                      );
                    }),
                    Effect.orElseSucceed(() => null),
                    Effect.tap((hashed) => Deferred.succeed(deferred, hashed)),
                    Effect.ensuring(Deferred.succeed(deferred, null)),
                  );
                }
                const target = yield* Deferred.await(link);
                return target === null
                  ? { _tag: "done" as const, file }
                  : {
                      _tag: "resolved" as const,
                      file,
                      oldTag,
                      contentTag: `link-${target.hash}`,
                      newContent: { bytes: target.bytes, path: null, lfIndex: false },
                      status: meta.status,
                    };
              }
              const cached = workingTreeHashCache.get(fullPath);
              if (cached !== undefined) {
                return {
                  _tag: "cached" as const,
                  file,
                  oldTag,
                  status: meta.status,
                  fullPath,
                  deferred: cached,
                };
              }
              const info = yield* fileSystem.stat(fullPath).pipe(Effect.orElseSucceed(() => null));
              if (info === null) return { _tag: "done" as const, file };
              return {
                _tag: "stat" as const,
                file,
                oldTag,
                status: meta.status,
                fullPath,
                info,
              };
            }),
          { concurrency: 16 },
        );
        // Include effective Git attributes (worktree/index .gitattributes, info/attributes,
        // global/system attributes) and conversion/diff config (core.*, diff.*, filter.*) so
        // attribute or filter changes invalidate cached patches across all comparison sources.
        const uniqueAttrPaths = new Set<string>();
        const worktreePaths = new Set<string>();
        for (const entry of inspected) {
          if (entry._tag === "done") continue;
          uniqueAttrPaths.add(entry.file.path);
          if (entry.file.previousPath !== null) uniqueAttrPaths.add(entry.file.previousPath);
          if (entry._tag !== "resolved") worktreePaths.add(entry.file.path);
        }
        const conversionHashByFile = new Map<ReviewDiffFileStat, string | null>();
        const conversionMetaByFile = new Map<
          ReviewDiffFileStat,
          { encoded: boolean; autoEol: boolean }
        >();
        if (uniqueAttrPaths.size > 0) {
          const [conversionConfig, pathAttrs, indexByPath] = yield* Effect.all(
            [
              readConversionConfig(),
              pathAttributes.read([...uniqueAttrPaths].toSorted(), options.env),
              indexEntries.read([...worktreePaths].toSorted(), options.env),
            ],
            { concurrency: 3 },
          );
          for (const entry of inspected) {
            if (entry._tag === "done") continue;
            if (conversionConfig === null) {
              conversionHashByFile.set(entry.file, null);
              continue;
            }
            const fileAttrs = pathAttrs.get(entry.file.path) ?? null;
            const previousAttrs =
              entry.file.previousPath === null
                ? null
                : (pathAttrs.get(entry.file.previousPath) ?? null);
            if (
              fileAttrs === null ||
              (entry.file.previousPath !== null && previousAttrs === null)
            ) {
              conversionHashByFile.set(entry.file, null);
              continue;
            }
            // External clean filters transform worktree bytes via scripts whose edits do not
            // change raw file bytes, attributes, or config; omit fingerprints so clients refetch.
            if (
              entry._tag !== "resolved" &&
              fileAttrs.filter !== null &&
              conversionConfig.externalCleanFilters.has(fileAttrs.filter)
            ) {
              conversionHashByFile.set(entry.file, null);
              continue;
            }
            const indexEntry =
              entry._tag === "resolved" ? null : (indexByPath.get(entry.file.path)?.entry ?? null);
            if (entry._tag !== "resolved" && indexEntry === null) {
              conversionHashByFile.set(entry.file, null);
              continue;
            }
            const payload = [
              `cfg:${conversionConfig.digest}`,
              `p:${fileAttrs.encoded}`,
              ...(previousAttrs === null ? [] : [`prev:${previousAttrs.encoded}`]),
              ...(indexEntry === null ? [] : [`idx:${indexEntry}`]),
            ].join("\0");
            let hash = combinedConversionHashCache.get(payload);
            if (hash === undefined) {
              const digested = yield* digest
                .digest(Digest.sha256, new TextEncoder().encode(payload))
                .pipe(
                  Effect.map((bytes) => Hex.encode(bytes).slice(0, 16)),
                  Effect.orElseSucceed(() => null),
                );
              if (digested === null) {
                conversionHashByFile.set(entry.file, null);
                continue;
              }
              hash = digested;
              combinedConversionHashCache.set(payload, hash);
            }
            conversionHashByFile.set(entry.file, hash);
            conversionMetaByFile.set(entry.file, {
              encoded: fileAttrs.encoded.includes(":working-tree-encoding="),
              autoEol: fileAttrs.autoEol ?? conversionConfig.autoCrlf,
            });
          }
        }
        // Allocate the shared content-hash byte budget in deterministic file order; files above
        // the budget omit a fingerprint rather than falling back to lossy size+mtime metadata.
        const planned = inspected.map((entry) => {
          if (entry._tag === "done") return entry;
          const conversionHash = conversionHashByFile.get(entry.file) ?? null;
          if (conversionHash === null) {
            return { _tag: "done" as const, file: entry.file };
          }
          if (entry._tag === "resolved") {
            return {
              _tag: "done" as const,
              file: withFingerprint(
                entry.file,
                formatFingerprint(entry.oldTag, entry.contentTag, conversionHash, entry.status),
                entry.newContent,
              ),
            };
          }
          if (entry._tag === "cached") {
            return { ...entry, conversionHash };
          }
          const cached = workingTreeHashCache.get(entry.fullPath);
          if (cached !== undefined) {
            return {
              _tag: "cached" as const,
              file: entry.file,
              oldTag: entry.oldTag,
              status: entry.status,
              fullPath: entry.fullPath,
              conversionHash,
              deferred: cached,
            };
          }
          const size = Number(entry.info.size);
          const shouldHash =
            entry.info.type === "File" &&
            size >= 0 &&
            size <= REVIEW_FILE_FINGERPRINT_MAX_BYTES &&
            unreservedHashBytes >= size;
          if (!shouldHash) {
            return { _tag: "done" as const, file: entry.file };
          }
          unreservedHashBytes -= size;
          const deferred = Deferred.makeUnsafe<HashedContent | null>();
          workingTreeHashCache.set(entry.fullPath, deferred);
          return {
            _tag: "hash" as const,
            file: entry.file,
            oldTag: entry.oldTag,
            status: entry.status,
            fullPath: entry.fullPath,
            conversionHash,
            reservation: { remaining: size },
            deferred,
          };
        });
        return yield* Effect.forEach(
          planned,
          (entry) => {
            if (entry._tag === "done") return Effect.succeed(entry.file);
            const hashed =
              entry._tag === "cached"
                ? Deferred.await(entry.deferred)
                : readBoundedFile(entry.fullPath, entry.reservation).pipe(
                    Effect.flatMap((bytes) =>
                      bytes === null
                        ? Effect.succeed(null)
                        : digest.digest(Digest.sha256, bytes).pipe(
                            Effect.map((digestBytes) => ({
                              hash: Hex.encode(digestBytes).slice(0, 16),
                              bytes,
                            })),
                          ),
                    ),
                    Effect.orElseSucceed(() => null),
                    Effect.tap((content) => Deferred.succeed(entry.deferred, content)),
                    Effect.ensuring(Deferred.succeed(entry.deferred, null)),
                  );
            return hashed.pipe(
              Effect.flatMap((content) =>
                Effect.gen(function* () {
                  if (content === null) return entry.file;
                  const conversion = conversionMetaByFile.get(entry.file);
                  const probeEol =
                    input.file !== undefined &&
                    options.probeEol === true &&
                    (group.length > 1 || planned.length === 1) &&
                    !parsed.binaryPaths.has(entry.file.path) &&
                    conversion?.autoEol === true &&
                    Buffer.from(
                      content.bytes.buffer,
                      content.bytes.byteOffset,
                      content.bytes.byteLength,
                    ).includes("\r\n");
                  const indexByPath = probeEol
                    ? yield* readIndexEntries([entry.file.path], options.env, true)
                    : undefined;
                  const lfIndex = probeEol
                    ? (indexByPath?.get(entry.file.path)?.lfIndex ?? false)
                    : false;
                  return withFingerprint(
                    entry.file,
                    formatFingerprint(
                      entry.oldTag,
                      `wt-${content.hash}`,
                      entry.conversionHash,
                      entry.status,
                    ),
                    { bytes: content.bytes, path: entry.file.path, lfIndex },
                  );
                }),
              ),
            );
          },
          { concurrency: 16 },
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              for (const entry of planned) {
                if (entry._tag === "hash") {
                  if (entry.reservation.remaining > 0) {
                    unreservedHashBytes += entry.reservation.remaining;
                    entry.reservation.remaining = 0;
                  }
                  Deferred.doneUnsafe(entry.deferred, Effect.succeed(null));
                }
              }
            }),
          ),
        );
      },
    );
    // Stats print full OIDs (`--no-abbrev`) and so do fingerprinted file-read patches, so the
    // confirmation below compares whole OIDs, never prefixes.
    const patchArgs =
      input.file !== undefined && input.includeFileFingerprints
        ? ["--patch", "--full-index"]
        : ["--patch"];
    // Whether a patch section diffed exactly the blobs and modes a fingerprint hashed. Git prints
    // them in the section header, which a pure rename without a mode change omits.
    const patchShowsContent = Effect.fnUntraced(function* (
      content: FingerprintedContent | undefined,
      section: string | undefined,
      env: NodeJS.ProcessEnv | undefined,
    ) {
      if (content === undefined || section === undefined) return false;
      const { meta } = content;
      let oids: readonly [string, string] | null = null;
      let modes: [string | null, string | null] = [null, null];
      let binary = false;
      let hunks = false;
      for (const line of section.split("\n")) {
        if (line.startsWith("@@")) {
          hunks = true;
          break;
        }
        const index = /^index ([0-9a-f]+)\.\.([0-9a-f]+)(?: ([0-7]+))?$/.exec(line);
        const mode = /^(old|new|new file|deleted file) mode ([0-7]+)$/.exec(line);
        if (index !== null) {
          oids = [index[1]!, index[2]!];
          if (index[3] !== undefined) modes = [index[3], index[3]];
        } else if (mode !== null) {
          if (mode[1] === "old") modes[0] = mode[2]!;
          else if (mode[1] === "new") modes[1] = mode[2]!;
          else modes = mode[1] === "new file" ? ["000000", mode[2]!] : [mode[2]!, "000000"];
        } else if (/^Binary files .* differ$/.test(line)) binary = true;
      }
      if (binary !== content.binary || (oids === null && hunks)) return false;
      // No mode in the header: Git saw the same mode on both sides.
      const [oldMode, newMode] =
        modes[0] === null && modes[1] === null ? [meta.oldMode, meta.oldMode] : modes;
      if (oldMode !== meta.oldMode || newMode !== meta.newMode) return false;
      const [oldOid, newOid] = oids ?? [meta.oldOid, meta.oldOid];
      if (oldOid !== meta.oldOid) return false;
      if (typeof content.newContent === "string") return newOid === content.newContent;
      const { bytes, path: filterPath, lfIndex } = content.newContent;
      // Git's CRLF handling also reads the index entry, which `hash-object` never does. Bytes that
      // hash the same with and without the path's filters leave no conversion to guess.
      const hashes = yield* Effect.forEach(
        filterPath === null ? [[]] : [[`--path=${filterPath}`], []],
        (flags) =>
          executeGit(
            "GitVcsDriver.getReviewDiffPreview.hashObject",
            cwd,
            ["hash-object", ...flags, "--stdin"],
            { stdin: bytes, env, allowNonZeroExit: true, maxOutputBytes: 1024 },
          ).pipe(
            Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() : "")),
            Effect.orElseSucceed(() => ""),
          ),
        { concurrency: "unbounded" },
      );
      if (hashes.every((hash) => hash === newOid)) return true;
      // Automatic conversion preserves CRLF when the index already contains it. Require a
      // matching stage-0 entry and prove the only transformation was newline normalization.
      if (!lfIndex || content.binary || hashes[0] !== newOid) return false;
      const converted = yield* digest
        .digest(newOid.length === 64 ? Digest.sha256 : Digest.sha1, crlfToLfBlobObject(bytes))
        .pipe(Effect.orElseSucceed(() => null));
      return converted !== null && Hex.encode(converted) === newOid;
    });
    // The output limit can cut the last file. A group leaves that file out, unless it is the first
    // one, which a read of it alone cuts at the same place.
    const finishPatch = (result: GitVcsDriver.ExecuteGitResult) => {
      const stdout = collapseBinaryFormatPatches(result.stdout);
      if (!result.stdoutTruncated || group.length < 2) return { ...result, stdout };
      const sections = splitReviewPatch(stdout);
      const cutLine = result.stdout.slice(result.stdout.lastIndexOf("\n") + 1);
      if (sections.length < 2 && !"diff --git ".startsWith(cutLine)) return { ...result, stdout };
      // A cut header line can be the second one of the file above, as in a type change.
      const whole = sections.slice(0, cutLine.startsWith("diff --git ") ? -2 : -1);
      return { ...result, stdout: whole.join(""), stdoutTruncated: false };
    };
    // A file read's patch reads the repo again after its stat. Keep a fingerprint only when the
    // patch's header shows Git diffed the hashed content and a stat after the patch, with nothing
    // cached, still agrees, so clients re-read the rest.
    const confirmFingerprints = Effect.fnUntraced(function* <E, R>(
      files: ReadonlyArray<ReviewDiffFileStat>,
      patch: string,
      restat: Effect.Effect<ReadonlyArray<ReviewDiffFileStat>, E, R>,
      env?: NodeJS.ProcessEnv,
    ) {
      const sections = splitReviewPatch(patch);
      const shown = files.map((file) =>
        file.fingerprint === undefined
          ? undefined
          : sections.find((section) => reviewSectionNamesFile(section, file)),
      );
      const unconfirmed = ({ fingerprint: _stale, ...file }: ReviewDiffFileStat) => file;
      if (shown.every((section) => section === undefined)) return files.map(unconfirmed);
      workingTreeHashCache.clear();
      symlinkTargetHashCache.clear();
      pathAttributes.clear();
      indexEntries.clear();
      conversionConfigDeferred = undefined;
      const [after, shownByPatch] = yield* Effect.all(
        [
          restat,
          Effect.forEach(
            files,
            (file, index) => patchShowsContent(fingerprintedContent.get(file), shown[index], env),
            { concurrency: "unbounded" },
          ),
        ],
        { concurrency: 2 },
      );
      return files.map((file, index) => {
        const confirmed =
          shownByPatch[index] === true &&
          after.some(
            (next) =>
              next.path === file.path &&
              next.previousPath === file.previousPath &&
              next.fingerprint === file.fingerprint,
          );
        return confirmed ? file : unconfirmed(file);
      });
    });
    if (input.commitSha !== undefined || input.file?.sourceKind === "commit") {
      if (!input.commitSha || (input.file && input.file.sourceKind !== "commit")) {
        return yield* reviewCommitError(cwd, "Selected commit request is invalid.");
      }
      const commit = yield* resolveReviewCommit(cwd, input.commitSha);
      const message = yield* Effect.forkChild(readReviewCommitMessage(cwd, commit.sha));
      const diffArgs = [
        ...REVIEW_DIFF_ARGS,
        ...(input.ignoreWhitespace ? ["--ignore-all-space"] : []),
      ];
      const readCommitStats = executeGit(
        "GitVcsDriver.getReviewDiffPreview.commitStat",
        cwd,
        [
          ...diffArgs,
          "--raw",
          "--no-abbrev",
          "--numstat",
          "-z",
          commit.parent,
          commit.sha,
          "--",
          ...pathArgs,
        ],
        { maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES },
      ).pipe(
        Effect.flatMap((stat) =>
          attachFileFingerprints(parseReviewNumstatWithMeta(stat.stdout), {
            comparesWorktree: false,
          }),
        ),
      );
      const stats = yield* readCommitStats;
      const patch =
        input.metadataOnly && !input.file
          ? { stdout: "", stdoutTruncated: false }
          : yield* executeGit(
              "GitVcsDriver.getReviewDiffPreview.commitPatch",
              cwd,
              [...diffArgs, ...patchArgs, commit.parent, commit.sha, "--", ...pathArgs],
              { maxOutputBytes: patchLimit, appendTruncationMarker: true },
            ).pipe(Effect.map(finishPatch));
      // Attributes and config can still change what Git diffs between two fixed commits.
      const files =
        input.file === undefined
          ? stats
          : yield* confirmFingerprints(stats, patch.stdout, readCommitStats);
      const { subject } = yield* Fiber.join(message);
      const diffHash = yield* hashReviewDiff(cwd, patch.stdout, files);
      return {
        cwd: input.cwd,
        generatedAt: yield* DateTime.now,
        sources: [
          {
            id: commit.sha,
            kind: "commit" as const,
            title: `Commit ${commit.sha.slice(0, 7)}`,
            ...(subject.trim() ? { commitSubject: subject.trim() } : {}),
            baseRef: commit.parent,
            headRef: commit.sha,
            diff: patch.stdout,
            files,
            diffHash,
            truncated: patch.stdoutTruncated,
            ...(input.metadataOnly && !input.file ? { patchesDeferred: true } : {}),
          },
        ],
      };
    }

    const dirtyRef = sourceKind === "branch-range" ? null : "HEAD";
    const review =
      tracked?.review ??
      (sourceKind === "working-tree"
        ? { baseRef: input.baseRef ?? null, mergeBase: null }
        : previewMergeBase !== undefined
          ? { baseRef: input.baseRef ?? null, mergeBase: previewMergeBase }
          : yield* resolveReviewMergeBase(cwd, repository.currentBranch, input.baseRef));

    const diffArgs = [
      ...REVIEW_DIFF_ARGS,
      ...(input.ignoreWhitespace ? ["--ignore-all-space"] : []),
    ];
    const readStats = Effect.fn("GitVcsDriver.getReviewDiffPreview.stat")(function* (
      ref: string,
      env?: NodeJS.ProcessEnv,
      probeEol = true,
    ) {
      const args = [...diffArgs, "--raw", "--no-abbrev", "--numstat", "-z"];
      const statCommandError = (failed: GitVcsDriver.ExecuteGitResult) => {
        const reason = classifyGitFailure(failed.stderr);
        return new GitCommandError({
          operation: "GitVcsDriver.getReviewDiffPreview.stat",
          cwd,
          command: "git diff --numstat",
          ...(reason === null ? {} : { reason }),
          detail: reviewDiffStatErrorDetail(failed),
          ...(failed.exitCode === null ? {} : { exitCode: failed.exitCode }),
          stdoutLength: failed.stdout.length,
          stderrLength: failed.stderr.length,
        });
      };
      // A truncated stat already lost records; plain numstat is small enough to still name the files.
      const readFallback = (fallbackRef: string) =>
        executeGit(
          "GitVcsDriver.getReviewDiffPreview.statFallback",
          cwd,
          [...diffArgs, "--numstat", "-z", fallbackRef, "--", ...pathArgs],
          {
            allowNonZeroExit: true,
            maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES,
            appendTruncationMarker: true,
            env,
          },
        );
      type DegradedStat = {
        readonly ref: string;
        readonly files: ReviewDiffFileStat[] | undefined;
        readonly truncated: boolean;
      };
      const degraded = (
        degradedRef: string,
        originalResult: GitVcsDriver.ExecuteGitResult,
      ): Effect.Effect<DegradedStat, GitCommandError> =>
        readFallback(degradedRef).pipe(
          Effect.flatMap((fallback): Effect.Effect<DegradedStat, GitCommandError> => {
            if (fallback.exitCode === 0 && !fallback.stdoutTruncated) {
              return Effect.succeed({
                ref: degradedRef,
                files: parseReviewNumstatWithMeta(fallback.stdout).files,
                truncated: false,
              });
            }
            // The fallback overflowed too, or only the original output size was the problem.
            if (fallback.stdoutTruncated || originalResult.exitCode === 0) {
              return Effect.succeed({ ref: degradedRef, files: undefined, truncated: true });
            }
            // Both commands failed without truncation: surface Git's real diagnosis instead.
            return Effect.fail(statCommandError(originalResult));
          }),
        );
      const result = yield* executeGit(
        "GitVcsDriver.getReviewDiffPreview.stat",
        cwd,
        [...args, ref, "--", ...pathArgs],
        {
          allowNonZeroExit: true,
          maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES,
          appendTruncationMarker: true,
          env,
        },
      );
      if (result.stdoutTruncated) return yield* degraded(ref, result);
      if (result.exitCode === 0) {
        return {
          ref,
          files: yield* attachFileFingerprints(parseReviewNumstatWithMeta(result.stdout), {
            comparesWorktree: true,
            probeEol,
            env,
          }),
          truncated: false,
        };
      }
      if (ref === "HEAD" && isUnbornHeadStderr(result.stderr)) {
        const emptyTree = yield* readEmptyTreeHash(cwd);
        const unborn = yield* executeGit(
          "GitVcsDriver.getReviewDiffPreview.unbornStat",
          cwd,
          [...args, emptyTree, "--", ...pathArgs],
          {
            allowNonZeroExit: true,
            maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES,
            appendTruncationMarker: true,
            env,
          },
        );
        if (unborn.stdoutTruncated) return yield* degraded(emptyTree, unborn);
        if (unborn.exitCode === 0) {
          return {
            ref: emptyTree,
            files: yield* attachFileFingerprints(parseReviewNumstatWithMeta(unborn.stdout), {
              comparesWorktree: true,
              probeEol,
              env,
            }),
            truncated: false,
          };
        }
        return yield* statCommandError(unborn);
      }
      return yield* statCommandError(result);
    });
    // A file the preview did not list as new is stat-ed against the real index first. `git diff`
    // lists an indexed path as anything but deleted, and `ls-files --others` never lists one.
    const indexedRef =
      input.file &&
      !input.trackedOnly &&
      untracked === undefined &&
      group.every((file) => file.changeType && file.changeType !== "new")
        ? (dirtyRef ?? review.mergeBase)
        : null;
    const indexedStat = indexedRef === null ? undefined : yield* readStats(indexedRef);
    const indexed =
      indexedStat !== undefined &&
      group.every(({ path }) =>
        indexedStat.files?.some(
          (file) =>
            file.path === path && file.changeType !== undefined && file.changeType !== "deleted",
        ),
      );
    const readPatch = (ref: string, env: NodeJS.ProcessEnv | undefined, allowNonZeroExit = false) =>
      executeGit(
        "GitVcsDriver.getReviewDiffPreview.patch",
        cwd,
        [...diffArgs, ...patchArgs, ref, "--", ...pathArgs],
        {
          allowNonZeroExit,
          maxOutputBytes: patchLimit,
          appendTruncationMarker: true,
          stopAtOutputLimit: true,
          env,
        },
      ).pipe(Effect.map(finishPatch));
    const readTrackedDiff = Effect.fn("GitVcsDriver.getReviewDiffPreview.tracked")(function* (
      ref: string | null,
      env?: NodeJS.ProcessEnv,
      mode: "patch" | "metadata" | "partial" = "patch",
    ) {
      if (ref === null) return { stdout: "", stdoutTruncated: false, files: [] };
      // A partial preview sends the bounded patch without file statistics, so it reads no
      // numstat: in a large working tree that read costs seconds on every refresh.
      if (mode === "partial") {
        let patch = yield* readPatch(ref, env, true);
        if (patch.exitCode !== 0 && ref === "HEAD" && isUnbornHeadStderr(patch.stderr)) {
          patch = yield* readPatch(yield* readEmptyTreeHash(cwd), env, true);
        }
        if (patch.exitCode !== 0) {
          return yield* new GitCommandError({
            operation: "GitVcsDriver.getReviewDiffPreview.patch",
            cwd,
            command: "git diff --patch",
            detail: "Could not read the diff.",
            exitCode: patch.exitCode,
          });
        }
        return { ...patch, files: [] };
      }
      const stat =
        env === undefined && ref === indexedRef && indexedStat !== undefined
          ? indexedStat
          : yield* readStats(ref, env);
      if (
        !stat.truncated &&
        stat.files !== undefined &&
        (mode === "metadata" || stat.files.length === 0)
      ) {
        return { stdout: "", stdoutTruncated: false, files: stat.files };
      }
      const patch = yield* readPatch(stat.ref, env);
      if (stat.files === undefined) {
        return { ...patch, stdoutTruncated: true, files: undefined };
      }
      const stdoutTruncated = patch.stdoutTruncated || stat.truncated;
      if (input.file === undefined) return { ...patch, stdoutTruncated, files: stat.files };
      const files = yield* confirmFingerprints(
        stat.files,
        patch.stdout,
        readStats(stat.ref, env, false).pipe(Effect.map((next) => next.files ?? [])),
        env,
      );
      return { ...patch, stdoutTruncated, files };
    });
    const [dirtyTrackedResult, baseResult, completionUnchanged] = yield* Effect.gen(function* () {
      const index =
        input.trackedOnly || indexed
          ? { env: undefined, omitted: false }
          : yield* prepareUntrackedReviewIndex(
              cwd,
              pathArgs,
              group.length === 1 ? group[0]?.path : undefined,
              untracked,
            );
      // Untracked files left out make the file list partial, so the bounded patch is sent instead.
      const complete = index !== null && !index.omitted;
      // With no untracked files to add, the tracked read already is the complete diff.
      if (tracked !== undefined && complete && index.env === undefined) {
        return [tracked.dirty, tracked.base, true] as const;
      }
      const mode = !complete
        ? "partial"
        : input.metadataOnly === true && !input.file
          ? "metadata"
          : "patch";
      const [dirty, base] =
        review.mergeBase === dirtyRef
          ? yield* readTrackedDiff(dirtyRef, index?.env, mode).pipe(
              Effect.map((result) => [result, result] as const),
            )
          : yield* Effect.all(
              [
                readTrackedDiff(dirtyRef, index?.env, mode),
                readTrackedDiff(review.mergeBase, index?.env, mode),
              ],
              { concurrency: 2 },
            );
      if (complete) return [dirty, base, false] as const;
      const incomplete = (ref: string | null, result: typeof dirty) =>
        ref === null ? result : { ...result, files: undefined, stdoutTruncated: true };
      return [incomplete(dirtyRef, dirty), incomplete(review.mergeBase, base), false] as const;
    }).pipe(Effect.scoped);
    if (completionUnchanged && input.completionDelta === true) {
      return {
        cwd: input.cwd,
        generatedAt: yield* DateTime.now,
        sources: [],
        completionMode: "unchanged" as const,
      };
    }
    let completionToken: string | undefined;
    if (input.trackedOnly && reusesTracked && dirtyTrackedResult.files && baseResult.files) {
      completionToken = yield* random.uuidV4();
      trackedReviewPreviews.set(completionToken, {
        key: trackedReviewPreviewKey(input),
        expiresAt: (yield* Clock.currentTimeMillis) + REVIEW_TRACKED_PREVIEW_TTL_MS,
        repository,
        review,
        dirty: { ...dirtyTrackedResult, files: dirtyTrackedResult.files },
        base: { ...baseResult, files: baseResult.files },
      });
      if (trackedReviewPreviews.size > REVIEW_TRACKED_PREVIEW_CAPACITY) {
        const oldestKey = trackedReviewPreviews.keys().next().value;
        if (oldestKey !== undefined) trackedReviewPreviews.delete(oldestKey);
      }
    }
    const dirtyFiles = dirtyTrackedResult.files;
    const baseFiles = baseResult.files;
    const dirtyDiff = dirtyTrackedResult.stdout;
    const baseDiff = baseResult.stdout;
    const [dirtyDiffHash, baseDiffHash] = yield* Effect.all([
      hashReviewDiff(cwd, dirtyDiff, dirtyFiles ?? []),
      hashReviewDiff(cwd, baseDiff, baseFiles ?? []),
    ]);

    const sources: ReviewDiffPreviewSource[] = [
      {
        id: "working-tree",
        kind: "working-tree",
        title: "Uncommitted",
        baseRef: "HEAD",
        headRef: null,
        diff: dirtyDiff,
        ...(dirtyFiles === undefined ? {} : { files: dirtyFiles }),
        diffHash: dirtyDiffHash,
        truncated: dirtyTrackedResult.stdoutTruncated,
        ...(input.metadataOnly && !input.file && dirtyFiles !== undefined
          ? { patchesDeferred: true }
          : {}),
      },
      {
        id: "branch-range",
        kind: "branch-range",
        title: review.baseRef ? `Changes vs ${review.baseRef}` : "Changes",
        baseRef: review.baseRef,
        headRef: repository.currentBranch ?? "HEAD",
        ...(review.mergeBase === null ? {} : { mergeBase: review.mergeBase }),
        diff: baseDiff,
        ...(baseFiles === undefined ? {} : { files: baseFiles }),
        diffHash: baseDiffHash,
        truncated: baseResult.stdoutTruncated,
        ...(input.metadataOnly && !input.file && baseFiles !== undefined
          ? { patchesDeferred: true }
          : {}),
      },
    ];
    const filteredSources = input.sourceKind
      ? sources.filter((source) => source.kind === input.sourceKind)
      : sources;

    if (
      tracked !== undefined &&
      input.completionDelta === true &&
      input.metadataOnly === true &&
      !input.file &&
      dirtyFiles !== undefined &&
      baseFiles !== undefined
    ) {
      const deltaSources: ReviewDiffPreviewSource[] = [];
      let canAppend = true;
      let hasAdditions = false;
      for (const source of filteredSources) {
        const previousFiles =
          source.kind === "working-tree" ? tracked.dirty.files : tracked.base.files;
        const addedFiles =
          source.files === undefined ? null : diffAppendedReviewFiles(previousFiles, source.files);
        if (addedFiles === null) {
          canAppend = false;
          break;
        }
        if (addedFiles.length > 0) hasAdditions = true;
        deltaSources.push({ ...source, files: addedFiles });
      }
      if (canAppend) {
        if (!hasAdditions) {
          return {
            cwd: input.cwd,
            generatedAt: yield* DateTime.now,
            sources: [],
            completionMode: "unchanged" as const,
          };
        }
        return {
          cwd: input.cwd,
          generatedAt: yield* DateTime.now,
          sources: deltaSources,
          completionMode: "append-files" as const,
        };
      }
    }

    return {
      cwd: input.cwd,
      generatedAt: yield* DateTime.now,
      sources: filteredSources,
      ...(input.trackedOnly ? { incomplete: true } : {}),
      ...(completionToken === undefined ? {} : { completionToken }),
    };
  });

  // Answers each file of a group as a read of that file alone would. A file it leaves out, such as
  // one past the output limit, needs a read of its own. Tracked files, untracked files and renames
  // are read apart: an index that holds an untracked file beside others is a copy of the whole one.
  // Apart, each kind takes the Git processes of one file.
  const readReviewFileGroup = Effect.fn("readReviewFileGroup")(function* (
    input: ReviewDiffPreviewInput,
    files: ReadonlyArray<ReviewDiffFileInput>,
  ) {
    const { sourceKind } = files[0]!;
    if (files.some((file) => file.sourceKind !== sourceKind)) {
      return yield* new GitCommandError({
        operation: "GitVcsDriver.getReviewDiffPreview",
        command: "git diff",
        cwd: input.cwd,
        detail: "Review source selectors must agree.",
      });
    }
    const readPart = Effect.fnUntraced(function* (part: {
      readonly files: ReadonlyArray<ReviewDiffFileInput>;
      readonly trackedOnly?: boolean;
      readonly untracked?: ReadonlyArray<string>;
    }) {
      const preview = yield* readReviewDiffPreview(
        { ...input, file: part.files[0]!, trackedOnly: part.trackedOnly === true },
        part.files,
        part.untracked,
      );
      const shared: ReviewDiffPreviewSource | undefined = preview.sources.find(
        (source) => source.kind === sourceKind,
      );
      const sections = splitReviewPatch(shared?.diff ?? "");
      return yield* Effect.forEach(
        part.files,
        Effect.fnUntraced(function* ({ path, previousPath, changeType }) {
          const stat = shared?.files?.find(
            (file) => file.path === path && file.previousPath === previousPath,
          );
          // Without its index entry a changed file looks deleted here, and is untracked.
          if (!stat || (changeType === "change" && stat.changeType === "deleted")) return [];
          const diff = sections.find((section) => reviewSectionNamesFile(section, stat));
          if (!shared || diff === undefined) return [];
          const diffHash = yield* hashReviewDiff(input.cwd, diff, [stat]);
          return [{ ...shared, diff, diffHash, files: [stat] }];
        }),
      );
    });
    const readParts = (parts: ReadonlyArray<Parameters<typeof readPart>[0]>) =>
      Effect.forEach(
        parts.filter((part) => part.files.length > 0),
        readPart,
        { concurrency: "unbounded" },
      ).pipe(Effect.map((sources) => sources.flat(2)));
    const answer = { cwd: input.cwd, generatedAt: yield* DateTime.now };
    const repository = yield* resolveReviewRepository(input.cwd, false);
    // Stay well below command-line length limits.
    if (repository === null || reviewPathspecs(files).join(" ").length > 8_000) {
      return { ...answer, sources: [] };
    }
    if (sourceKind === "commit") return { ...answer, sources: yield* readParts([{ files }]) };
    const others = files.filter((file) => file.previousPath === null);
    const maybeUntracked = others.filter((file) => file.changeType !== "change");
    const listed =
      maybeUntracked.length === 0
        ? []
        : yield* listUntrackedReviewPaths(
            repository.worktreeRoot,
            reviewPathspecs(maybeUntracked),
            true,
          );
    // ls-files lists a nested repository with a trailing slash; its diff path has none.
    const untracked = new Map(listed.map((path) => [path.replace(/\/$/, ""), path]));
    return {
      ...answer,
      sources: yield* readParts([
        { files: others.filter((file) => !untracked.has(file.path)), trackedOnly: true },
        {
          files: others.filter((file) => untracked.has(file.path)),
          untracked: others.flatMap((file) => untracked.get(file.path) ?? []),
        },
        { files: files.filter((file) => file.previousPath !== null) },
      ]),
    };
  });

  const getReviewDiffPreview = Effect.fn("getReviewDiffPreview")(function* ({
    files,
    ...input
  }: ReviewDiffPreviewInput) {
    return files === undefined
      ? yield* readReviewDiffPreview(input)
      : yield* readReviewFileGroup(input, files);
  });

  const reviewDiffFileError = (
    input: ReviewDiffFileContentsInput,
    detail: string,
    cause?: unknown,
  ) =>
    new GitCommandError({
      operation: "GitVcsDriver.getReviewDiffFileContents",
      command: "git",
      cwd: input.cwd,
      detail,
      ...(cause === undefined ? {} : { cause }),
    });

  const isPathWithinRoot = (root: string, candidate: string) => {
    const relative = path.relative(root, candidate);
    return (
      relative === "" ||
      (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    );
  };

  const readReviewFileAtRevision = Effect.fn("readReviewFileAtRevision")(function* (
    input: ReviewDiffFileContentsInput,
    revision: string,
    relativePath: string,
  ) {
    const result = yield* executeGit(
      "GitVcsDriver.getReviewDiffFileContents.revision",
      input.cwd,
      ["show", "--end-of-options", `${revision}:${relativePath}`],
      { maxOutputBytes: REVIEW_DIFF_FILE_MAX_OUTPUT_BYTES },
    );
    if (result.stdout.includes("\0")) {
      return yield* reviewDiffFileError(input, `Cannot expand binary file '${relativePath}'.`);
    }
    return result.stdout;
  });

  const readWorkingTreeReviewFile = Effect.fn("readWorkingTreeReviewFile")(function* (
    input: ReviewDiffFileContentsInput,
    repositoryRoot: string,
  ) {
    const fileError = (stage: string, detail: string, cause?: unknown) =>
      new GitCommandError({
        operation: `GitVcsDriver.getReviewDiffFileContents.workingTree.${stage}`,
        command: stage,
        cwd: input.cwd,
        detail,
        ...(cause === undefined ? {} : { cause }),
      });
    const requestedPath = path.resolve(repositoryRoot, input.newPath);
    if (!isPathWithinRoot(repositoryRoot, requestedPath)) {
      return yield* fileError(
        "path.resolve",
        `Diff file '${input.newPath}' resolves outside the review workspace.`,
      );
    }

    const [realRepositoryRoot, realTarget] = yield* Effect.all([
      fileSystem.realPath(repositoryRoot),
      fileSystem.realPath(requestedPath),
    ]).pipe(
      Effect.mapError((cause) =>
        fileError("fs.realPath", `Could not resolve diff file '${input.newPath}'.`, cause),
      ),
    );
    if (!isPathWithinRoot(realRepositoryRoot, realTarget)) {
      return yield* fileError(
        "fs.realPath",
        `Diff file '${input.newPath}' resolves outside the review workspace.`,
      );
    }
    if (yield* isServerInternalPath(realTarget)) {
      return yield* fileError("fs.realPath", `Diff file '${input.newPath}' is not available.`);
    }

    const info = yield* fileSystem
      .stat(realTarget)
      .pipe(
        Effect.mapError((cause) =>
          fileError("fs.stat", `Could not inspect diff file '${input.newPath}'.`, cause),
        ),
      );
    if (info.type !== "File") {
      return yield* fileError("fs.stat", `Diff path '${input.newPath}' is not a file.`);
    }
    if (info.size > BigInt(REVIEW_DIFF_FILE_MAX_OUTPUT_BYTES)) {
      return yield* fileError(
        "fs.stat",
        `Diff file '${input.newPath}' exceeds the 1 MB expansion limit.`,
      );
    }

    const bytes = yield* fileSystem
      .readFile(realTarget)
      .pipe(
        Effect.mapError((cause) =>
          fileError("fs.readFile", `Could not read diff file '${input.newPath}'.`, cause),
        ),
      );
    if (bytes.includes(0)) {
      return yield* fileError("fs.readFile", `Cannot expand binary file '${input.newPath}'.`);
    }
    const contents = decodeGitText(bytes);
    if (!contents.includes("$Id:")) return contents;
    const collapsed = contents.replace(GIT_IDENT_KEYWORD, () => "$Id$");
    if (collapsed === contents) return contents;
    // check-attr reports both boolean ident and literal ident=set as "set".
    const attribute = yield* runGitStdout(
      "GitVcsDriver.getReviewDiffFileContents.workingTree.ident",
      repositoryRoot,
      ["check-attr", "-z", "ident", "filter", "--", input.newPath],
    );
    const attributes = attribute.split("\0");
    if (attributes[2] !== "set" || attributes[5] !== "unspecified") return contents;

    // Literal filter=unspecified is indistinguishable from an absent filter in check-attr.
    const filters = yield* executeGit(
      "GitVcsDriver.getReviewDiffFileContents.workingTree.filters",
      repositoryRoot,
      ["config", "--name-only", "--get-regexp", "^filter\\.unspecified\\."],
      { allowNonZeroExit: true },
    );
    if (filters.exitCode !== 1 || filters.stdout.length > 0) return contents;
    // Probe a nonoverlapping keyword so ident conversion runs once on the actual file.
    const [canonicalHash, collapsedHash] = yield* Effect.all([
      runGitStdoutWithOptions(
        "GitVcsDriver.getReviewDiffFileContents.workingTree.canonicalHash",
        repositoryRoot,
        ["hash-object", "--stdin", `--path=${input.newPath}`],
        { stdin: "$Id: probe $" },
      ),
      runGitStdoutWithOptions(
        "GitVcsDriver.getReviewDiffFileContents.workingTree.collapsedHash",
        repositoryRoot,
        ["hash-object", "--stdin", `--path=${input.newPath}`],
        { stdin: "$Id$" },
      ),
    ]);
    return canonicalHash === collapsedHash ? collapsed : contents;
  });

  const getReviewDiffFileContents = Effect.fn("getReviewDiffFileContents")(function* (
    input: ReviewDiffFileContentsInput,
  ) {
    const repositoryRoot = yield* runGitStdout(
      "GitVcsDriver.getReviewDiffFileContents.repositoryRoot",
      input.cwd,
      ["rev-parse", "--show-toplevel"],
    ).pipe(Effect.map((value) => value.replace(/\n$/, "")));
    if (repositoryRoot.length === 0) {
      return yield* reviewDiffFileError(input, "Could not resolve the Git repository root.");
    }
    if (input.sourceKind === "commit") {
      if (!input.headRef) {
        return yield* reviewDiffFileError(input, "Selected commit is no longer available.");
      }
      const commit = yield* resolveReviewCommit(input.cwd, input.headRef);
      if (input.baseRef !== commit.parent) {
        return yield* reviewDiffFileError(
          input,
          "Selected commit changed. Refresh the comparison.",
        );
      }
      const [oldContents, newContents] = yield* Effect.all(
        [
          input.changeType === "new"
            ? Effect.succeed("")
            : readReviewFileAtRevision(input, commit.parent, input.oldPath),
          input.changeType === "deleted"
            ? Effect.succeed("")
            : readReviewFileAtRevision(input, commit.sha, input.newPath),
        ],
        { concurrency: 2 },
      );
      return { oldContents, newContents };
    }
    const oldRevision =
      input.sourceKind === "working-tree"
        ? (input.baseRef ?? "HEAD")
        : (yield* resolveReviewMergeBase(input.cwd, null, input.baseRef ?? undefined)).mergeBase;
    const [oldContents, newContents] = yield* Effect.all(
      [
        input.changeType === "new"
          ? Effect.succeed("")
          : readReviewFileAtRevision(input, oldRevision, input.oldPath),
        input.changeType === "deleted"
          ? Effect.succeed("")
          : readWorkingTreeReviewFile(input, repositoryRoot),
      ],
      { concurrency: 2 },
    );
    return { oldContents, newContents };
  });

  const readConfigValue: GitVcsDriver.GitVcsDriver["Service"]["readConfigValue"] = (cwd, key) =>
    executeGit("GitVcsDriver.readConfigValue", cwd, ["config", "--get", key], {
      allowNonZeroExit: true,
      routine: true,
    }).pipe(
      Effect.map((result) => trimAsciiWhitespace(result.stdout)),
      Effect.map((trimmed) => (trimmed.length > 0 ? trimmed : null)),
    );

  // Keep one bounded retry policy for idempotent writes. Newer Git also waits for config.lock
  // internally; disable its nested wait for these commands only, not for other Git operations.
  const executeGitRetryingConfigLock = (
    operation: string,
    cwd: string,
    args: readonly string[],
    options: ExecuteGitOptions = {},
  ) =>
    executeGitWithStableDiagnostics(
      operation,
      cwd,
      ["-c", "core.configLockTimeout=0", ...args],
      options,
    ).pipe(
      Effect.retry({
        while: (error) => error.reason === "config_locked",
        times: 10,
        schedule: Schedule.spaced("50 millis"),
      }),
    );

  const writeConfigValue: GitVcsDriver.GitVcsDriver["Service"]["writeConfigValue"] = Effect.fn(
    "writeConfigValue",
  )(function* (input) {
    yield* executeGitRetryingConfigLock(
      "GitVcsDriver.writeConfigValue",
      input.cwd,
      ["config", input.key, input.value],
      { writesSharedConfig: true },
    );
  });

  // `git branch` writes a remote start point's upstream itself and fails outright if the
  // config is locked, so tracking is recorded afterwards by a write that retries.
  const createBranchAt = Effect.fn("createBranchAt")(function* (
    operation: string,
    input: GitVcsDriver.GitCreateBranchInput,
    fallbackErrorDetail: string,
  ) {
    // `git branch` does not read a lone - as the previous checkout.
    const startPoint = input.startPoint === "-" ? "@{-1}" : input.startPoint;
    yield* executeGitWithStableDiagnostics(
      operation,
      input.cwd,
      ["branch", "--no-track", "--", input.branch, startPoint],
      { fallbackErrorDetail },
    );
    const startRef = yield* executeGit(
      `${operation}.resolveStartPoint`,
      input.cwd,
      ["rev-parse", "--symbolic-full-name", startPoint],
      { allowNonZeroExit: true },
    ).pipe(
      Effect.map((result) => (result.exitCode === 0 ? trimAsciiWhitespace(result.stdout) : "")),
    );
    if (!startRef.startsWith("refs/remotes/")) return;
    yield* executeGitRetryingConfigLock(
      `${operation}.track`,
      input.cwd,
      ["branch", `--set-upstream-to=${startRef}`, "--", input.branch],
      { writesSharedConfig: true },
    ).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("created the branch without tracking its start point", { cause }),
      ),
    );
  });

  const createBranch: GitVcsDriver.GitVcsDriver["Service"]["createBranch"] = Effect.fn(
    "createBranch",
  )(function* (input) {
    yield* refuseOptionLikeRefName("GitVcsDriver.createBranch", input.cwd, input.startPoint);
    yield* createBranchAt("GitVcsDriver.createBranch", input, "git branch create failed");
  });

  const readBranchBase: GitVcsDriver.GitVcsDriver["Service"]["readBranchBase"] = Effect.fn(
    "GitVcsDriver.readBranchBase",
  )(function* (cwd, branch) {
    const base = yield* readConfigValue(cwd, branchBaseConfigKey(branch));
    return base ?? (yield* readConfigValue(cwd, legacyBranchBaseConfigKey(branch)));
  });

  const resolveBranchBase = Effect.fn("GitVcsDriver.resolveBranchBase")(function* (
    cwd: string,
    refName: string,
  ) {
    const result = yield* executeGitWithStableDiagnostics(
      "GitVcsDriver.resolveBranchName.resolveRef",
      cwd,
      ["rev-parse", "--symbolic-full-name", "--verify", "--end-of-options", refName],
      { allowNonZeroExit: true },
    );
    if (result.exitCode !== 0) {
      // Outside a repository there are no remotes; HEAD/@ and full refs cannot resolve via
      // `refs/remotes/<remote>/<refName>` (and `refs/remotes/<remote>/HEAD` is a symref).
      if (
        isNonRepositoryGitStderr(result.stderr) ||
        refName === "HEAD" ||
        refName === "@" ||
        refName.startsWith("refs/")
      ) {
        return null;
      }
      const remoteName = yield* findPrimaryRemoteName(cwd).pipe(Effect.orElseSucceed(() => null));
      return remoteName && (yield* remoteBranchExists({ cwd, remoteName, refName }))
        ? { baseRef: `refs/remotes/${remoteName}/${refName}`, branchName: refName }
        : null;
    }
    const ref = trimAsciiWhitespace(result.stdout);
    if (ref.startsWith("refs/heads/")) {
      const branchName = ref.slice("refs/heads/".length);
      return { baseRef: ref, branchName };
    }
    if (!ref.startsWith("refs/remotes/")) return null;
    const remoteNames = yield* listRemoteNames(cwd);
    const remoteRef = parseRemoteRefWithRemoteNames(
      ref.slice("refs/remotes/".length),
      remoteNames.toSorted((left, right) => right.length - left.length),
    );
    return remoteRef ? { baseRef: ref, branchName: remoteRef.branchName } : null;
  });

  const resolveBranchName = Effect.fn("GitVcsDriver.resolveBranchName")(function* (
    cwd: string,
    refName: string,
  ) {
    const base = yield* resolveBranchBase(cwd, refName);
    return base?.branchName ?? null;
  });

  const byRecencyThenName = (
    left: { readonly ref: VcsRef; readonly lastCommit: number },
    right: { readonly ref: VcsRef; readonly lastCommit: number },
  ) =>
    left.lastCommit !== right.lastCommit
      ? right.lastCommit - left.lastCommit
      : left.ref.name.localeCompare(right.ref.name);

  const readMergedRemoteBranchesForBases = Effect.fn("GitVcsDriver.listRefs.mergedRemoteBranches")(
    function* (
      fetchCwd: string,
      gitDirArgs: ReadonlyArray<string>,
      mergeBases: ReadonlyArray<string>,
    ) {
      const refs = yield* Effect.forEach(
        [...new Set(mergeBases)],
        (base) =>
          executeGitWithStableDiagnostics(
            "GitVcsDriver.listRefs.mergedRefs",
            fetchCwd,
            [
              ...gitDirArgs,
              "for-each-ref",
              `--merged=${base}`,
              "--format=%(refname)",
              "refs/remotes",
            ],
            {
              maxOutputBytes: 16 * 1024 * 1024,
              fallbackErrorDetail: "Could not determine merged remote branches.",
            },
          ).pipe(Effect.map((result) => result.stdout.split("\n").filter(Boolean))),
        { concurrency: 2 },
      );
      return new Set(refs.flat());
    },
  );

  const readMergeBaseCommits = Effect.fn("GitVcsDriver.listRefs.mergeBases")(function* (
    fetchCwd: string,
    gitDirArgs: ReadonlyArray<string>,
    primaryRemoteName: string | undefined,
  ) {
    const baseRemotes = primaryRemoteName === undefined ? [] : [primaryRemoteName];
    const candidateGroups = ["main", "master"].map((name) => [
      ...baseRemotes.map((remote) => `refs/remotes/${remote}/${name}`),
      `refs/heads/${name}`,
    ]);
    const candidates = candidateGroups.flat();
    const candidateSet = new Set(candidates);
    const result = yield* executeGit(
      "GitVcsDriver.listRefs.mergeBases",
      fetchCwd,
      [
        ...gitDirArgs,
        "for-each-ref",
        "--format=%(refname)%09%(symref)%09%(objectname)",
        ...candidates,
      ],
      { timeoutMs: 5_000, allowNonZeroExit: true },
    );
    if (result.exitCode !== 0) return null;
    const commits = new Map<string, string>();
    for (const line of result.stdout.split("\n")) {
      const [fullRefName, symbolicTarget, commit] = line.split("\t");
      if (!fullRefName || symbolicTarget || !candidateSet.has(fullRefName)) continue;
      commits.set(fullRefName, commit || fullRefName);
    }
    return candidateGroups.flatMap((group) => {
      const ref = group.find((candidate) => commits.has(candidate));
      return ref === undefined ? [] : [commits.get(ref)!];
    });
  });

  // Hints readGitRefsSnapshot to overlap mergedRemoteBranches with snapshotRefs when a caller
  // already wants hideMergedRemoteBranches, while keeping a single snapshot cache entry per epoch.
  const eagerMergedRemoteByCommonDir = new Set<string>();

  const readGitRefsSnapshot = Effect.fn("readGitRefsSnapshot")(function* (gitCommonDir: string) {
    const eagerMergedRemote = eagerMergedRemoteByCommonDir.delete(gitCommonDir);
    const fetchCwd =
      path.basename(gitCommonDir) === ".git" ? path.dirname(gitCommonDir) : gitCommonDir;
    const gitDirArgs = ["--git-dir", gitCommonDir] as const;
    // Read occupancy first so a concurrent worktree addition changes the cached stamp.
    const worktrees = yield* Cache.get(worktreeBranchPathsCache, gitCommonDir);
    const [refsResult, remoteAndMerged] = yield* Effect.all(
      [
        executeGitWithStableDiagnostics(
          "GitVcsDriver.listRefs.snapshotRefs",
          fetchCwd,
          [
            ...gitDirArgs,
            "for-each-ref",
            "--format=%(refname)%09%(committerdate:unix)%09%(symref)%09%(upstream)%09%(objectname)",
            "refs/heads",
            "refs/remotes",
          ],
          {
            timeoutMs: 30_000,
            maxOutputBytes: 16 * 1024 * 1024,
            fallbackErrorDetail: "Git ref snapshot enumeration failed.",
          },
        ),
        Effect.gen(function* () {
          const remoteNamesResult = yield* executeGit(
            "GitVcsDriver.listRefs.remoteNames",
            fetchCwd,
            [...gitDirArgs, "remote"],
            {
              timeoutMs: 5_000,
              allowNonZeroExit: true,
            },
          );
          const remoteNames =
            remoteNamesResult.exitCode === 0
              ? parseRemoteNamesInGitOrder(remoteNamesResult.stdout)
              : [];
          if (remoteNamesResult.exitCode !== 0 && remoteNamesResult.stderr.trim().length > 0) {
            yield* Effect.logWarning(
              `GitVcsDriver.listRefs: remote name lookup returned code ${remoteNamesResult.exitCode} for ${gitCommonDir}: ${remoteNamesResult.stderr.trim()}. Falling back to an empty remote name list.`,
            );
          }
          const primaryRemoteName = remoteNames.includes("origin") ? "origin" : remoteNames[0];
          let precomputedMerged: Exit.Exit<ReadonlySet<string>, GitCommandError> | null = null;
          if (eagerMergedRemote) {
            const mergeBases = yield* readMergeBaseCommits(fetchCwd, gitDirArgs, primaryRemoteName);
            if (mergeBases !== null) {
              precomputedMerged = yield* Effect.exit(
                readMergedRemoteBranchesForBases(fetchCwd, gitDirArgs, mergeBases),
              );
            }
          }
          return { remoteNames, primaryRemoteName, precomputedMerged };
        }),
      ],
      { concurrency: 2 },
    );

    const { remoteNames, primaryRemoteName, precomputedMerged } = remoteAndMerged;
    const remoteNamesByLength = remoteNames.toSorted((left, right) => right.length - left.length);
    const primaryRemotePrefix = `refs/remotes/${primaryRemoteName}/`;
    const refRows = refsResult.stdout.split("\n").map((line) => line.split("\t"));
    const defaultRef = refRows.find(([name]) => name === `${primaryRemotePrefix}HEAD`)?.[2];
    const defaultBranch = defaultRef?.startsWith(primaryRemotePrefix)
      ? defaultRef.slice(primaryRemotePrefix.length)
      : null;
    const localBranches: Array<{ readonly ref: VcsRef; readonly lastCommit: number }> = [];
    const remoteBranches: Array<{ readonly ref: VcsRef; readonly lastCommit: number }> = [];
    const refCommits = new Map<string, string>();

    for (const [fullRefName, lastCommitRaw, symbolicTarget, upstreamRef, commit] of refRows) {
      if (!fullRefName || symbolicTarget) continue;
      refCommits.set(fullRefName, commit || fullRefName);
      const parsedLastCommit = Number.parseInt(lastCommitRaw ?? "0", 10);
      const lastCommit = Number.isFinite(parsedLastCommit) ? parsedLastCommit : 0;

      if (fullRefName.startsWith("refs/heads/")) {
        const name = fullRefName.slice("refs/heads/".length);
        localBranches.push({
          ref: {
            name,
            current: false,
            isRemote: false,
            isDefault: name === defaultBranch,
            worktreePath: worktrees?.paths.get(name) ?? null,
            ...(upstreamRef ? { upstreamRef } : {}),
          },
          lastCommit,
        });
        continue;
      }
      if (primaryRemoteName === undefined || !fullRefName.startsWith(primaryRemotePrefix)) continue;

      const name = fullRefName.slice("refs/remotes/".length);
      const parsedRemoteRef = parseRemoteRefWithRemoteNames(name, remoteNamesByLength);
      if (parsedRemoteRef?.remoteName !== primaryRemoteName) continue;
      const remoteBranch: VcsRef = {
        name,
        current: false,
        isRemote: true,
        isDefault: fullRefName === defaultRef,
        worktreePath: null,
        remoteName: primaryRemoteName,
      };
      remoteBranches.push({ ref: remoteBranch, lastCommit });
    }

    const baseRemotes = primaryRemoteName === undefined ? [] : [primaryRemoteName];
    const mergeBases = ["main", "master"].flatMap((name) => {
      const ref = [
        ...baseRemotes.map((remote) => `refs/remotes/${remote}/${name}`),
        `refs/heads/${name}`,
      ].find((candidate) => refCommits.has(candidate));
      return ref === undefined ? [] : [refCommits.get(ref)!];
    });
    const mergedRemoteBranches =
      precomputedMerged !== null
        ? Exit.isSuccess(precomputedMerged)
          ? Effect.succeed(precomputedMerged.value)
          : Effect.failCause(precomputedMerged.cause)
        : yield* Effect.cached(readMergedRemoteBranchesForBases(fetchCwd, gitDirArgs, mergeBases));
    return {
      defaultBranch,
      localBranches: localBranches.toSorted(byRecencyThenName).map(({ ref }) => ref),
      remoteBranches: remoteBranches.toSorted(byRecencyThenName),
      hasPrimaryRemote: remoteNames.length > 0,
      mergedRemoteBranches,
      worktreeStamp: worktrees?.stamp ?? null,
    } satisfies GitRefsSnapshot;
  });

  // Scans only refs/heads + primary remote HEAD so local-only queries skip thousands of remote refs.
  const readLocalGitRefsSnapshot = Effect.fn("readLocalGitRefsSnapshot")(function* (
    gitCommonDir: string,
  ) {
    const fetchCwd =
      path.basename(gitCommonDir) === ".git" ? path.dirname(gitCommonDir) : gitCommonDir;
    const gitDirArgs = ["--git-dir", gitCommonDir] as const;
    const worktrees = yield* Cache.get(worktreeBranchPathsCache, gitCommonDir);
    const [refsResult, remoteNamesResult] = yield* Effect.all(
      [
        executeGitWithStableDiagnostics(
          "GitVcsDriver.listRefs.localSnapshotRefs",
          fetchCwd,
          [
            ...gitDirArgs,
            "for-each-ref",
            "--format=%(refname)%09%(committerdate:unix)%09%(symref)%09%(upstream)%09%(objectname)",
            "refs/heads",
            "refs/remotes/origin/HEAD",
          ],
          {
            timeoutMs: 30_000,
            maxOutputBytes: 16 * 1024 * 1024,
            fallbackErrorDetail: "Git local ref snapshot enumeration failed.",
          },
        ),
        executeGit("GitVcsDriver.listRefs.remoteNames", fetchCwd, [...gitDirArgs, "remote"], {
          timeoutMs: 5_000,
          allowNonZeroExit: true,
        }),
      ],
      { concurrency: 2 },
    );

    const remoteNames =
      remoteNamesResult.exitCode === 0 ? parseRemoteNamesInGitOrder(remoteNamesResult.stdout) : [];
    if (remoteNamesResult.exitCode !== 0 && remoteNamesResult.stderr.trim().length > 0) {
      yield* Effect.logWarning(
        `GitVcsDriver.listRefs: remote name lookup returned code ${remoteNamesResult.exitCode} for ${gitCommonDir}: ${remoteNamesResult.stderr.trim()}. Falling back to an empty remote name list.`,
      );
    }
    const primaryRemoteName = remoteNames.includes("origin") ? "origin" : remoteNames[0];
    const primaryRemotePrefix = `refs/remotes/${primaryRemoteName}/`;
    const refRows = refsResult.stdout.split("\n").map((line) => line.split("\t"));
    let defaultRef =
      primaryRemoteName === "origin"
        ? refRows.find(([name]) => name === "refs/remotes/origin/HEAD")?.[2]
        : undefined;
    if (primaryRemoteName !== undefined && primaryRemoteName !== "origin") {
      const headResult = yield* executeGit(
        "GitVcsDriver.listRefs.primaryRemoteHead",
        fetchCwd,
        [...gitDirArgs, "symbolic-ref", "--quiet", `${primaryRemotePrefix}HEAD`],
        { timeoutMs: 5_000, allowNonZeroExit: true },
      );
      defaultRef = headResult.exitCode === 0 ? trimAsciiWhitespace(headResult.stdout) : undefined;
    }
    const defaultBranch = defaultRef?.startsWith(primaryRemotePrefix)
      ? defaultRef.slice(primaryRemotePrefix.length)
      : null;
    const localBranches: Array<{ readonly ref: VcsRef; readonly lastCommit: number }> = [];

    for (const [fullRefName, lastCommitRaw, symbolicTarget, upstreamRef] of refRows) {
      if (!fullRefName || symbolicTarget || !fullRefName.startsWith("refs/heads/")) continue;
      const parsedLastCommit = Number.parseInt(lastCommitRaw ?? "0", 10);
      const lastCommit = Number.isFinite(parsedLastCommit) ? parsedLastCommit : 0;
      const name = fullRefName.slice("refs/heads/".length);
      localBranches.push({
        ref: {
          name,
          current: false,
          isRemote: false,
          isDefault: name === defaultBranch,
          worktreePath: worktrees?.paths.get(name) ?? null,
          ...(upstreamRef ? { upstreamRef } : {}),
        },
        lastCommit,
      });
    }

    return {
      defaultBranch,
      localBranches: localBranches.toSorted(byRecencyThenName).map(({ ref }) => ref),
      remoteBranches: [],
      hasPrimaryRemote: remoteNames.length > 0,
      mergedRemoteBranches: Effect.succeed(new Set<string>()),
      worktreeStamp: worktrees?.stamp ?? null,
    } satisfies GitRefsSnapshot;
  });

  const listRefsEpochByCommonDir = new Map<string, number>();
  let listRefsEpochSequence = 0;
  const bumpListRefsEpoch = (gitCommonDir: string): number => {
    const nextEpoch = ++listRefsEpochSequence;
    listRefsEpochByCommonDir.delete(gitCommonDir);
    listRefsEpochByCommonDir.set(gitCommonDir, nextEpoch);
    if (listRefsEpochByCommonDir.size > LIST_REFS_SNAPSHOT_CACHE_CAPACITY) {
      const oldestKey = listRefsEpochByCommonDir.keys().next().value;
      if (oldestKey !== undefined) {
        listRefsEpochByCommonDir.delete(oldestKey);
      }
    }
    return nextEpoch;
  };
  const listRefsGenerationByCommonDir = new Map<string, number>();
  let listRefsGenerationSequence = 0;
  const setListRefsGeneration = (gitCommonDir: string, generation: number): number => {
    listRefsGenerationByCommonDir.delete(gitCommonDir);
    listRefsGenerationByCommonDir.set(gitCommonDir, generation);
    if (listRefsGenerationByCommonDir.size > LIST_REFS_SNAPSHOT_CACHE_CAPACITY) {
      const oldestKey = listRefsGenerationByCommonDir.keys().next().value;
      if (oldestKey !== undefined) {
        listRefsGenerationByCommonDir.delete(oldestKey);
      }
    }
    return generation;
  };
  const currentListRefsGeneration = (gitCommonDir: string): number => {
    const current = listRefsGenerationByCommonDir.get(gitCommonDir);
    return current === undefined
      ? setListRefsGeneration(gitCommonDir, ++listRefsGenerationSequence)
      : setListRefsGeneration(gitCommonDir, current);
  };
  const bumpListRefsGeneration = (gitCommonDir: string): number =>
    setListRefsGeneration(gitCommonDir, ++listRefsGenerationSequence);
  const listRefsSnapshotCache = yield* Cache.makeWith(
    (cacheKey: GitRefsSnapshotCacheKey) => readGitRefsSnapshot(cacheKey.gitCommonDir),
    {
      capacity: LIST_REFS_SNAPSHOT_CACHE_CAPACITY,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? LIST_REFS_SNAPSHOT_CACHE_TTL : Duration.zero),
    },
  );
  const listLocalRefsSnapshotCache = yield* Cache.makeWith(
    (cacheKey: GitRefsSnapshotCacheKey) => readLocalGitRefsSnapshot(cacheKey.gitCommonDir),
    {
      capacity: LIST_REFS_SNAPSHOT_CACHE_CAPACITY,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? LIST_REFS_SNAPSHOT_CACHE_TTL : Duration.zero),
    },
  );
  // Readers only ask for the current epoch and Cache expires entries lazily, so a superseded
  // snapshot (megabytes in a repository with many remote branches) would stay until evicted.
  const advanceListRefsEpoch = Effect.fn("GitVcsDriver.advanceListRefsEpoch")(function* (
    gitCommonDir: string,
  ) {
    const previous = listRefsEpochByCommonDir.get(gitCommonDir);
    const epoch = bumpListRefsEpoch(gitCommonDir);
    if (previous !== undefined) {
      const previousKey = new GitRefsSnapshotCacheKey({ gitCommonDir, epoch: previous });
      yield* Cache.invalidate(listRefsSnapshotCache, previousKey);
      yield* Cache.invalidate(listLocalRefsSnapshotCache, previousKey);
    }
    return epoch;
  });
  const listRefsRefreshSnapshotCache = yield* Cache.makeWith(
    (cacheKey: GitRefsRefreshCacheKey) =>
      advanceListRefsEpoch(cacheKey.gitCommonDir).pipe(
        Effect.flatMap((epoch) =>
          Cache.get(
            listRefsSnapshotCache,
            new GitRefsSnapshotCacheKey({ gitCommonDir: cacheKey.gitCommonDir, epoch }),
          ),
        ),
      ),
    {
      capacity: LIST_REFS_SNAPSHOT_CACHE_CAPACITY,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) ? LIST_REFS_REFRESH_COALESCE_TTL : LIST_REFS_REFRESH_FAILURE_COOLDOWN,
    },
  );
  const listLocalRefsRefreshSnapshotCache = yield* Cache.makeWith(
    (cacheKey: GitRefsRefreshCacheKey) =>
      advanceListRefsEpoch(cacheKey.gitCommonDir).pipe(
        Effect.flatMap((epoch) =>
          Cache.get(
            listLocalRefsSnapshotCache,
            new GitRefsSnapshotCacheKey({ gitCommonDir: cacheKey.gitCommonDir, epoch }),
          ),
        ),
      ),
    {
      capacity: LIST_REFS_SNAPSHOT_CACHE_CAPACITY,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) ? LIST_REFS_REFRESH_COALESCE_TTL : LIST_REFS_REFRESH_FAILURE_COOLDOWN,
    },
  );
  const invalidateListRefsSnapshots = Effect.fn("GitVcsDriver.invalidateListRefsSnapshots")(
    function* (gitCommonDir: string, generation: number) {
      bumpListRefsGeneration(gitCommonDir);
      yield* advanceListRefsEpoch(gitCommonDir);
      const refreshKey = new GitRefsRefreshCacheKey({ gitCommonDir, generation });
      yield* Cache.invalidate(listRefsRefreshSnapshotCache, refreshKey);
      yield* Cache.invalidate(listLocalRefsRefreshSnapshotCache, refreshKey);
    },
  );
  const resolveListRefsSnapshot = Effect.fn("resolveListRefsSnapshot")(function* (
    gitCommonDir: string,
    refresh: boolean,
    eagerMergedRemote = false,
  ) {
    while (true) {
      const generation = currentListRefsGeneration(gitCommonDir);
      const currentEpoch = listRefsEpochByCommonDir.get(gitCommonDir);
      if (refresh || currentEpoch === undefined) {
        const key = new GitRefsRefreshCacheKey({ gitCommonDir, generation });
        const cached = yield* Cache.getOption(listRefsRefreshSnapshotCache, key);
        if (Option.isNone(cached)) {
          if (eagerMergedRemote) eagerMergedRemoteByCommonDir.add(gitCommonDir);
          const snapshot = yield* Cache.get(listRefsRefreshSnapshotCache, key);
          if (currentListRefsGeneration(gitCommonDir) === generation) return snapshot;
          continue;
        }
        // A joined load may have read occupancy before this refresh was requested.
        const worktrees = yield* Cache.get(worktreeBranchPathsCache, gitCommonDir).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (currentListRefsGeneration(gitCommonDir) !== generation) continue;
        if (worktrees === null || cached.value.worktreeStamp === worktrees.stamp)
          return cached.value;
        yield* invalidateListRefsSnapshots(gitCommonDir, generation);
        continue;
      }
      const key = new GitRefsSnapshotCacheKey({ gitCommonDir, epoch: currentEpoch });
      if (eagerMergedRemote && Option.isNone(yield* Cache.getOption(listRefsSnapshotCache, key))) {
        eagerMergedRemoteByCommonDir.add(gitCommonDir);
      }
      const snapshot = yield* Cache.get(listRefsSnapshotCache, key);
      if (currentListRefsGeneration(gitCommonDir) === generation) {
        return snapshot;
      }
    }
  });
  const resolveLocalListRefsSnapshot = Effect.fn("resolveLocalListRefsSnapshot")(function* (
    gitCommonDir: string,
    refresh: boolean,
  ) {
    while (true) {
      const generation = currentListRefsGeneration(gitCommonDir);
      const currentEpoch = listRefsEpochByCommonDir.get(gitCommonDir);
      if (!refresh && currentEpoch !== undefined) {
        // Reuse a warm full snapshot when available so local queries avoid a redundant git read.
        const fullSnapshot = yield* Cache.getOption(
          listRefsSnapshotCache,
          new GitRefsSnapshotCacheKey({ gitCommonDir, epoch: currentEpoch }),
        );
        if (Option.isSome(fullSnapshot)) {
          if (currentListRefsGeneration(gitCommonDir) === generation) return fullSnapshot.value;
          continue;
        }
      }
      if (refresh || currentEpoch === undefined) {
        const key = new GitRefsRefreshCacheKey({ gitCommonDir, generation });
        const cached = yield* Cache.getOption(listLocalRefsRefreshSnapshotCache, key);
        if (Option.isNone(cached)) {
          const snapshot = yield* Cache.get(listLocalRefsRefreshSnapshotCache, key);
          if (currentListRefsGeneration(gitCommonDir) === generation) return snapshot;
          continue;
        }
        const worktrees = yield* Cache.get(worktreeBranchPathsCache, gitCommonDir).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (currentListRefsGeneration(gitCommonDir) !== generation) continue;
        if (worktrees === null || cached.value.worktreeStamp === worktrees.stamp)
          return cached.value;
        yield* invalidateListRefsSnapshots(gitCommonDir, generation);
        continue;
      }
      const snapshot = yield* Cache.get(
        listLocalRefsSnapshotCache,
        new GitRefsSnapshotCacheKey({ gitCommonDir, epoch: currentEpoch }),
      );
      if (currentListRefsGeneration(gitCommonDir) === generation) {
        return snapshot;
      }
    }
  });
  const invalidateListRefsSnapshot = Effect.fn("invalidateListRefsSnapshot")(function* (
    cwd: string,
    gitCommonDir?: string | null,
  ) {
    const repositoryPathsCacheKey = normalizeRepositoryPathsCacheKey(cwd);
    const commonDir =
      gitCommonDir === undefined
        ? (yield* Cache.get(repositoryPathsCache, repositoryPathsCacheKey))?.gitCommonDir
        : gitCommonDir;
    if (commonDir == null) return;
    yield* invalidateListRefsSnapshots(commonDir, currentListRefsGeneration(commonDir));
    yield* Cache.invalidate(repositoryPathsRefreshCache, repositoryPathsCacheKey);
    yield* Cache.invalidate(repositoryPathsCache, repositoryPathsCacheKey);
  });

  const invalidateChangedCheckoutRefs = Effect.fn("invalidateChangedCheckoutRefs")(function* (
    cwd: string,
    repositoryPaths: Pick<GitRepositoryPaths, "gitCommonDir" | "worktreeRoot"> | null,
    branch: string | null,
  ) {
    if (repositoryPaths === null) return;
    const { gitCommonDir, worktreeRoot } = repositoryPaths;
    const epoch = listRefsEpochByCommonDir.get(gitCommonDir);
    if (worktreeRoot === null || epoch === undefined) return;
    const cacheKey = new GitRefsSnapshotCacheKey({ gitCommonDir, epoch });
    const fullSnapshot = yield* Cache.getOption(listRefsSnapshotCache, cacheKey);
    const snapshot = Option.isSome(fullSnapshot)
      ? fullSnapshot
      : yield* Cache.getOption(listLocalRefsSnapshotCache, cacheKey);
    if (Option.isNone(snapshot)) return;
    const cachedBranch =
      snapshot.value.localBranches.find((ref) => ref.worktreePath === worktreeRoot)?.name ?? null;
    if (cachedBranch !== branch) yield* invalidateListRefsSnapshot(cwd);
  });
  // Single-flight only: concurrent ref lists share one read, and none outlives a checkout.
  const listRefsCurrentBranchCache = yield* Cache.makeWith(
    (cwd: string) => readCurrentBranch("GitVcsDriver.listRefs.currentBranch", cwd),
    { capacity: REPOSITORY_PATHS_CACHE_CAPACITY, timeToLive: () => Duration.zero },
  );

  const listRefs: GitVcsDriver.GitVcsDriver["Service"]["listRefs"] = Effect.fn("listRefs")(
    function* (input, options) {
      const repositoryPaths = yield* resolveRepositoryPaths(input.cwd, input.refresh === true).pipe(
        Effect.catchTags({
          GitCommandError: (error) =>
            isMissingGitCwdError(error) ? Effect.succeed(null) : Effect.fail(error),
        }),
      );
      if (repositoryPaths === null) {
        return {
          refs: [],
          isRepo: false,
          hasPrimaryRemote: false,
          nextCursor: null,
          totalCount: 0,
        };
      }

      // Both caches outlive a checkout made outside T3 Code, so this checkout's branch is read
      // on every call and replaces whatever the cached snapshot claims for it.
      const [snapshot, currentBranch] = yield* Effect.all(
        [
          input.refKind === "local"
            ? resolveLocalListRefsSnapshot(repositoryPaths.gitCommonDir, input.refresh === true)
            : resolveListRefsSnapshot(
                repositoryPaths.gitCommonDir,
                input.refresh === true,
                options?.hideMergedRemoteBranches === true,
              ),
          Cache.get(listRefsCurrentBranchCache, normalizeRepositoryPathsCacheKey(input.cwd)).pipe(
            Effect.orElseSucceed(() => null),
          ),
        ],
        { concurrency: 2 },
      );
      const { worktreeRoot } = repositoryPaths;
      // The snapshot misses a branch created outside T3 Code until it refreshes. An unborn HEAD
      // names a branch with no ref yet, so the ref must exist before it is listed.
      const currentBranchUnlisted =
        currentBranch !== null && !snapshot.localBranches.some((ref) => ref.name === currentBranch);
      const unlistedCurrentBranch: ReadonlyArray<VcsRef> =
        currentBranchUnlisted &&
        (yield* branchExists(input.cwd, currentBranch).pipe(Effect.orElseSucceed(() => false)))
          ? [
              {
                name: currentBranch,
                current: true,
                isRemote: false,
                isDefault: currentBranch === snapshot.defaultBranch,
                worktreePath: worktreeRoot,
              },
            ]
          : [];
      // A refresh coalesces into a snapshot that still misses a branch created outside T3 Code
      // without a checkout, so a refreshed query reads its exact name from Git.
      const queriedName = input.refresh === true ? input.query : undefined;
      const unlistedQueriedBranch: ReadonlyArray<VcsRef> =
        queriedName !== undefined &&
        queriedName !== currentBranch &&
        !snapshot.localBranches.some((ref) => ref.name === queriedName) &&
        (yield* branchExists(input.cwd, queriedName).pipe(Effect.orElseSucceed(() => false)))
          ? [
              {
                name: queriedName,
                current: false,
                isRemote: false,
                isDefault: queriedName === snapshot.defaultBranch,
                worktreePath: null,
              },
            ]
          : [];
      const listedBranches = snapshot.localBranches.map((ref) => {
        const current = ref.name === currentBranch;
        return {
          ...ref,
          worktreePath:
            worktreeRoot === null
              ? ref.worktreePath
              : current
                ? worktreeRoot
                : ref.worktreePath === worktreeRoot
                  ? null
                  : ref.worktreePath,
          current,
        };
      });
      const cutoff = options?.remoteBranchDisplayDays
        ? (yield* Clock.currentTimeMillis) / 1_000 - options.remoteBranchDisplayDays * 86_400
        : null;
      const merged =
        options?.hideMergedRemoteBranches && input.refKind !== "local"
          ? yield* snapshot.mergedRemoteBranches
          : null;
      const eligibleRemoteBranches = snapshot.remoteBranches
        .filter(({ ref, lastCommit }) => cutoff === null || ref.isDefault || lastCommit >= cutoff)
        .filter(
          ({ ref }) =>
            merged === null ||
            ref.isDefault ||
            isMainOrMasterBranch(ref.name, ref.remoteName) ||
            !merged.has(`refs/remotes/${ref.name}`),
        )
        .map(({ ref }) => ref);
      const localBranches = [...unlistedCurrentBranch, ...unlistedQueriedBranch, ...listedBranches];
      const localNames = new Set(localBranches.map((ref) => ref.name));
      // A mixed list follows checkout's precedence for ambiguous short names.
      const remoteBranches =
        input.includeMatchingRemoteRefs || input.refKind === "remote"
          ? eligibleRemoteBranches
          : eligibleRemoteBranches.filter((ref) => !localNames.has(ref.name));
      const combinedBranches = input.includeMatchingRemoteRefs
        ? [...localBranches, ...remoteBranches]
        : dedupeRemoteBranchesWithLocalMatches([...localBranches, ...remoteBranches]);
      const allBranches = combinedBranches.toSorted((left, right) => {
        const leftPriority = left.current ? 0 : left.isDefault ? 1 : 2;
        const rightPriority = right.current ? 0 : right.isDefault ? 1 : 2;
        return leftPriority - rightPriority;
      });
      const branchesForKind =
        input.refKind === "local"
          ? allBranches.filter((ref) => !ref.isRemote)
          : input.refKind === "remote"
            ? allBranches.filter((ref) => ref.isRemote)
            : allBranches;
      const refs = paginateBranches({
        refs: filterBranchesForListQuery(branchesForKind, input.query),
        cursor: input.cursor,
        limit: input.limit,
      });

      return {
        ...(repositoryPaths.isAtRepositoryRoot === undefined
          ? {}
          : { isAtRepositoryRoot: repositoryPaths.isAtRepositoryRoot }),
        ...(repositoryPaths.gitCommonDir ? { repositoryId: repositoryPaths.gitCommonDir } : {}),
        refs: [...refs.refs],
        isRepo: true,
        hasPrimaryRemote: snapshot.hasPrimaryRemote,
        nextCursor: refs.nextCursor,
        totalCount: refs.totalCount,
      };
    },
  );

  // A new worktree has no files yet, so t3.json and its pattern file come from the ref itself.
  const readWorktreeSparsePatterns = Effect.fn("readWorktreeSparsePatterns")(function* (
    cwd: string,
    refName: string,
  ) {
    // `git show` does not read a lone - as the previous checkout either.
    const ref = refName === "-" ? "@{-1}" : refName;
    const projectFile = yield* executeGit(
      "GitVcsDriver.createWorktree.readProjectFile",
      cwd,
      ["show", `${ref}:${T3_PROJECT_FILE_NAME}`],
      { allowNonZeroExit: true },
    );
    if (projectFile.exitCode !== 0) return null;
    const file = parseT3ProjectFile(projectFile.stdout);
    if (file === null) {
      yield* Effect.logWarning("t3.json is invalid; checking out the full worktree", { cwd, ref });
      return null;
    }
    if (file.worktreeSparsePatternsPath === undefined) return null;
    // Git reads <ref>:./path from the working directory, so keep the path repository-relative.
    const patternsPath = file.worktreeSparsePatternsPath.replace(/^(?:\.\/)+/, "");
    const patterns = patternsPath.split("/").includes("..")
      ? null
      : yield* executeGit(
          "GitVcsDriver.createWorktree.readSparsePatterns",
          cwd,
          ["cat-file", "blob", `${ref}:${patternsPath}`],
          { allowNonZeroExit: true },
        );
    if (patterns === null || patterns.exitCode !== 0) {
      return yield* new GitCommandError({
        operation: "GitVcsDriver.createWorktree",
        command: "git worktree add",
        cwd,
        detail: `t3.json names the sparse-checkout pattern file "${file.worktreeSparsePatternsPath}", which is not a file in ${refName}.`,
      });
    }
    return patterns.stdout;
  });

  // A checkout stamps most files in the second it writes the index, and Git re-reads every file
  // stamped in the index's own second or later ("racily clean") on each status, diff and add.
  // T3's own git calls never rewrite a worktree's index, so refresh it once.
  const refreshNewWorktreeIndex = Effect.fn("refreshNewWorktreeIndex")(function* (
    worktreePath: string,
    beforeReturning: boolean,
  ) {
    const indexPath = path.resolve(
      worktreePath,
      (yield* runGitStdout("GitVcsDriver.createWorktree.indexPath", worktreePath, [
        "rev-parse",
        "--git-path",
        "index",
      ])).trim(),
    );
    const indexSecond = fileSystem.stat(indexPath).pipe(
      Effect.map(({ mtime }) => Option.map(mtime, (date) => Math.floor(date.getTime() / 1000))),
      Effect.orElseSucceed(() => Option.none<number>()),
    );
    // Older Git (such as 2.30) skips the write when racy entries merely check out clean.
    // A refresh re-reads every checked-out file, so allow five minutes outside shared permits.
    const refresh = (env?: NodeJS.ProcessEnv) =>
      runGit(
        "GitVcsDriver.createWorktree.refreshIndex",
        worktreePath,
        ["update-index", "-q", "--refresh", "--force-write-index"],
        { timeoutMs: WORKTREE_INDEX_REFRESH_TIMEOUT_MS, env },
      );
    const checkoutSecond = yield* indexSecond;
    yield* refresh();
    const refreshedSecond = yield* indexSecond;
    if (
      Option.isNone(checkoutSecond) ||
      Option.isNone(refreshedSecond) ||
      refreshedSecond.value > checkoutSecond.value
    ) {
      return;
    }
    // The refresh finished within the checkout's second, so its index is just as racy. Wait that
    // second out (file timestamps can trail the clock by a kernel tick) and refresh again. Two
    // seconds or more means this clock does not match the file timestamps, as on a share stamped
    // by another machine, so it cannot say when that second ends.
    const checkoutTime = checkoutSecond.value;
    const delay = (checkoutTime + 1) * 1000 + 50 - (yield* Clock.currentTimeMillis);
    if (delay >= 2_000) return;
    if (delay <= 0) return yield* refresh();
    if (beforeReturning) {
      yield* Effect.sleep(Duration.millis(delay));
      return yield* refresh();
    }
    // Waiting here would hold up the thread's agent, and refreshing in place later would hold the
    // index lock while its setup script and agent run Git. So refresh a copy in the background and
    // take the lock only to swap it in, unless Git holds it or the index changed since the copy.
    const key = yield* worktreeRefreshKey(worktreePath);
    const copyPath = `${indexPath}.t3-refresh`;
    const lockPath = `${indexPath}.lock`;
    const stamp = () => {
      const info = NodeFS.statSync(indexPath);
      return `${info.size}:${info.ino}:${info.mtimeMs}`;
    };
    const swapFailed = (cause: unknown) =>
      new GitCommandError({
        operation: "GitVcsDriver.createWorktree.swapRefreshedIndex",
        command: "swap refreshed index",
        cwd: worktreePath,
        detail: "Failed to swap the refreshed worktree index.",
        cause,
      });
    yield* Effect.gen(function* () {
      yield* Effect.sleep(Duration.millis(delay));
      const copied = yield* Effect.try({ try: stamp, catch: swapFailed });
      yield* fileSystem.copyFile(indexPath, copyPath);
      // Keep the checkout's timestamp so this refresh still re-reads the files stamped in it.
      yield* fileSystem.utimes(copyPath, checkoutTime, checkoutTime);
      yield* refresh({ GIT_INDEX_FILE: copyPath });
      // Synchronous, so a busy event loop cannot stretch the time a Git command finds the lock.
      // link fails when the lock exists; once it is ours, release it on any failure.
      yield* Effect.try({
        try: () => {
          NodeFS.linkSync(copyPath, lockPath);
          try {
            if (stamp() === copied) NodeFS.renameSync(lockPath, indexPath);
            else NodeFS.rmSync(lockPath);
          } catch (cause) {
            NodeFS.rmSync(lockPath, { force: true });
            throw cause;
          }
        },
        catch: swapFailed,
      });
    }).pipe(
      Effect.ensuring(fileSystem.remove(copyPath).pipe(Effect.ignore)),
      Effect.ignore({ log: "Debug" }),
      FiberMap.run(indexRefreshes, key),
    );
  });

  // Git writes the lock reason during registration, before checkout or user hooks can run.
  const releaseWorktreeRegistration = Effect.fn("releaseWorktreeRegistration")(function* (
    cwd: string,
    resolveCommonDir: ReturnType<typeof readGitCommonDir>,
    reason: string,
    remove: boolean,
  ) {
    const commonDir = yield* resolveCommonDir;
    if (commonDir === null) return;
    const registrations = path.join(commonDir, "worktrees");
    const entries = yield* fileSystem.readDirectory(registrations).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed([]),
      ),
    );
    for (const entry of entries) {
      const adminDir = path.join(registrations, entry);
      const locked = yield* fileSystem
        .readFileString(path.join(adminDir, "locked"))
        .pipe(Effect.orElseSucceed(() => ""));
      if (locked.replace(/\r?\n$/, "") !== reason) continue;
      // gitdir can be relative to the registration with worktree.useRelativePaths enabled.
      const gitdir = yield* fileSystem.readFileString(path.join(adminDir, "gitdir"));
      const registered = path.dirname(path.resolve(adminDir, gitdir.replace(/\r?\n$/, "")));
      yield* runGit("GitVcsDriver.createWorktree.unlock", cwd, [
        "worktree",
        "unlock",
        "--",
        registered,
      ]);
      if (remove) yield* removeWorktree({ cwd, path: registered, force: true });
    }
  });

  const updateWorktreeSubmodules = Effect.fn("updateWorktreeSubmodules")(function* (
    worktreePath: string,
    options?: Pick<
      GitVcsDriver.CreateWorktreeOptions,
      "progress" | "submodules" | "failOnSubmoduleError"
    >,
  ) {
    const progress = options?.progress;
    // Ask HEAD, because sparse patterns can leave .gitmodules out of the working tree. ls-tree
    // lists nothing for a missing file and fails only when it cannot read HEAD.
    const hasGitmodules = (repositoryPath: string) =>
      runGitStdout("GitVcsDriver.createWorktree.findSubmodules", repositoryPath, [
        "ls-tree",
        "-z",
        "HEAD",
        "--",
        ".gitmodules",
      ]).pipe(Effect.map((entry) => entry.length > 0));
    // worktree add leaves submodules empty, potentially omitting project skills, tools or source.
    const probe = hasGitmodules(worktreePath);
    const hasSubmodules = yield* options?.failOnSubmoduleError
      ? probe
      : probe.pipe(Effect.orElseSucceed(() => false));
    const submoduleMode = !hasSubmodules
      ? { value: "none" as const, source: "environment" as const }
      : resolveProjectFileBackedSetting(
          "worktreeSubmodules",
          options?.submodules ?? null,
          options?.submodules != null
            ? null
            : // Read HEAD for the same reason: sparse patterns can leave t3.json out too.
              yield* executeGit(
                "GitVcsDriver.createWorktree.readProjectFile",
                worktreePath,
                ["show", `HEAD:${T3_PROJECT_FILE_NAME}`],
                { allowNonZeroExit: true },
              ).pipe(
                Effect.flatMap((result) => {
                  if (result.exitCode !== 0) return Effect.succeed(null);
                  const file = parseT3ProjectFile(result.stdout);
                  return file === null
                    ? Effect.logWarning("t3.json is invalid; initializing submodules recursively", {
                        worktreePath,
                      }).pipe(Effect.as(null))
                    : Effect.succeed(file);
                }),
                Effect.orElseSucceed(() => null),
              ),
        );
    if (hasSubmodules && submoduleMode.value === "none" && progress?.onSubmodulesDisabled) {
      yield* progress.onSubmodulesDisabled({
        source: submoduleMode.source === "t3.json" ? "t3.json" : "settings",
      });
    }
    if (submoduleMode.value !== "none") {
      if (progress?.onSubmodulesStarted) {
        yield* progress.onSubmodulesStarted();
      }
      const onSubmoduleLine = progress?.onSubmoduleLine;
      const updateSubmodules = (paths: readonly string[], cwd = worktreePath) =>
        runGit(
          "GitVcsDriver.createWorktree.updateSubmodules",
          cwd,
          [
            "submodule",
            "update",
            "--init",
            ...(submoduleMode.value === "recursive" ? ["--recursive"] : []),
            // Git reports transfer progress to a pipe only when forced.
            ...(onSubmoduleLine ? ["--progress"] : []),
            // A clone left by a failed update already has HEAD at the gitlink, so Git would skip it.
            // Literal, so `lib[1]` cannot also match a populated `lib1` and discard its edits.
            // --checkout, since a configured merge or rebase would not fill an existing clone.
            ...(paths.length > 0
              ? ["--force", "--checkout", "--", ...paths.map((path) => `:(literal)${path}`)]
              : []),
          ],
          {
            // Cloning scales with remote size; let it finish or be cancelled, like worktree add.
            timeoutMs: null,
            ...(onSubmoduleLine
              ? {
                  env: { LANGUAGE: "C" },
                  progress: { onStdoutLine: onSubmoduleLine, onStderrLine: onSubmoduleLine },
                  // Progress for many submodules can pass the output cap; truncate instead of failing.
                  appendTruncationMarker: true,
                  keepLineCallbacksAfterTruncation: true,
                }
              : {}),
          },
        );
      // Git clones a submodule before checking it out, and a failed clone elsewhere or a stopped
      // update can leave a clone that was never checked out. Its HEAD already matches the gitlink,
      // so Git skips it unless forced; a clone with no index has no checkout whose edits to lose.
      // Recursive mode looks inside checked-out submodules too, where the same can happen.
      const checkOutUncheckedSubmodules: (
        repositoryPath: string,
      ) => Effect.Effect<void, GitCommandError> = Effect.fn(
        "GitVcsDriver.createWorktree.checkOutUncheckedSubmodules",
      )(function* (repositoryPath) {
        if (!(yield* hasGitmodules(repositoryPath))) return;
        const listInput = {
          operation: "GitVcsDriver.createWorktree.listSubmodules",
          cwd: repositoryPath,
          // HEAD, not the working tree: sparse patterns can leave .gitmodules out.
          args: [
            "config",
            "-z",
            "--blob",
            "HEAD:.gitmodules",
            "--get-regexp",
            "^submodule\\..*\\.path$",
          ],
        };
        const listed = yield* executeGit(listInput.operation, listInput.cwd, listInput.args, {
          allowNonZeroExit: true,
        });
        // Exit 1 means no submodule declares a path.
        if (listed.exitCode !== 0 && listed.exitCode !== 1) {
          const reason = classifyGitFailure(listed.stderr);
          return yield* new GitCommandError({
            ...gitCommandContext(listInput),
            ...(reason === null ? {} : { reason }),
            detail: gitFailureDetail(reason),
            exitCode: listed.exitCode,
            stdoutLength: listed.stdout.length,
            stderrLength: listed.stderr.length,
          });
        }
        // Records are "submodule.<name>.path\n<path>".
        const declaredPaths = splitNullSeparatedPaths(
          listed.exitCode === 0 ? listed.stdout : "",
          false,
        ).flatMap((record) => {
          const newline = record.indexOf("\n");
          if (newline === -1) return [];
          // .gitmodules paths use "/"; keep only those that resolve strictly inside the repository.
          const declared = record.slice(newline + 1);
          const segments: string[] = [];
          for (const segment of declared.split("/")) {
            if (segment === "" || segment === ".") continue;
            if (segment !== "..") segments.push(segment);
            else if (segments.pop() === undefined) return [];
          }
          return declared.startsWith("/") || segments.length === 0 ? [] : [segments.join("/")];
        });
        // .gitmodules is only a declaration; a path that is not a gitlink in HEAD (the repository
        // itself, a folder, a symlink) would recurse into what is already being checked.
        const submodulePaths =
          declaredPaths.length === 0
            ? []
            : splitNullSeparatedPaths(
                yield* runGitStdout("GitVcsDriver.createWorktree.listGitlinks", repositoryPath, [
                  "--literal-pathspecs",
                  "ls-tree",
                  "-z",
                  "HEAD",
                  "--",
                  ...declaredPaths,
                ]),
                false,
              ).flatMap((entry) => {
                // Entries are "<mode> <type> <object>\t<path>".
                const tab = entry.indexOf("\t");
                const entryPath = entry.slice(tab + 1);
                return tab !== -1 &&
                  entry.startsWith("160000 ") &&
                  declaredPaths.includes(entryPath)
                  ? [entryPath]
                  : [];
              });
        const states = yield* Effect.forEach(submodulePaths, (submodulePath) => {
          const submoduleDir = path.join(repositoryPath, submodulePath);
          return fileSystem.exists(path.join(submoduleDir, ".git")).pipe(
            Effect.orElseSucceed(() => false),
            Effect.flatMap((cloned) =>
              cloned
                ? runGitStdout("GitVcsDriver.createWorktree.findSubmoduleIndex", submoduleDir, [
                    "rev-parse",
                    "--git-path",
                    "index",
                  ]).pipe(
                    Effect.flatMap((index) =>
                      fileSystem
                        .exists(path.resolve(submoduleDir, index.trim()))
                        .pipe(Effect.orElseSucceed(() => false)),
                    ),
                    Effect.map((hasIndex) => (hasIndex ? "checkedOut" : "unchecked")),
                  )
                : Effect.succeed("absent" as const),
            ),
            Effect.map((state) => ({ submodulePath, submoduleDir, state })),
          );
        });
        const uncheckedPaths = states
          .filter(({ state }) => state === "unchecked")
          .map(({ submodulePath }) => submodulePath);
        if (uncheckedPaths.length > 0) {
          yield* updateSubmodules(uncheckedPaths, repositoryPath);
        }
        if (submoduleMode.value === "recursive") {
          yield* Effect.forEach(
            states.filter(({ state }) => state === "checkedOut"),
            ({ submoduleDir }) => checkOutUncheckedSubmodules(submoduleDir),
            { discard: true },
          );
        }
      });
      // Registering submodule URLs writes the shared config; the clones that follow do not.
      yield* runGit(
        "GitVcsDriver.createWorktree.initSubmodules",
        worktreePath,
        ["submodule", "init"],
        { writesSharedConfig: true },
      ).pipe(
        Effect.andThen(checkOutUncheckedSubmodules(worktreePath)),
        Effect.andThen(updateSubmodules([])),
        Effect.matchEffect({
          onFailure: (cause) =>
            Effect.logWarning("worktree submodule checkout failed; submodules may be incomplete", {
              worktreePath,
              cause,
            }).pipe(
              Effect.andThen(
                checkOutUncheckedSubmodules(worktreePath).pipe(
                  Effect.catch((retryCause) =>
                    Effect.logWarning("could not check out the submodules that did clone", {
                      worktreePath,
                      cause: retryCause,
                    }),
                  ),
                ),
              ),
              Effect.andThen(
                progress?.onSubmodulesFinished
                  ? progress.onSubmodulesFinished({ ok: false, detail: cause.message })
                  : Effect.void,
              ),
              Effect.andThen(options?.failOnSubmoduleError ? Effect.fail(cause) : Effect.void),
            ),
          onSuccess: () =>
            progress?.onSubmodulesFinished
              ? progress.onSubmodulesFinished({ ok: true, detail: null })
              : Effect.void,
        }),
      );
    }
  });

  const createWorktree = Effect.fn("createWorktree")(function* (
    input: VcsCreateWorktreeInput,
    options: GitVcsDriver.CreateWorktreeOptions | undefined,
    resolveCommonDir: ReturnType<typeof readGitCommonDir>,
  ) {
    yield* refuseOptionLikeRefName("GitVcsDriver.createWorktree", input.cwd, input.refName);
    yield* refuseOptionLikeRefName("GitVcsDriver.createWorktree", input.cwd, input.newRefName);
    // Git reports the prefix from its physical cwd, so aliases and 8.3 names need no comparison.
    const prefix = yield* executeGit(
      "GitVcsDriver.createWorktree.checkRoot",
      input.cwd,
      ["rev-parse", "--show-prefix"],
      { timeoutMs: 5_000 },
    );
    // A tracked subfolder is a monorepo package; an untracked one only sits inside the repository.
    if (
      prefix.stdout.trim() !== "" &&
      (yield* executeGit(
        "GitVcsDriver.createWorktree.checkTracked",
        input.cwd,
        ["rev-parse", "--verify", "--quiet", "HEAD:./"],
        { timeoutMs: 5_000, allowNonZeroExit: true },
      )).exitCode !== 0
    ) {
      const repositoryRoot = yield* readWorktreeRoot(input.cwd);
      return yield* new GitCommandError({
        operation: "GitVcsDriver.createWorktree",
        command: "git worktree add",
        cwd: input.cwd,
        detail: `Cannot create a worktree from "${input.cwd}" because it is not tracked by the Git repository at "${repositoryRoot ?? "an ancestor folder"}" that contains it. Add the repository root as a project to create a worktree of that repository, or run git init in the project folder to give it its own repository.`,
      });
    }
    let targetBranch = input.newRefName ?? input.refName;
    // Resolve sub/.. before taking the basename.
    const repoName = path.basename(path.resolve(input.cwd));
    const parentDir =
      input.path == null
        ? resolveWorktreesDirectory(
            options?.worktreesDirectory ?? "",
            worktreesDir,
            path,
            yield* HostProcess.HomeDirectory,
          )
        : null;
    // Validate the automatic location before a branch exists, so a bad setting leaves nothing behind.
    if (input.path == null && parentDir === null) {
      return yield* new GitCommandError({
        operation: "GitVcsDriver.createWorktree",
        command: "git worktree add",
        cwd: input.cwd,
        detail: `The worktree location "${options?.worktreesDirectory}" must be an absolute folder on this machine, not a drive root. Change it in Settings → Worktrees.`,
      });
    }
    let newRefName = input.newRefName;
    // Read sparse patterns before the branch exists so a missing pattern file leaves nothing behind.
    // Older Git still creates worktrees normally, but cannot prove ownership for cancellation.
    const { pathCommonDir, sparsePatterns, addHelp } = yield* Effect.all(
      {
        // Only the automatic path hashes the common dir; the branch rename follows this round trip.
        pathCommonDir: input.path == null ? resolveCommonDir : Effect.succeed(null),
        sparsePatterns: readWorktreeSparsePatterns(input.cwd, input.refName),
        addHelp: newRefName
          ? executeGit(
              "GitVcsDriver.createWorktree.capabilities",
              input.cwd,
              ["worktree", "add", "-h"],
              { allowNonZeroExit: true },
            )
          : Effect.succeed(null),
      },
      { concurrency: "unbounded" },
    );

    const lockReason =
      addHelp && `${addHelp.stdout}\n${addHelp.stderr}`.includes("--reason")
        ? `t3-create-${yield* random.uuidV4()}`
        : undefined;

    const progress = options?.progress;
    const onCheckoutProgress = progress?.onCheckoutProgress;
    const checkoutProgressOptions: ExecuteGitOptions = onCheckoutProgress
      ? {
          // Git only prints checkout progress when stderr is a tty or the
          // delay elapsed. GIT_PROGRESS_DELAY=0 forces it through the pipe.
          env: { GIT_PROGRESS_DELAY: "0" },
          progress: {
            onStderrLine: (line) => {
              const parsed = parseGitCheckoutProgressLine(line);
              return parsed ? onCheckoutProgress(parsed) : Effect.void;
            },
          },
        }
      : {};

    // Both reads leave the repository alone, so they share one round trip before the checkout.
    const [configuredCheckoutWorkers, base] = yield* Effect.all(
      [
        readConfigValue(input.cwd, "checkout.workers"),
        input.newRefName && input.baseRefName
          ? resolveBranchBase(input.cwd, input.baseRefName)
          : Effect.succeed(null),
      ],
      { concurrency: "unbounded" },
    );
    const checkoutWorkers = configuredCheckoutWorkers ?? "0";
    const fastCheckout =
      checkoutCache !== undefined && options?.fastCheckout === true && sparsePatterns === null;
    const cacheGeneration = fastCheckout ? yield* checkoutCache.currentGeneration : 0;
    // Each is set inside the uninterruptible step it records: a pending cancel surfaces as it ends,
    // so the cleanup below never deletes a branch this call did not create.
    let createdBranch = false;
    let claimed = false;
    const onWorktreeClaimed = progress?.onWorktreeClaimed;
    // The fast checkout shares the repository's worktree registrations, so it needs the common dir.
    const commonDir = yield* resolveCommonDir;
    const lockBranch = options?.generatedBranchName?.branch ?? targetBranch;
    const worktreePath = yield* withWorktreeCreationLock(
      `${commonDir}\0${lockBranch}`,
      Effect.gen(function* () {
        if (newRefName) {
          // Kept apart from the checkout so the shared-config lock only covers the tracking write.
          yield* createBranchAt(
            "GitVcsDriver.createWorktree.createBranch",
            { cwd: input.cwd, branch: newRefName, startPoint: input.refName },
            "git branch failed",
          ).pipe(
            Effect.andThen(
              Effect.sync(() => {
                createdBranch = true;
              }),
            ),
            Effect.andThen(progress?.onBranchCreated?.() ?? Effect.void),
            Effect.uninterruptible,
          );
          if (options?.generatedBranchName) {
            const temporaryName = newRefName;
            targetBranch = yield* renameBranch({
              cwd: input.cwd,
              oldBranch: temporaryName,
              newBranch: options.generatedBranchName.branch,
              exactName: options.generatedBranchName.exactName,
            }).pipe(
              Effect.map((result) => result.branch),
              Effect.catchTags({
                GitCommandError: (cause) =>
                  Effect.logWarning("Worktree branch naming failed; keeping temporary name", {
                    cause,
                  }).pipe(Effect.as(temporaryName)),
              }),
            );
            newRefName = targetBranch;
          }
        }
        let worktreePath = input.path;
        if (worktreePath == null) {
          // Name the folder after the final branch, so a generated name is not hashed as the temporary one.
          const identity = `${pathCommonDir}\0${targetBranch}`;
          const hash = yield* digest.digest(Digest.sha256, new TextEncoder().encode(identity));
          // UTF-8 bytes bound UTF-16 length too, leaving room for files on Windows.
          let prefix = "";
          for (const character of targetBranch.replace(/\//g, "-")) {
            if (Buffer.byteLength(prefix + character) > 23) break;
            prefix += character;
          }
          const basePath = path.join(
            parentDir!,
            repoName,
            `${prefix}-${Hex.encode(hash).slice(0, 16)}`,
          );
          // The name is stable per branch, so a folder left by an earlier worktree must not block it.
          worktreePath = basePath;
          for (
            let suffix = 2;
            yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => false));
            suffix++
          ) {
            worktreePath = `${basePath}-${suffix}`;
          }
        }
        // Later steps run git inside the worktree, so resolve a relative path the way
        // worktree add does.
        worktreePath = path.resolve(input.cwd, worktreePath);
        const checkoutRef = newRefName ?? input.refName;
        const stockCheckout = executeGitWithStableDiagnostics(
          "GitVcsDriver.createWorktree",
          input.cwd,
          [
            "-c",
            `checkout.workers=${checkoutWorkers}`,
            "worktree",
            "add",
            ...(sparsePatterns === null ? [] : ["--no-checkout"]),
            ...(lockReason ? ["--lock", "--reason", lockReason] : []),
            "--",
            worktreePath,
            checkoutRef,
          ],
          {
            fallbackErrorDetail: "git worktree add failed",
            runsAgainAfter: STOPPED_AT_UNFINISHED_WORKTREE,
            // Large checkouts and post-checkout hooks can legitimately run for many
            // minutes; a fixed deadline kills them and leaves an orphaned worktree.
            timeoutMs: null,
            // Hooks and filter drivers may print without bound; only progress lines are read.
            appendTruncationMarker: true,
            keepLineCallbacksAfterTruncation: true,
            ...(sparsePatterns === null ? checkoutProgressOptions : {}),
          },
        );
        const sparseCheckout =
          sparsePatterns === null
            ? Effect.void
            : Effect.gen(function* () {
                // The first sparse-checkout in a repository enables extensions.worktreeConfig.
                yield* runGit(
                  "GitVcsDriver.createWorktree.sparseCheckout",
                  worktreePath,
                  ["sparse-checkout", "set", "--no-cone", "--stdin"],
                  { stdin: sparsePatterns, writesSharedConfig: true },
                );
                yield* executeGitWithStableDiagnostics(
                  "GitVcsDriver.createWorktree.checkout",
                  worktreePath,
                  ["-c", `checkout.workers=${checkoutWorkers}`, "checkout"],
                  {
                    fallbackErrorDetail: "git checkout failed",
                    timeoutMs: null,
                    appendTruncationMarker: true,
                    keepLineCallbacksAfterTruncation: true,
                    ...checkoutProgressOptions,
                  },
                );
              }).pipe(
                // A worktree without its files is no use. removeWorktree refuses a locked worktree,
                // so one that carries the lock reason is unlocked first.
                Effect.onError(() =>
                  (lockReason
                    ? releaseWorktreeRegistration(input.cwd, resolveCommonDir, lockReason, true)
                    : removeWorktree({ cwd: input.cwd, path: worktreePath, force: true })
                  ).pipe(Effect.ignore),
                ),
              );
        const checkout = fastCheckout
          ? checkoutCache
              .create({
                cwd: input.cwd,
                worktreePath,
                refName: checkoutRef,
                checkoutWorkers,
                lockReason,
              })
              .pipe(Effect.flatMap((cloned) => (cloned ? Effect.void : stockCheckout)))
          : stockCheckout;
        yield* (
          commonDir === null ? checkout : withGitWorktreeRegistrationLeases([commonDir], checkout)
        ).pipe(
          Effect.andThen(sparseCheckout),
          Effect.andThen(
            fastCheckout ? checkoutCache.schedule(worktreePath, cacheGeneration) : Effect.void,
          ),
          Effect.andThen(
            onWorktreeClaimed
              ? Effect.uninterruptible(
                  onWorktreeClaimed(worktreePath).pipe(
                    Effect.andThen(
                      Effect.sync(() => {
                        claimed = true;
                      }),
                    ),
                  ),
                )
              : Effect.void,
          ),
        );
        return worktreePath;
      }).pipe(
        Effect.onError((cause) =>
          newRefName && createdBranch && !claimed
            ? // A failed hook keeps its worktree, as Git does; only a cancel abandons it.
              (Cause.hasInterrupts(cause)
                ? lockReason
                  ? releaseWorktreeRegistration(input.cwd, resolveCommonDir, lockReason, true)
                  : Effect.void
                : Effect.void
              ).pipe(
                Effect.andThen(
                  deleteLocalBranch({ cwd: input.cwd, refName: newRefName, force: true }),
                ),
                Effect.catch((cause) =>
                  Effect.logWarning("could not clean up a failed worktree or its branch", {
                    cause,
                  }),
                ),
              )
            : Effect.void,
        ),
        Effect.onExit(() =>
          lockReason
            ? releaseWorktreeRegistration(input.cwd, resolveCommonDir, lockReason, false).pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("could not unlock a created worktree", { cause }),
                ),
              )
            : Effect.void,
        ),
      ),
    );

    // Record where the branch started, so cleanup can tell a branch with no commits of its own
    // from merged work. A rename moves the whole `branch.<name>.*` section, so it follows.
    if (newRefName) {
      const createdRefName = newRefName;
      yield* Effect.gen(function* () {
        const head = yield* runGitStdout("GitVcsDriver.createWorktree.startSha", worktreePath, [
          "rev-parse",
          "HEAD",
        ]);
        const writeStartSha = executeGitRetryingConfigLock(
          "GitVcsDriver.createWorktree.writeStartSha",
          input.cwd,
          ["config", worktreeStartShaConfigKey(createdRefName), trimAsciiWhitespace(head)],
          { writesSharedConfig: commonDir === null },
        );
        yield* commonDir === null
          ? writeStartSha
          : withSharedConfigDirectoryLock(commonDir, writeStartSha);
      }).pipe(
        Effect.catchTags({
          GitCommandError: () =>
            Effect.logWarning(
              "worktree start-sha configuration failed; cleanup falls back to the base tip",
            ),
        }),
      );
    }

    yield* updateWorktreeSubmodules(worktreePath, options);

    // Before the worktree is returned: a refresh holds index.lock, so running it in the
    // background would race the setup script's and the agent's own git commands.
    yield* refreshNewWorktreeIndex(
      worktreePath,
      options?.refreshIndexBeforeReturning === true,
    ).pipe(
      Effect.catch((cause) =>
        Effect.logWarning(
          "worktree index refresh failed; Git keeps re-reading its files until the index is rewritten",
          { worktreePath, cause },
        ),
      ),
    );

    if (newRefName && base) {
      const createdRefName = newRefName;
      yield* Effect.gen(function* () {
        yield* writeConfigValue({
          cwd: input.cwd,
          key: branchBaseConfigKey(createdRefName),
          value: base.branchName,
        });
        if (base.baseRef.startsWith("refs/remotes/")) {
          // The base key names a branch on the host; this one keeps the remote it came from.
          yield* writeConfigValue({
            cwd: input.cwd,
            key: `branch.${createdRefName}.t3-merge-base-ref`,
            value: base.baseRef,
          });
        }
      }).pipe(
        Effect.catchTags({
          GitCommandError: () =>
            Effect.logWarning("worktree base-ref configuration failed; using base-branch fallback"),
        }),
      );
    }

    return {
      worktree: {
        path: worktreePath,
        refName: targetBranch,
      },
    };
  });

  const fetchRefIntoBranch: GitVcsDriver.GitVcsDriver["Service"]["fetchRefIntoBranch"] = Effect.fn(
    "GitVcsDriver.fetchRefIntoBranch",
  )(function* (input) {
    const remoteName = input.remoteName ?? (yield* resolvePrimaryRemoteName(input.cwd));
    const fetchedRef = `refs/t3code/pr-head-fetch/${yield* random.uuidV4()}`;
    // Keep concurrent fetches off both the destination branch and the shared FETCH_HEAD.
    yield* Effect.gen(function* () {
      yield* executeGit(
        "GitVcsDriver.fetchRefIntoBranch",
        input.cwd,
        [
          "fetch",
          "--quiet",
          "--no-tags",
          "--no-write-fetch-head",
          "--",
          remoteName,
          `+${input.ref}:${fetchedRef}`,
        ],
        { fallbackErrorDetail: "git fetch ref into branch failed" },
      );
      yield* createBranch({ cwd: input.cwd, branch: input.branch, startPoint: fetchedRef });
    }).pipe(
      Effect.ensuring(
        executeGit("GitVcsDriver.fetchRefIntoBranch.cleanup", input.cwd, [
          "update-ref",
          "-d",
          fetchedRef,
        ]).pipe(Effect.ignoreCause({ log: true })),
      ),
    );
  });

  const resolveCommit: GitVcsDriver.GitVcsDriver["Service"]["resolveCommit"] = Effect.fn(
    "resolveCommit",
  )(function* (input) {
    const commitSha = yield* runGitStdout("GitVcsDriver.resolveCommit", input.cwd, [
      "rev-parse",
      "--verify",
      `${input.revision}^{commit}`,
    ]).pipe(Effect.map((stdout) => stdout.trim()));

    return { commitSha };
  });

  const fetchRefCommit: GitVcsDriver.GitVcsDriver["Service"]["fetchRefCommit"] = Effect.fn(
    "GitVcsDriver.fetchRefCommit",
  )(function* (input) {
    const remoteName = input.remoteName ?? (yield* resolvePrimaryRemoteName(input.cwd));
    // A private ref, not a branch (it may be checked out elsewhere) and not FETCH_HEAD (any
    // other fetch in this worktree can replace it before it is read).
    const fetchedRef = `refs/t3/fetch-ref/${yield* random.uuidV4()}`;
    const dropFetchedRef = executeGit(
      "GitVcsDriver.fetchRefCommit.dropRef",
      input.cwd,
      ["update-ref", "-d", fetchedRef],
      { allowNonZeroExit: true },
    ).pipe(Effect.ignore({ log: true }));
    return yield* Effect.gen(function* () {
      yield* executeGit(
        "GitVcsDriver.fetchRefCommit",
        input.cwd,
        [
          "fetch",
          "--quiet",
          "--no-tags",
          "--no-write-fetch-head",
          "--",
          remoteName,
          `+${input.ref}:${fetchedRef}`,
        ],
        {
          fallbackErrorDetail: "git fetch ref failed",
        },
      );
      return yield* resolveCommit({ cwd: input.cwd, revision: fetchedRef });
    }).pipe(Effect.ensuring(dropFetchedRef));
  });

  const refreshCheckedOutBranch: GitVcsDriver.GitVcsDriver["Service"]["refreshCheckedOutBranch"] =
    Effect.fn("refreshCheckedOutBranch")(function* (input) {
      const readHeadRef = executeGit(
        "GitVcsDriver.refreshCheckedOutBranch.headRef",
        input.cwd,
        ["symbolic-ref", "--quiet", "HEAD"],
        { timeoutMs: 5_000, allowNonZeroExit: true },
      ).pipe(Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() : null)));
      const { commitSha: headCommit } = yield* resolveCommit({ cwd: input.cwd, revision: "HEAD" });
      if (headCommit === input.targetCommit) {
        if (input.branch === undefined) return { headCommit, moved: false, onTarget: true };
        // Another branch can sit at the same commit, and a switch can land between reads, so
        // confirm the requested branch stays checked out while its own tip is at the target.
        const branchRef = `refs/heads/${input.branch}`;
        const onTarget =
          (yield* readHeadRef) === branchRef &&
          (yield* resolveCommit({ cwd: input.cwd, revision: branchRef })).commitSha ===
            input.targetCommit &&
          (yield* readHeadRef) === branchRef;
        return { headCommit, moved: false, onTarget };
      }

      const worktreeChanges = yield* runGitStdout(
        "GitVcsDriver.refreshCheckedOutBranch.status",
        input.cwd,
        [...WORKSPACE_GIT_HARDENED_CONFIG_ARGS, "status", "--porcelain"],
      );
      if (worktreeChanges.trim().length > 0) {
        return { headCommit, moved: false, onTarget: false };
      }

      const isAncestor = yield* executeGit(
        "GitVcsDriver.refreshCheckedOutBranch.isAncestor",
        input.cwd,
        ["merge-base", "--is-ancestor", headCommit, input.targetCommit],
        { allowNonZeroExit: true },
      ).pipe(Effect.map((result) => result.exitCode === 0));
      // Rewritten heads require reset; allow only clean checkouts still at the pre-fetch upstream commit.
      if (!isAncestor && headCommit !== input.resetWhenHeadCommit) {
        return { headCommit, moved: false, onTarget: false };
      }

      const lockFailed = (cause: unknown) =>
        new GitCommandError({
          operation: "GitVcsDriver.refreshCheckedOutBranch.lockIndex",
          command: "lock index",
          cwd: input.cwd,
          detail: "Git index is locked by another command.",
          cause,
        });
      // Git's relative paths use the physical cwd, even when the project uses a symlink.
      const physicalCwd = yield* fileSystem.realPath(input.cwd).pipe(Effect.mapError(lockFailed));
      const indexPath = path.resolve(
        physicalCwd,
        yield* runGitStdout("GitVcsDriver.refreshCheckedOutBranch.indexPath", input.cwd, [
          "rev-parse",
          "--git-path",
          "index",
        ]).pipe(Effect.map((stdout) => stdout.trim())),
      );
      const lockPath = `${indexPath}.lock`;
      let lockHeld = false;
      // Holding index.lock keeps git switch, merge and reset from starting, so HEAD names the same
      // branch from the check below until the index is committed; the move edits that locked index.
      return yield* Effect.gen(function* () {
        yield* Effect.try({
          try: () => {
            NodeFS.copyFileSync(indexPath, lockPath, NodeFS.constants.COPYFILE_EXCL);
            lockHeld = true;
            // A fresh index mtime would let git trust racily clean entries and overwrite an edit.
            const { atimeNs, mtimeNs } = NodeFS.statSync(indexPath, { bigint: true });
            const seconds = (ns: bigint) => Number(ns / 1000n) / 1e6;
            NodeFS.utimesSync(lockPath, seconds(atimeNs), seconds(mtimeNs));
          },
          catch: lockFailed,
        });
        const headRef = yield* readHeadRef;
        const { commitSha: lockedHead } = yield* resolveCommit({
          cwd: input.cwd,
          revision: "HEAD",
        });
        if (
          lockedHead !== headCommit ||
          (input.branch !== undefined && headRef !== `refs/heads/${input.branch}`)
        ) {
          return { headCommit: lockedHead, moved: false, onTarget: false };
        }

        // A merge of identical trees can leave MERGE_HEAD even with a clean index.
        const mergeHeadPath = yield* runGitStdout(
          "GitVcsDriver.refreshCheckedOutBranch.mergeHead",
          input.cwd,
          ["rev-parse", "--git-path", "MERGE_HEAD"],
        );
        if (
          yield* fileSystem.exists(path.resolve(physicalCwd, mergeHeadPath.trim())).pipe(
            Effect.mapError(
              (cause) =>
                new GitCommandError({
                  operation: "GitVcsDriver.refreshCheckedOutBranch.mergeHead",
                  command: "check MERGE_HEAD",
                  cwd: input.cwd,
                  detail: "Could not check whether a merge is in progress.",
                  cause,
                }),
            ),
          )
        ) {
          return { headCommit, moved: false, onTarget: false };
        }
        const cherryPickHead = yield* runGitStdout(
          "GitVcsDriver.refreshCheckedOutBranch.cherryPickHead",
          input.cwd,
          [
            "-c",
            "core.warnAmbiguousRefs=false",
            "rev-parse",
            "--verify",
            "--quiet",
            "--symbolic-full-name",
            "CHERRY_PICK_HEAD",
          ],
          true,
        );
        if (cherryPickHead.trim() === "CHERRY_PICK_HEAD") {
          return { headCommit, moved: false, onTarget: false };
        }

        if (!isAncestor) {
          // Retain the reset-away commit; rewritten remote heads no longer provide a path back.
          yield* executeGit(
            "GitVcsDriver.refreshCheckedOutBranch.keepPrevious",
            input.cwd,
            ["update-ref", "refs/t3code/pre-refresh", headCommit],
            { fallbackErrorDetail: "git failed to record the previous checkout commit" },
          );
        }

        const moveOptions = {
          env: { GIT_INDEX_FILE: lockPath },
          // Filters and hooks can keep running after they have updated the checkout.
          timeoutMs: null,
          appendTruncationMarker: true,
        };
        const checkout = (from: string, to: string) =>
          executeGit(
            "GitVcsDriver.refreshCheckedOutBranch.move",
            input.cwd,
            // A two-way merge refuses to overwrite edits racing our cleanliness check.
            ["read-tree", "-m", "-u", from, to],
            {
              ...moveOptions,
              fallbackErrorDetail: "git failed to move the checkout onto the pull request head",
            },
          );
        const commitAfterMove = resolveCommit({
          cwd: input.cwd,
          revision: headRef ?? "HEAD",
        }).pipe(
          Effect.map(({ commitSha }) => commitSha),
          Effect.orElseSucceed(() => null),
        );
        const reconcileMoveFailure = Effect.fnUntraced(function* (error: GitCommandError) {
          const actual = yield* commitAfterMove;
          // A process or output error may arrive after Git committed the reference.
          if (actual === input.targetCommit) return;
          yield* checkout(input.targetCommit, headCommit).pipe(Effect.ignore);
          return yield* error;
        });
        // Uninterruptible so a cancelled refresh cannot leave the files, branch and index apart.
        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            if (isAncestor) {
              // Use Git's merge policy and hooks on the copy while normal checkouts stay locked out.
              yield* executeGit(
                "GitVcsDriver.refreshCheckedOutBranch.fastForward",
                input.cwd,
                ["merge", "--ff-only", "--no-squash", "--no-overwrite-ignore", input.targetCommit],
                {
                  ...moveOptions,
                  fallbackErrorDetail: "git failed to move the checkout onto the pull request head",
                },
              ).pipe(Effect.catch(reconcileMoveFailure));
            } else {
              yield* checkout(headCommit, input.targetCommit);
              // Apply the branch CAS and its rollback point in one ref transaction.
              yield* executeGit(
                "GitVcsDriver.refreshCheckedOutBranch.moveRef",
                input.cwd,
                ["update-ref", "-m", `refresh: moving to ${input.targetCommit}`, "--stdin", "-z"],
                {
                  // Reference hooks must see the new index and may keep running after the ref is written.
                  ...moveOptions,
                  stdin: [
                    "option no-deref",
                    `update ${headRef ?? "HEAD"}`,
                    input.targetCommit,
                    headCommit,
                    "option no-deref",
                    "update ORIG_HEAD",
                    headCommit,
                    "",
                    "",
                  ].join("\0"),
                  fallbackErrorDetail: "git failed to move the branch onto the pull request head",
                },
              ).pipe(Effect.catch(reconcileMoveFailure));
            }
            yield* Effect.try({
              try: () => {
                NodeFS.renameSync(lockPath, indexPath);
                lockHeld = false;
              },
              catch: lockFailed,
            });
          }),
        );
        return { headCommit: input.targetCommit, moved: true, onTarget: true };
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (lockHeld) NodeFS.rmSync(lockPath, { force: true });
          }),
        ),
      );
    });

  const fetchWorktreeBaseWithRecovery = Effect.fn("GitVcsDriver.fetchWorktreeBaseWithRecovery")(
    function* (
      input: GitVcsDriver.GitFetchRemoteInput & { refName: string },
      args: readonly string[],
      onProgress: ((progress: WorktreeFetchProgress) => Effect.Effect<void>) | undefined,
    ) {
      const startedAt = yield* Clock.currentTimeMillis;
      let retryReason: WorktreeFetchProgress["retryReason"] = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        yield* (
          onProgress?.({ remoteRefName: input.refName, attempt, maxAttempts: 3, retryReason }) ??
          Effect.void
        );
        if (attempt > 1)
          yield* Effect.sleep(
            (attempt === 2 ? 1_000 : 3_000) + (yield* Random.nextIntBetween(0, 250)),
          );
        const progress = yield* Queue.make<void>({ capacity: 1, strategy: "sliding" });
        let lastProgress = "";
        const result = yield* Effect.raceFirst(
          executeGitWithStableDiagnostics("GitVcsDriver.fetchRemote", input.cwd, args, {
            env: {
              ...STATUS_UPSTREAM_REFRESH_ENV,
              GIT_HTTP_LOW_SPEED_LIMIT: "1",
              GIT_HTTP_LOW_SPEED_TIME: "30",
            },
            timeoutMs: null,
            allowNonZeroExit: true,
            appendTruncationMarker: true,
            keepLineCallbacksAfterTruncation: true,
            progress: {
              // Progress chunks share the enclosing fetch span.
              onStderrLine: Effect.fnUntraced(function* (line: string) {
                // Only changing object counts or received bytes reset the stall deadline, not remote chatter.
                const match =
                  /^(?:remote: )?((?:Enumerating|Counting|Compressing|Receiving|Resolving|Updating) (?:objects|deltas|files)):.*?(\d+)(?:% \((\d+)\/\d+\))?(?:, ([\d.]+ \w+i?B))?/.exec(
                    line.trim(),
                  );
                if (!match) return;
                const current = `${match[1]}:${match[3] ?? match[2]}:${match[4] ?? ""}`;
                if (current === lastProgress) return;
                lastProgress = current;
                yield* Queue.offer(progress, undefined);
              }),
            },
          }),
          Effect.suspend(() =>
            Queue.take(progress).pipe(
              Effect.timeoutOrElse({
                duration: attempt === 1 && lastProgress === "" ? "10 seconds" : "30 seconds",
                orElse: () => Effect.fail(new FetchIdleTimeout()),
              }),
            ),
          ).pipe(Effect.forever),
        ).pipe(
          Effect.map((result) => ({
            result,
            reason: result.exitCode === 0 ? null : fetchRetryReason(result.stderr),
          })),
          Effect.catchTags({
            FetchIdleTimeout: () => Effect.succeed({ result: null, reason: "timeout" as const }),
          }),
        );
        yield* addCurrentSpanEvent("git.fetch.attempt", {
          attempt,
          category: result.result?.exitCode === 0 ? "success" : (result.reason ?? "permanent"),
          elapsedMs: (yield* Clock.currentTimeMillis) - startedAt,
        });
        if (result.result?.exitCode === 0 || result.reason === null || attempt === 3) {
          if (result.result !== null) return result.result;
          return yield* new GitCommandError({
            ...gitCommandContext({ operation: "GitVcsDriver.fetchRemote", cwd: input.cwd, args }),
            detail:
              "Git stopped receiving data from the remote. Check the server's network connection, then retry.",
          });
        }
        retryReason = result.reason;
      }
      return yield* Effect.die("Unreachable fetch attempt");
    },
    (effect, input) =>
      effect.pipe(
        Effect.timeoutOrElse({
          duration: FETCH_REMOTE_TIMEOUT_MS,
          orElse: () =>
            Effect.fail(
              new GitCommandError({
                ...gitCommandContext({
                  operation: "GitVcsDriver.fetchRemote",
                  cwd: input.cwd,
                  args: ["fetch"],
                }),
                detail:
                  "Git fetch exceeded its five-minute recovery limit. Check the server's network connection, then retry.",
              }),
            ),
        }),
      ),
  );

  const fetchRemote = Effect.fn("fetchRemote")(function* (
    input: GitVcsDriver.GitFetchRemoteInput,
    recovery?: {
      onProgress: ((progress: WorktreeFetchProgress) => Effect.Effect<void>) | undefined;
    },
  ) {
    const args = ["fetch", "--quiet", "--", input.remoteName];
    const options = {
      env: STATUS_UPSTREAM_REFRESH_ENV,
      fallbackErrorDetail: `git fetch ${input.remoteName} failed`,
      timeoutMs: FETCH_REMOTE_TIMEOUT_MS,
    };
    // Another fetch in the same repository, such as the background status
    // poll, can win the race for a remote-tracking ref. The loser fails, but
    // the ref is free again by the time a rerun needs it, so retry once.
    const runFetch = (fetchArgs: readonly string[]) => {
      if (recovery && input.refName !== undefined)
        return fetchWorktreeBaseWithRecovery(
          { ...input, refName: input.refName },
          fetchArgs.map((arg) => (arg === "--quiet" ? "--progress" : arg)),
          recovery.onProgress,
        );
      const run = executeGitWithStableDiagnostics(
        "GitVcsDriver.fetchRemote",
        input.cwd,
        fetchArgs,
        {
          ...options,
          allowNonZeroExit: true,
        },
      );
      return run.pipe(
        Effect.filterOrElse(
          (result) => !(result.exitCode !== 0 && isRefLockFailure(result.stderr)),
          (_result) => run,
        ),
      );
    };
    const fetchAll = runFetch(args).pipe(
      Effect.flatMap((result) =>
        result.exitCode === 0
          ? Effect.void
          : Effect.fail(
              new GitCommandError({
                ...gitCommandContext({
                  operation: "GitVcsDriver.fetchRemote",
                  cwd: input.cwd,
                  args,
                }),
                detail: fetchFailureDetail(result.stderr) ?? options.fallbackErrorDetail,
                ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
                stdoutLength: result.stdout.length,
                stderrLength: result.stderr.length,
              }),
            ),
      ),
    );
    if (input.refName === undefined) {
      yield* fetchAll;
      yield* resolveGitCommonDir(input.cwd).pipe(
        Effect.flatMap((gitCommonDir) => refreshRemoteHead(gitCommonDir, input.remoteName)),
        Effect.ignore,
      );
      return true;
    }
    const branch =
      parseRemoteRefWithRemoteNames(input.refName, [input.remoteName])?.branchName ?? input.refName;
    const scopedArgs = [
      "fetch",
      "--quiet",
      "--no-tags",
      "--no-write-fetch-head",
      "--",
      input.remoteName,
      `+refs/heads/${branch}:refs/remotes/${input.remoteName}/${branch}`,
    ];
    const result = yield* runFetch(scopedArgs);
    if (result.exitCode === 0) return true;
    if (
      result.stderr.split(/\r?\n/).includes(`fatal: couldn't find remote ref refs/heads/${branch}`)
    ) {
      return false;
    }
    return yield* new GitCommandError({
      ...gitCommandContext({
        operation: "GitVcsDriver.fetchRemote",
        cwd: input.cwd,
        args: scopedArgs,
      }),
      detail: fetchFailureDetail(result.stderr) ?? options.fallbackErrorDetail,
      ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
      stdoutLength: result.stdout.length,
      stderrLength: result.stderr.length,
    });
  });

  const fetchWorktreeBaseRemote = Effect.fn("fetchWorktreeBaseRemote")(function* (
    input: GitVcsDriver.GitFetchRemoteInput & {
      readonly branchName: string;
      readonly onProgress: ((progress: WorktreeFetchProgress) => Effect.Effect<void>) | undefined;
    },
  ) {
    const gitCommonDir = yield* resolveGitCommonDir(input.cwd);
    const key = `${gitCommonDir}\0${input.remoteName}\0${input.branchName}`;
    const listener = (progress: WorktreeFetchProgress) =>
      input.onProgress?.(progress) ?? Effect.void;
    return yield* Effect.acquireUseRelease(
      Effect.gen(function* () {
        let fetch = worktreeBaseFetches.get(key);
        if (fetch === undefined) {
          const progressListeners = new Set<
            (progress: WorktreeFetchProgress) => Effect.Effect<void>
          >();
          const progress: WorktreeBaseFetch["progress"] = {};
          const fiber = yield* fetchRemote(input, {
            onProgress: (value) =>
              Effect.suspend(() => {
                progress.latest = value;
                return Effect.forEach([...progressListeners], (notify) => notify(value), {
                  discard: true,
                });
              }),
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (worktreeBaseFetches.get(key)?.progress === progress)
                  worktreeBaseFetches.delete(key);
              }),
            ),
            Effect.forkIn(serviceScope, { startImmediately: false, uninterruptible: false }),
          );
          fetch = { fiber, progressListeners, progress, waiters: 0 };
          worktreeBaseFetches.set(key, fetch);
        }
        fetch.waiters++;
        if (input.onProgress) fetch.progressListeners.add(listener);
        return fetch;
      }),
      (fetch) =>
        (fetch.progress.latest ? listener(fetch.progress.latest) : Effect.void).pipe(
          Effect.andThen(Fiber.join(fetch.fiber)),
        ),
      (fetch) =>
        Effect.suspend(() => {
          fetch.progressListeners.delete(listener);
          if (--fetch.waiters > 0 || worktreeBaseFetches.get(key) !== fetch) return Effect.void;
          worktreeBaseFetches.delete(key);
          return Fiber.interrupt(fetch.fiber);
        }),
    );
  });

  const resolveRemoteTrackingCommit: GitVcsDriver.GitVcsDriver["Service"]["resolveRemoteTrackingCommit"] =
    Effect.fn("resolveRemoteTrackingCommit")(function* (input) {
      const remoteNames = yield* listRemoteNames(input.cwd);
      const parsedRemoteRef = parseRemoteRefWithRemoteNames(
        input.refName,
        remoteNames.toSorted((left, right) => right.length - left.length),
      );
      const remoteRefName =
        parsedRemoteRef?.remoteRef ?? `${input.fallbackRemoteName}/${input.refName}`;
      const commitSha = yield* runGitStdout("GitVcsDriver.resolveRemoteTrackingCommit", input.cwd, [
        "rev-parse",
        "--verify",
        `refs/remotes/${remoteRefName}^{commit}`,
      ]).pipe(Effect.map((stdout) => stdout.trim()));

      return { commitSha, remoteRefName };
    });

  const resolveWorktreeBaseRemote: GitVcsDriver.GitVcsDriver["Service"]["resolveWorktreeBaseRemote"] =
    Effect.fn("resolveWorktreeBaseRemote")(function* (input) {
      const refName = input.refName.startsWith("refs/heads/")
        ? input.refName.slice("refs/heads/".length)
        : input.refName;
      const remoteNames = (yield* listRemoteNames(input.cwd)).toSorted(
        (left, right) => right.length - left.length,
      );
      // Upstream atoms read config even before the tracking ref has been fetched.
      // Match the exact local ref: for-each-ref also returns its descendants.
      const localBranch = yield* runGitStdout("GitVcsDriver.resolveWorktreeBaseRemote", input.cwd, [
        "for-each-ref",
        "--format=%(refname)\t%(upstream:remotename)\t%(upstream:remoteref)",
        `refs/heads/${refName}`,
      ]).pipe(
        Effect.map((stdout) =>
          stdout
            .split("\n")
            .map((line) => line.split("\t"))
            .find(([localRefName]) => localRefName === `refs/heads/${refName}`),
        ),
      );
      let target: { remoteName: string; branchName: string } | null;
      if (localBranch) {
        // A remote of "." tracks another local branch; it is not a remote name.
        const [, remoteName = "", merge = ""] = localBranch;
        target =
          remoteNames.includes(remoteName) && merge.startsWith("refs/heads/")
            ? { remoteName, branchName: merge.slice("refs/heads/".length) }
            : null;
      } else {
        target = parseRemoteRefWithRemoteNames(refName, remoteNames);
      }
      const { remoteName, branchName } = target ?? {
        remoteName: "origin",
        branchName: refName,
      };
      // `<remote>/HEAD` is the remote's default-branch pointer, not a branch it can serve, and
      // a revision expression such as `HEAD~1`, `@{-1}` or `:/text` is no branch name at all.
      return remoteNames.includes(remoteName) &&
        branchName !== "HEAD" &&
        !branchName.startsWith("-") &&
        !/[\x00-\x20\x7f~^:?*[\\]|\.\.|@\{/.test(branchName)
        ? { remoteName, branchName }
        : null;
    });

  const fetchWorktreeBaseCommit: GitVcsDriver.GitVcsDriver["Service"]["fetchWorktreeBaseCommit"] =
    Effect.fn("fetchWorktreeBaseCommit")(function* (input) {
      const target = input.remote ?? (yield* resolveWorktreeBaseRemote(input));
      if (target === null) return null;
      const { remoteName, branchName } = target;
      const remoteRefName = `${remoteName}/${branchName}`;
      // A missing remote branch can leave a stale tracking ref; never resolve it.
      if (
        !(yield* fetchWorktreeBaseRemote({
          cwd: input.cwd,
          remoteName,
          refName: remoteRefName,
          branchName,
          onProgress: input.onProgress,
        }))
      ) {
        return yield* new GitCommandError({
          ...gitCommandContext({
            operation: "GitVcsDriver.fetchWorktreeBaseCommit",
            cwd: input.cwd,
            args: ["fetch"],
          }),
          reason: "ref_not_found",
          detail:
            "The selected remote base branch no longer exists. Select another base branch or turn off Start from remote to use a local branch.",
        });
      }
      const resolved = yield* executeGit(
        "GitVcsDriver.fetchWorktreeBaseCommit",
        input.cwd,
        ["rev-parse", "--verify", "--quiet", `refs/remotes/${remoteRefName}^{commit}`],
        { allowNonZeroExit: true },
      );
      return resolved.exitCode === 0 ? { commitSha: resolved.stdout.trim(), remoteRefName } : null;
    });

  const fetchRemoteBranch: GitVcsDriver.GitVcsDriver["Service"]["fetchRemoteBranch"] = Effect.fn(
    "fetchRemoteBranch",
  )(function* (input) {
    yield* runGit("GitVcsDriver.fetchRemoteBranch.fetch", input.cwd, [
      "fetch",
      "--quiet",
      "--no-tags",
      "--",
      input.remoteName,
      `+refs/heads/${input.remoteBranch}:refs/remotes/${input.remoteName}/${input.remoteBranch}`,
    ]);

    const localBranchAlreadyExists = yield* branchExists(input.cwd, input.localBranch);
    const targetRef = `${input.remoteName}/${input.remoteBranch}`;
    if (!localBranchAlreadyExists) {
      return yield* createBranchAt(
        "GitVcsDriver.fetchRemoteBranch.materialize",
        { cwd: input.cwd, branch: input.localBranch, startPoint: targetRef },
        "git branch create failed",
      );
    }
    yield* runGit(
      "GitVcsDriver.fetchRemoteBranch.materialize",
      input.cwd,
      ["branch", "--force", "--", input.localBranch, targetRef],
      { writesSharedConfig: true },
    );
  });

  const fetchRemoteTrackingBranch: GitVcsDriver.GitVcsDriver["Service"]["fetchRemoteTrackingBranch"] =
    Effect.fn("fetchRemoteTrackingBranch")(function* (input) {
      // Storage cleanup runs this every sweep, and a killed fetch strands a `tmp_pack_*`.
      const args = [
        "fetch",
        "--quiet",
        "--no-tags",
        "--",
        input.remoteName,
        `+refs/heads/${input.remoteBranch}:refs/remotes/${input.remoteName}/${input.remoteBranch}`,
      ];
      const result = yield* executeGitWithStableDiagnostics(
        "GitVcsDriver.fetchRemoteTrackingBranch",
        input.cwd,
        args,
        { timeoutMs: FETCH_REMOTE_TIMEOUT_MS, allowNonZeroExit: true },
      );
      if (result.exitCode === 0) return;
      const reason = classifyGitFailure(result.stderr);
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.fetchRemoteTrackingBranch",
          cwd: input.cwd,
          args,
        }),
        ...(reason === null ? {} : { reason }),
        detail: fetchFailureDetail(result.stderr) ?? gitFailureDetail(reason),
        ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
        stdoutLength: result.stdout.length,
        stderrLength: result.stderr.length,
      });
    });

  const setBranchUpstream: GitVcsDriver.GitVcsDriver["Service"]["setBranchUpstream"] = Effect.fn(
    "setBranchUpstream",
  )(
    function* (input) {
      const args = [
        "branch",
        "--set-upstream-to",
        `refs/remotes/${input.remoteName}/${input.remoteBranch}`,
        "--",
        input.branch,
      ];
      const result = yield* executeGitWithStableDiagnostics(
        "GitVcsDriver.setBranchUpstream",
        input.cwd,
        args,
        { allowNonZeroExit: true },
      );
      if (result.exitCode === 0) return;
      // Git requires a configured fetch mapping even when the tracking ref already exists. The
      // mapping is a glob because an exact source fails every later fetch once the branch is deleted.
      if (
        /^fatal: cannot set up tracking information; starting point '.+' is not a branch$/m.test(
          result.stderr,
        )
      ) {
        yield* executeGitRetryingConfigLock(
          "GitVcsDriver.setBranchUpstream.addFetchMapping",
          input.cwd,
          [
            "config",
            "--add",
            `remote.${input.remoteName}.fetch`,
            `+refs/heads/${input.remoteBranch}*:refs/remotes/${input.remoteName}/${input.remoteBranch}*`,
          ],
        );
      }
      yield* executeGitRetryingConfigLock("GitVcsDriver.setBranchUpstream", input.cwd, args);
    },
    // Keep mapping detection and both writes under the same lock across sibling worktrees.
    (effect, input) => withSharedConfigLock(input.cwd, effect),
  );

  /**
   * Unlinks links under `target` without following them and removes the
   * directories that leaves empty. Returns false when anything else remains.
   */
  // Recursive filesystem traversal can visit many entries; removeWorktree owns the operation span.
  const removeLeftoverLinks = Effect.fnUntraced(function* (
    target: string,
  ): Effect.fn.Return<boolean, PlatformError.PlatformError | RemoveEmptyDirectoryError> {
    if (Option.isSome(yield* fileSystem.readLink(target).pipe(Effect.option))) {
      yield* fileSystem.remove(target);
      return true;
    }
    if ((yield* fileSystem.stat(target)).type !== "Directory") return false;
    let empty = true;
    for (const name of yield* fileSystem.readDirectory(target)) {
      if (!(yield* removeLeftoverLinks(path.join(target, name)))) empty = false;
    }
    // Only an empty directory goes, so files written since the listing stay.
    return empty && (yield* removeEmptyDirectory(target));
  });

  const worktreeRefreshKey = (worktreePath: string) =>
    fileSystem.realPath(worktreePath).pipe(Effect.orElseSucceed(() => path.resolve(worktreePath)));

  const stopWorktreeIndexRefresh = (worktreePath: string) =>
    worktreeRefreshKey(worktreePath).pipe(
      Effect.flatMap((key) => FiberMap.remove(indexRefreshes, key)),
    );

  const removeWorktree: GitVcsDriver.GitVcsDriver["Service"]["removeWorktree"] = Effect.fn(
    "removeWorktree",
  )(function* (input) {
    // Git also matches a worktree by its short name, which can name a different
    // folder than this path. Use one absolute path for Git and leftover cleanup.
    const target = path.resolve(input.cwd, input.path);
    const result = yield* removeLinkedWorktree({
      operation: "GitVcsDriver.removeWorktree",
      cwd: input.cwd,
      worktreePath: target,
      stopWorktreeIndexRefresh,
      force: input.force === true,
      allowUntracked: input.allowUntracked === true,
      execute,
      run: (args, cwd) =>
        executeGitWithStableDiagnostics("GitVcsDriver.removeWorktree", cwd, args, {
          timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS,
          allowNonZeroExit: true,
          appendTruncationMarker: true,
        }).pipe(Effect.map((result) => ({ ...result, args }))),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, commandSpawner),
    );
    if (result.exitCode === 0) {
      // Cleanup cannot assume that Git removed every link.
      // Log leftover cleanup failures: Git already unregistered the worktree, so removal cannot be retried.
      if (yield* fileSystem.exists(target).pipe(Effect.orElseSucceed(() => false))) {
        const removed = yield* removeLeftoverLinks(target).pipe(
          Effect.catch((error) =>
            Effect.logWarning("GitVcsDriver.removeWorktree: failed to delete leftover links", {
              path: target,
              error,
            }).pipe(Effect.as(true)),
          ),
        );
        if (!removed) {
          yield* Effect.logWarning(
            "GitVcsDriver.removeWorktree: kept files written after git removed the worktree",
            { path: target },
          );
        }
      }
      return;
    }
    // Threads share paths and outside Git can remove worktrees; already-gone removals are no-ops.
    const alreadyGone =
      isMissingWorktreeStderr(result.stderr) &&
      !(yield* fileSystem.exists(target).pipe(Effect.orElseSucceed(() => false)));
    if (alreadyGone) {
      yield* pruneWorktrees({ cwd: input.cwd });
      return;
    }
    yield* Effect.logWarning(
      `GitVcsDriver.removeWorktree: git worktree remove exited with code ${result.exitCode} for ${input.path} (stderr length ${result.stderr.length}).`,
    );
    return yield* new GitCommandError({
      ...gitCommandContext({
        operation: "GitVcsDriver.removeWorktree",
        cwd: input.cwd,
        args: result.args,
      }),
      detail: "git worktree remove failed",
      ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
      stdoutLength: result.stdout.length,
      stderrLength: result.stderr.length,
    });
  });

  const pruneWorktrees: GitVcsDriver.GitVcsDriver["Service"]["pruneWorktrees"] = Effect.fn(
    "pruneWorktrees",
  )(function* (input) {
    yield* executeGit("GitVcsDriver.pruneWorktrees", input.cwd, ["worktree", "prune"], {
      timeoutMs: 15_000,
      fallbackErrorDetail: "git worktree prune failed",
    });
  });

  const deleteLocalBranch: GitVcsDriver.GitVcsDriver["Service"]["deleteLocalBranch"] = Effect.fn(
    "deleteLocalBranch",
  )(function* (input) {
    if (input.expectedHeadSha !== undefined) {
      const worktrees = yield* executeWorktreeList("GitVcsDriver.deleteLocalBranch", input.cwd, []);
      if (
        worktrees.stdoutTruncated ||
        parseWorktreeBranchPaths(worktrees.stdout).has(input.refName)
      ) {
        return yield* new GitCommandError({
          operation: "GitVcsDriver.deleteLocalBranch",
          command: "git branch delete",
          cwd: input.cwd,
          detail: "The branch is checked out or its checkout ownership could not be verified.",
        });
      }
      // The merge proof names one commit; preserve a branch moved during cleanup.
      yield* executeGit(
        "GitVcsDriver.deleteLocalBranch",
        input.cwd,
        ["update-ref", "-d", `refs/heads/${input.refName}`, input.expectedHeadSha],
        { timeoutMs: 10_000, fallbackErrorDetail: "git branch delete failed" },
      );
      yield* executeGit(
        "GitVcsDriver.deleteLocalBranch.config",
        input.cwd,
        ["config", "--remove-section", `branch.${input.refName}`],
        { timeoutMs: 10_000, allowNonZeroExit: true, writesSharedConfig: true },
      );
      return;
    }
    yield* executeGit(
      "GitVcsDriver.deleteLocalBranch",
      input.cwd,
      ["branch", input.force === true ? "-D" : "-d", "--", input.refName],
      {
        timeoutMs: 10_000,
        fallbackErrorDetail: "git branch delete failed",
        // Under contention Git deletes the ref but keeps its config section.
        writesSharedConfig: true,
      },
    );
  });

  const renameBranch: GitVcsDriver.GitVcsDriver["Service"]["renameBranch"] = Effect.fn(
    "renameBranch",
  )(function* (input) {
    if (input.oldBranch === input.newBranch) {
      return { branch: input.newBranch };
    }
    // Parallel launches often generate the same name; picking it under the lock that serializes
    // the renames keeps a second launch from choosing a name the first is about to take.
    return yield* withSharedConfigLock(
      input.cwd,
      Effect.gen(function* () {
        const targetBranch = input.exactName
          ? input.newBranch
          : yield* resolveAvailableBranchName(input.cwd, input.newBranch);

        yield* executeGit(
          "GitVcsDriver.renameBranch",
          input.cwd,
          ["branch", "-m", "--", input.oldBranch, targetBranch],
          {
            timeoutMs: 10_000,
            fallbackErrorDetail: "git branch rename failed",
          },
        ).pipe(
          // Git exits non-zero after moving the ref when it cannot rewrite the locked config.
          Effect.catch((error) =>
            Effect.all(
              [branchExists(input.cwd, input.oldBranch), branchExists(input.cwd, targetBranch)],
              { concurrency: "unbounded" },
            ).pipe(
              Effect.orElseSucceed(() => [true, false] as const),
              Effect.flatMap(([oldExists, newExists]) =>
                !oldExists && newExists
                  ? Effect.logWarning(
                      "GitVcsDriver.renameBranch: renamed the branch but could not move its config entries",
                    )
                  : Effect.fail(error),
              ),
            ),
          ),
        );

        return { branch: targetBranch };
      }),
    );
  });

  const switchRef: GitVcsDriver.GitVcsDriver["Service"]["switchRef"] = Effect.fn("switchRef")(
    function* (input) {
      const [localInputExists, remoteExists] = yield* Effect.all(
        [
          executeGit(
            "GitVcsDriver.switchRef.localInputExists",
            input.cwd,
            ["show-ref", "--verify", "--quiet", `refs/heads/${input.refName}`],
            {
              timeoutMs: 5_000,
              allowNonZeroExit: true,
            },
          ).pipe(Effect.map((result) => result.exitCode === 0)),
          executeGit(
            "GitVcsDriver.switchRef.remoteExists",
            input.cwd,
            ["show-ref", "--verify", "--quiet", `refs/remotes/${input.refName}`],
            {
              timeoutMs: 5_000,
              allowNonZeroExit: true,
            },
          ).pipe(Effect.map((result) => result.exitCode === 0)),
        ],
        { concurrency: "unbounded" },
      );

      const localTrackingBranch =
        remoteExists && !localInputExists
          ? yield* executeGit(
              "GitVcsDriver.switchRef.localTrackingBranch",
              input.cwd,
              // `:short` prefixes a name a tag shares with `heads/`, so names are unambiguous here.
              ["for-each-ref", "--format=%(refname:lstrip=2)\t%(upstream)", "refs/heads"],
              {
                timeoutMs: 5_000,
                allowNonZeroExit: true,
              },
            ).pipe(
              Effect.map((result) =>
                result.exitCode === 0
                  ? parseTrackingBranchByUpstreamRef(result.stdout, `refs/remotes/${input.refName}`)
                  : null,
              ),
            )
          : null;

      const localTrackedBranchCandidate =
        remoteExists && !localInputExists && !localTrackingBranch
          ? yield* executeGit("GitVcsDriver.switchRef.remoteNames", input.cwd, ["remote"], {
              timeoutMs: 5_000,
              allowNonZeroExit: true,
            }).pipe(
              Effect.map((result) => {
                const remoteNames = result.exitCode === 0 ? parseRemoteNames(result.stdout) : [];
                return (
                  parseRemoteRefWithRemoteNames(input.refName, remoteNames)?.branchName ??
                  deriveLocalBranchNameFromRemoteRef(input.refName)
                );
              }),
            )
          : null;
      const localTrackedBranchTargetExists =
        localTrackedBranchCandidate !== null
          ? yield* executeGit(
              "GitVcsDriver.switchRef.localTrackedBranchTargetExists",
              input.cwd,
              ["show-ref", "--verify", "--quiet", `refs/heads/${localTrackedBranchCandidate}`],
              {
                timeoutMs: 5_000,
                allowNonZeroExit: true,
              },
            ).pipe(Effect.map((result) => result.exitCode === 0))
          : false;

      const newTrackingBranch =
        localTrackedBranchCandidate !== null && !localTrackedBranchTargetExists
          ? localTrackedBranchCandidate
          : null;

      const checkoutArgs = localInputExists
        ? ["checkout", input.refName]
        : newTrackingBranch
          ? ["checkout", newTrackingBranch]
          : remoteExists && !localTrackingBranch
            ? localTrackedBranchCandidate
              ? [
                  "checkout",
                  "--track",
                  "-b",
                  localTrackedBranchCandidate,
                  `refs/remotes/${input.refName}`,
                ]
              : ["checkout", "--track", input.refName]
            : remoteExists && localTrackingBranch
              ? ["checkout", localTrackingBranch]
              : ["checkout", input.refName];

      yield* refuseOptionLikeRefName("GitVcsDriver.switchRef", input.cwd, checkoutArgs.at(-1));

      // Created before the checkout so the shared-config lock is not held while files are written.
      // Not rolled back on failure: Git may already have switched HEAD to it (post-checkout hooks).
      if (newTrackingBranch) {
        const startRef = `refs/remotes/${input.refName}`;
        yield* executeGitWithStableDiagnostics(
          "GitVcsDriver.switchRef.createTrackingBranch",
          input.cwd,
          ["branch", "--no-track", "--", newTrackingBranch, startRef],
          { fallbackErrorDetail: "git branch create failed" },
        );
        // An untracked branch of this name would make every later switch to the remote detach.
        yield* executeGitRetryingConfigLock(
          "GitVcsDriver.switchRef.trackRemote",
          input.cwd,
          ["branch", `--set-upstream-to=${startRef}`, "--", newTrackingBranch],
          { writesSharedConfig: true },
        ).pipe(
          Effect.tapError(() =>
            executeGit(
              "GitVcsDriver.switchRef.removeUntrackedBranch",
              input.cwd,
              ["update-ref", "-d", `refs/heads/${newTrackingBranch}`, startRef],
              { allowNonZeroExit: true },
            ),
          ),
        );
      }

      // A stale ref must not turn into a path checkout that discards local edits.
      const checkoutResult = yield* executeGitWithStableDiagnostics(
        "GitVcsDriver.switchRef.checkout",
        input.cwd,
        [...checkoutArgs, "--"],
        {
          // Killing a checkout midway (large or LFS repos) leaves a half-updated working tree.
          timeoutMs: null,
          allowNonZeroExit: true,
          // Creating a branch writes its upstream; Git also guesses a remote branch for a missing name.
          writesSharedConfig: checkoutArgs[1] === "--track" || (!localInputExists && !remoteExists),
        },
      );
      if (checkoutResult.exitCode !== 0) {
        const reason = classifyGitFailure(checkoutResult.stderr);
        return yield* new GitCommandError({
          ...gitCommandContext({
            operation: "GitVcsDriver.switchRef.checkout",
            cwd: input.cwd,
            args: [...checkoutArgs, "--"],
          }),
          ...(reason === null ? {} : { reason }),
          detail: checkoutFailureDetail(checkoutResult.stderr),
          ...(checkoutResult.exitCode === null ? {} : { exitCode: checkoutResult.exitCode }),
          stdoutLength: checkoutResult.stdout.length,
          stderrLength: checkoutResult.stderr.length,
        });
      }

      const refName = yield* runGitStdout("GitVcsDriver.switchRef.currentBranch", input.cwd, [
        "branch",
        "--show-current",
      ]).pipe(Effect.map((stdout) => trimAsciiWhitespace(stdout) || null));

      return { refName };
    },
  );

  const createRef: GitVcsDriver.GitVcsDriver["Service"]["createRef"] = Effect.fn("createRef")(
    function* (input) {
      yield* executeGit(
        "GitVcsDriver.createRef",
        input.cwd,
        ["branch", "--", input.refName, ...(input.startPoint ? [input.startPoint] : [])],
        {
          timeoutMs: 10_000,
          fallbackErrorDetail: "git branch create failed",
          // `branch.autoSetupMerge=always` records the starting branch as the upstream.
          writesSharedConfig: true,
        },
      );
      if (input.switchRef) {
        yield* switchRef({ cwd: input.cwd, refName: input.refName });
      }

      return { refName: input.refName };
    },
  );

  const initRepo: GitVcsDriver.GitVcsDriver["Service"]["initRepo"] = (input) =>
    executeGit("GitVcsDriver.initRepo", input.cwd, ["init"], {
      timeoutMs: 10_000,
      fallbackErrorDetail: "git init failed",
    }).pipe(Effect.asVoid);

  const listLocalBranchNames: GitVcsDriver.GitVcsDriver["Service"]["listLocalBranchNames"] = (
    cwd,
  ) =>
    runGitStdout("GitVcsDriver.listLocalBranchNames", cwd, [
      "branch",
      "--list",
      "--no-column",
      "--format=%(refname:lstrip=2)",
    ]).pipe(
      Effect.map((stdout) => {
        const branchNames: Array<string> = [];
        for (const line of stdout.split("\n")) {
          const branchName = trimAsciiWhitespace(line);
          if (branchName.length > 0) {
            branchNames.push(branchName);
          }
        }
        return branchNames;
      }),
    );

  const prepareTaskBranch: GitVcsDriver.GitVcsDriver["Service"]["prepareTaskBranch"] = Effect.fn(
    "GitVcsDriver.prepareTaskBranch",
  )(function* (input) {
    const repository = yield* resolveRepositoryPathsUncached(input.cwd);
    if (repository === null) return { branch: null, created: false };
    return yield* withWorkspaceLease(
      repository.worktreeRoot ?? input.cwd,
      Effect.gen(function* () {
        const base = yield* readCurrentBranch(
          "GitVcsDriver.prepareTaskBranch.currentBranch",
          input.cwd,
        );
        if (base === null || !isMainOrMasterBranch(base)) return { branch: base, created: false };
        const head = yield* executeGit(
          "GitVcsDriver.prepareTaskBranch.head",
          input.cwd,
          ["rev-parse", "--verify", "HEAD"],
          { allowNonZeroExit: true },
        );
        if (head.exitCode !== 0) return { branch: base, created: false };
        const remote =
          input.startFromOrigin &&
          (yield* originRemoteExists(input.cwd)) &&
          (yield* fetchRemote({ cwd: input.cwd, remoteName: "origin", refName: base }))
            ? yield* resolveRemoteTrackingCommit({
                cwd: input.cwd,
                refName: `origin/${base}`,
                fallbackRemoteName: "origin",
              })
            : null;
        const branch = resolveAutoFeatureBranchName(
          yield* listLocalBranchNames(input.cwd),
          input.branch,
        );
        yield* createBranch({
          cwd: input.cwd,
          branch,
          startPoint: remote?.commitSha ?? `refs/heads/${base}`,
        });
        yield* switchRef({ cwd: input.cwd, refName: branch });
        yield* writeConfigValue({ cwd: input.cwd, key: branchBaseConfigKey(branch), value: base });
        return { branch, created: true };
      }),
    );
  });
  const listWorktreePaths: GitVcsDriver.GitVcsDriver["Service"]["listWorktreePaths"] = Effect.fn(
    "GitVcsDriver.listWorktreePaths",
  )(function* (cwd, options) {
    const { stdout, stdoutTruncated } = yield* executeWorktreeList(
      "GitVcsDriver.listWorktreePaths",
      cwd,
      [],
      { maxOutputBytes: REF_SNAPSHOT_MAX_OUTPUT_BYTES, appendTruncationMarker: true },
    );
    if (stdoutTruncated) return [];
    const candidates = stdout.split("\0\0").flatMap((record, index) => {
      const [header, ...fields] = record.split("\0");
      if (
        !header?.startsWith("worktree ") ||
        fields.some(
          (field) => field === "bare" || field === "prunable" || field.startsWith("prunable "),
        )
      ) {
        return [];
      }
      const worktree = header.slice("worktree ".length);
      return path.isAbsolute(worktree)
        ? [{ worktree: path.normalize(worktree), main: index === 0 }]
        : [];
    });
    if (candidates.length === 0) return [];
    const commonDir = yield* readGitCommonDir(cwd);
    if (commonDir === null) return [];

    const valid = yield* Effect.filter(
      candidates,
      ({ worktree, main }) =>
        Effect.gen(function* () {
          // Locked registrations can outlive their checkouts, and Git can list a separate metadata
          // directory as the main worktree. Probe the current directory before granting access.
          const physical = yield* fileSystem.realPath(worktree);
          if (options?.matchPath !== undefined && !options.matchPath(physical)) {
            return false;
          }
          const combined = yield* executeGit(
            "GitVcsDriver.validateWorktreePath",
            physical,
            [
              "rev-parse",
              "--is-inside-git-dir",
              "--is-inside-work-tree",
              "--show-toplevel",
              "--git-common-dir",
              "--absolute-git-dir",
            ],
            { allowNonZeroExit: true, timeoutMs: 5_000, routine: true },
          );
          if (combined.exitCode !== 0 || combined.stdoutTruncated) {
            return false;
          }
          const combinedFields = combined.stdout.replace(/\n$/, "").split("\n");
          let root: string;
          let candidateCommonDir: string | null;
          let gitDirPath: string;
          if (combinedFields.length === 5) {
            const [insideGitDir, insideWorkTree, toplevel, commonDirRaw, gitDirRaw] =
              combinedFields;
            if (insideGitDir !== "false" || insideWorkTree !== "true") {
              return false;
            }
            root = toplevel!;
            candidateCommonDir = yield* resolveGitCommonDirOutput(physical, commonDirRaw!);
            gitDirPath = gitDirRaw!;
          } else {
            // Git has no NUL-delimited multi-path rev-parse; fall back when paths contain newlines.
            const result = yield* executeGit(
              "GitVcsDriver.validateWorktreePath",
              physical,
              ["rev-parse", "--is-inside-git-dir", "--is-inside-work-tree", "--show-toplevel"],
              { allowNonZeroExit: true, timeoutMs: 5_000, routine: true },
            );
            const prefix = "false\ntrue\n";
            if (
              result.exitCode !== 0 ||
              result.stdoutTruncated ||
              !result.stdout.startsWith(prefix)
            ) {
              return false;
            }
            root = result.stdout.slice(prefix.length).replace(/\n$/, "");
            candidateCommonDir = yield* readGitCommonDir(physical);
            const gitDir = yield* executeGit(
              "GitVcsDriver.validateWorktreePath.gitDir",
              physical,
              ["rev-parse", "--absolute-git-dir"],
              { timeoutMs: 5_000, routine: true },
            );
            if (gitDir.stdoutTruncated) return false;
            gitDirPath = gitDir.stdout.replace(/\n$/, "");
          }
          if (!path.isAbsolute(root)) return false;
          const physicalRoot = yield* fileSystem.realPath(root);
          if (path.relative(physicalRoot, physical) !== "") return false;
          if (candidateCommonDir === null || path.relative(commonDir, candidateCommonDir) !== "") {
            return false;
          }
          if (!path.isAbsolute(gitDirPath)) return false;
          const adminDir = yield* fileSystem.realPath(gitDirPath);
          if (main) return path.relative(commonDir, adminDir) === "";
          // Git lists the main entry first. A linked entry must point back from its own admin dir.
          if (path.relative(path.join(commonDir, "worktrees"), path.dirname(adminDir)) !== "") {
            return false;
          }
          const gitFile = yield* fileSystem.readFileString(path.join(adminDir, "gitdir"));
          const registered = path.resolve(adminDir, gitFile.replace(/\r?\n$/, ""));
          if (path.basename(registered) !== ".git") return false;
          const registeredRoot = yield* fileSystem.realPath(path.dirname(registered));
          return path.relative(registeredRoot, physical) === "";
        }).pipe(Effect.orElseSucceed(() => false)),
      { concurrency: 8 },
    );
    return valid.map(({ worktree }) => worktree);
  });

  const withListRefsInvalidation = <A, E>(
    cwd: string,
    effect: Effect.Effect<A, E>,
  ): Effect.Effect<A, E> =>
    effect.pipe(
      Effect.ensuring(
        Effect.all([
          invalidateListRefsSnapshot(cwd).pipe(Effect.ignore),
          invalidateStatusStaticCaches(cwd).pipe(Effect.ignore),
        ]),
      ),
    );
  const invalidateWorktreeCreationCaches = Effect.fn(
    "GitVcsDriverCore.invalidateWorktreeCreationCaches",
  )(function* (cwd: string, resolveCommonDir: ReturnType<typeof readGitCommonDir>) {
    let gitCommonDir = yield* resolveCommonDir.pipe(
      Effect.catchTags({ GitCommandError: () => Effect.succeed(null) }),
    );
    if (gitCommonDir === null) {
      gitCommonDir = yield* Cache.getOption(
        repositoryPathsCache,
        normalizeRepositoryPathsCacheKey(cwd),
      ).pipe(
        Effect.map((cached) => Option.getOrNull(cached)?.gitCommonDir ?? null),
        Effect.orElseSucceed(() => null),
      );
    }
    yield* Effect.all([
      invalidateListRefsSnapshot(cwd, gitCommonDir).pipe(Effect.ignore),
      invalidateStatusStaticCaches(cwd, gitCommonDir).pipe(Effect.ignore),
    ]);
  });
  const initRepoWithListRefsInvalidation: GitVcsDriver.GitVcsDriver["Service"]["initRepo"] = (
    input,
  ) =>
    initRepo(input).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          const cacheKey = normalizeRepositoryPathsCacheKey(input.cwd);
          yield* Cache.invalidate(repositoryPathsRefreshCache, cacheKey);
          yield* Cache.invalidate(repositoryPathsCache, cacheKey);
          yield* invalidateListRefsSnapshot(input.cwd).pipe(Effect.ignore);
        }),
      ),
    );

  // Forwarders retain the underlying Git operation spans.
  return GitVcsDriver.GitVcsDriver.of({
    execute,
    status,
    readCurrentBranch: Effect.fnUntraced(function* (cwd) {
      return yield* readCurrentBranch("GitVcsDriver.readCurrentBranch", cwd);
    }),
    statusDetails,
    statusDetailsLocal,
    statusDetailsRemote,
    readStatusPoll,
    readStatusRefreshRefs: readBranchPickerRefs,
    readRefSnapshot,
    prepareCommitContext,
    commit: Effect.fnUntraced(function* (cwd, subject, body, options) {
      return yield* withListRefsInvalidation(cwd, commit(cwd, subject, body, options));
    }),
    pushHooks,
    resolvePushTarget,
    pushCurrentBranch: Effect.fnUntraced(function* (cwd, fallbackBranch, options) {
      return yield* withListRefsInvalidation(cwd, pushCurrentBranch(cwd, fallbackBranch, options));
    }),
    pullCurrentBranch: Effect.fnUntraced(function* (cwd) {
      return yield* withListRefsInvalidation(cwd, withPullLock(cwd, pullCurrentBranch(cwd)));
    }),
    readRangeContext,
    getReviewBranchCommits,
    getReviewDiffPreview,
    getReviewDiffFileContents,
    readConfigValue,
    readBranchBase,
    resolveBranchName,
    listRefs,
    createWorktree: Effect.fnUntraced(function* (input, options) {
      // Share a successful common-dir lookup across naming, unlock, and invalidation; retry null/errors.
      let cachedCommonDir: string | null = null;
      const resolveCommonDir = Effect.gen(function* () {
        return (cachedCommonDir ??= yield* readGitCommonDir(input.cwd));
      });
      return yield* createWorktree(input, options, resolveCommonDir).pipe(
        Effect.ensuring(invalidateWorktreeCreationCaches(input.cwd, resolveCommonDir)),
      );
    }),
    updateWorktreeSubmodules,
    clearWorktreeCheckoutCache: checkoutCache?.clear ?? Effect.void,
    fetchRefIntoBranch: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, fetchRefIntoBranch(input));
    }),
    fetchRefCommit,
    resolveCommit,
    refreshCheckedOutBranch: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, refreshCheckedOutBranch(input));
    }),
    ensureRemote: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, ensureRemote(input));
    }),
    resolvePrimaryRemoteName,
    resolvePublishedBranchRef,
    resolveDefaultBranchName,
    fetchRemote: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(
        input.cwd,
        fetchRemote(input).pipe(
          Effect.flatMap((fetched) =>
            fetched
              ? Effect.void
              : fetchRemote({ cwd: input.cwd, remoteName: input.remoteName }).pipe(Effect.asVoid),
          ),
        ),
      );
    }),
    remoteExists,
    remoteBranchExists,
    resolveRemoteTrackingCommit,
    resolveWorktreeBaseRemote,
    fetchWorktreeBaseCommit: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, fetchWorktreeBaseCommit(input));
    }),
    fetchRemoteBranch: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, fetchRemoteBranch(input));
    }),
    fetchRemoteTrackingBranch: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, fetchRemoteTrackingBranch(input));
    }),
    setBranchUpstream: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, setBranchUpstream(input));
    }),
    createBranch: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, createBranch(input));
    }),
    prepareTaskBranch: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, prepareTaskBranch(input));
    }),
    writeConfigValue,
    stopWorktreeIndexRefresh,
    removeWorktree: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, removeWorktree(input));
    }),
    pruneWorktrees: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, pruneWorktrees(input));
    }),
    deleteLocalBranch: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, deleteLocalBranch(input));
    }),
    renameBranch: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, renameBranch(input));
    }),
    createRef: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, createRef(input));
    }),
    switchRef: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, switchRef(input));
    }),
    initRepo: initRepoWithListRefsInvalidation,
    invalidateRefs: Effect.fn("GitVcsDriver.invalidateRefs")(function* (cwd) {
      // First, so a cached "not a repository" cannot end the ref invalidation early.
      const cacheKey = normalizeRepositoryPathsCacheKey(cwd);
      yield* Cache.invalidate(repositoryPathsRefreshCache, cacheKey);
      yield* Cache.invalidate(repositoryPathsCache, cacheKey);
      return yield* withListRefsInvalidation(cwd, Effect.void);
    }),
    listLocalBranchNames,
    listWorktreePaths,
  });
});
