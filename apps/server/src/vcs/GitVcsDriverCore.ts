// oxlint-disable effecttsgo/node-builtin-import -- index swaps hold Git's lock, review copies need ctime, and checkout defaults read host CPU parallelism
import { graphemePrefix } from "@t3tools/shared/graphemes";
import * as NodeBuffer from "node:buffer";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import * as Arr from "effect/Array";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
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
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { trimAsciiWhitespace } from "@t3tools/contracts/baseSchemas";
import {
  GitCommandError,
  type GitCommandFailureReason,
  type VcsCreateWorktreeInput,
  type VcsRef,
} from "@t3tools/contracts/git";
import type {
  ReviewBranchCommitsInput,
  ReviewDiffChangeType,
  ReviewDiffFileContentsInput,
  ReviewDiffFileInput,
  ReviewDiffPreviewInput,
  ReviewDiffFileStat,
  ReviewDiffPreviewSource,
} from "@t3tools/contracts/review";
import { T3_PROJECT_FILE_NAME } from "@t3tools/contracts/t3ProjectFile";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { createLegacyTextEncodingDetector } from "@t3tools/shared/filePreview";
import { isOriginRefShadowedByLocal, refSearchMatcher } from "@t3tools/shared/git";
import { unquoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import { RAISE_OOM_SCORE_LINE } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { compactTraceAttributes } from "@t3tools/shared/observability";
import { decodeJsonResult } from "@t3tools/shared/schemaJson";
import { resolveSpawnCommand, runsGitWithoutConsole } from "@t3tools/shared/shell";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import { resolveProjectFileBackedSetting } from "@t3tools/shared/projectSettings";
import { gitCommandDuration, gitCommandsTotal, withMetrics } from "../observability/Metrics.ts";
import { collapseBinaryFormatPatches, isBinaryFormat } from "./binaryFormatDiff.ts";
import { gitBool } from "./checkpointCaptureIndex.ts";
import { indexLockIdentity, releaseIndexLock } from "./gitIndexLock.ts";
import { indexRefreshCopyPath, removeIndexRefreshCopy } from "./gitIndexRefreshCopy.ts";
import { IN_PROCESS_INDEX_MAX_BYTES, inspectIndex } from "./gitIndexStat.ts";
import { EXCLUDE_NUL_FILES, isNulFile, isNulFileFailure } from "./gitNulFiles.ts";
import { branchNameFromHeadRef } from "./gitRefs.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import { removeEmptyDirectory, type RemoveEmptyDirectoryError } from "./removeEmptyDirectory.ts";
import { settleCheckout, startedOnlyGit } from "./settleCheckout.ts";
import { decodeUtf16, utf16ReviewDiff } from "./utf16ReviewDiff.ts";
import { VcsAutomaticFetchInterval } from "./VcsAutomaticFetchInterval.ts";
import { CHECKPOINT_REFS_PREFIX } from "./VcsDriver.ts";
import {
  gitConfigEnv,
  serverGitConfigEnv,
  unsetInheritedRepositoryEnv,
  WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
} from "./VcsProcess.ts";
import { makeWorktreeCheckoutCache, runPostCheckoutHook } from "./worktreeCheckoutCache.ts";
import { readHeadState } from "./worktreeContentsWorker.ts";
import {
  linkedAdminDir,
  PAUSED_OPERATION_STATES,
  removeLinkedWorktree,
  WORKTREE_REMOVE_TIMEOUT_MS,
} from "./worktreeRemoval.ts";
import { resolveWorktreesDirectory } from "../worktreesDirectory.ts";
import {
  parseRemoteNames,
  parseRemoteNamesInGitOrder,
  parseRemoteRefWithRemoteNames,
} from "../git/remoteRefs.ts";
import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import { windowsMountFor } from "../workspace/windowsDriveMount.ts";
import { workspaceKey } from "../workspace/workspaceLease.ts";

const CHECKPOINT_REFS_PREFIX_SLASH = `${CHECKPOINT_REFS_PREFIX}/`;

function filterPrivateCheckpointRefs(stdout: string): string {
  if (!stdout.includes(CHECKPOINT_REFS_PREFIX_SLASH)) {
    return stdout;
  }
  const hasTrailingNewline = stdout.endsWith("\n");
  const lines = (hasTrailingNewline ? stdout.slice(0, -1) : stdout).split("\n");
  const kept: Array<string> = [];
  for (const line of lines) {
    const spaceIndex = line.indexOf(" ");
    if (spaceIndex !== -1 && line.slice(spaceIndex + 1).startsWith(CHECKPOINT_REFS_PREFIX_SLASH)) {
      continue;
    }
    kept.push(line);
  }
  if (kept.length === 0) {
    return "";
  }
  return hasTrailingNewline ? `${kept.join("\n")}\n` : kept.join("\n");
}

const DEFAULT_TIMEOUT_MS = 30_000;
const GIT_TIMEOUT_DETAIL = "Git command timed out.";
/** T3's record of the branch, named as on the host, that a branch was cut from. */
const branchBaseConfigKey = (branch: string) => `branch.${branch}.t3-merge-base`;
/**
 * Where T3 kept that record before it had a key of its own, for every host alike: the GitHub
 * CLI's key, which branches cut before then still carry instead.
 */
const legacyBranchBaseConfigKey = (branch: string) => `branch.${branch}.gh-merge-base`;
// Differently named upstreams are bases, not publish targets; pushing HEAD there would write features to shared branches.
export const isAliasOfUpstreamHead = (
  branch: string,
  upstreamBranch: string,
  upstreamRef: string,
) =>
  branch === upstreamBranch ||
  (branch.endsWith(`/${upstreamBranch}`) && upstreamRef.endsWith(`/${branch}`));
const gitProcesses = Semaphore.makeUnsafe(8);
const reviewDiffGitProcesses = Semaphore.makeUnsafe(4);
const ReviewDiffGitWork = Context.Reference<boolean>("t3/vcs/ReviewDiffGitWork", {
  defaultValue: () => false,
});
const backgroundGitProcesses = Semaphore.makeUnsafe(2);
// The fetch before `git worktree add` downloads everything the remote gained since
// the last fetch; on busy repositories that alone outlasts the 30s default.
const FETCH_REMOTE_TIMEOUT_MS = Duration.toMillis(Duration.minutes(5));
// Without these, curl waits on a dead HTTP(S) socket until the fetch timeout.
const FETCH_REMOTE_LOW_SPEED_BYTES_PER_SECOND = "1000";
const FETCH_REMOTE_LOW_SPEED_SECONDS = "30";
const WORKTREE_INDEX_REFRESH_TIMEOUT_MS = Duration.toMillis(Duration.minutes(5));
const DRIVE_INDEX_REFRESH_WAIT = Duration.seconds(3);
// On macOS, APFS serializes metadata writes in the kernel; checkout.workers=0 spawns one worker
// per logical core and saturates the host on high-core Macs or concurrent worktree checkouts.
const MACOS_DEFAULT_CHECKOUT_WORKERS_CAP = 6;
export const defaultCheckoutWorkers = (
  platform: NodeJS.Platform,
  parallelism = NodeOS.availableParallelism(),
) =>
  platform === "darwin" ? String(Math.min(parallelism, MACOS_DEFAULT_CHECKOUT_WORKERS_CAP)) : "0";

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
const REVIEW_INDEX_COPY_CAPACITY = 8;
// Linux statfs magic numbers for ext, XFS, Btrfs and tmpfs. The refresh guard needs
// local ctime. FAT derives it from mtime and a network server can have a different clock.
export const REVIEW_LOCAL_FILESYSTEMS = new Set([0xef53, 0x58465342, 0x9123683e, 0x01021994]);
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
// Each binary candidate can require a Git process even when it is too large to decode.
const UTF16_REVIEW_CANDIDATE_LIMIT = 32;
const ZERO_GIT_OID_PATTERN = /^0+$/;
// Git's ident clean step (convert.c ident_to_git): `$Id:` up to the next `$` on the same line.
const GIT_IDENT_KEYWORD = /\$Id:[^$\n]*\$/g;
const REVIEW_BRANCH_COMMIT_LIMIT = 100;
const REVIEW_BRANCH_SUBJECT_LIMIT = 300;
const truncateReviewSubject = (subject: string) =>
  graphemePrefix(subject, REVIEW_BRANCH_SUBJECT_LIMIT);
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
// Asking the remote for its HEAD is one more round trip, so the background poll does it less often.
const REMOTE_HEAD_REFRESH_INTERVAL = Duration.minutes(5);
const FETCHED_OBJECTS_REPACK_INTERVAL = Duration.hours(1);
// As long as Git itself waits after a failed `gc --auto` (`gc.logExpiry`).
const FETCHED_OBJECTS_REPACK_FAILURE_COOLDOWN = Duration.days(1);
const FETCHED_OBJECTS_REPACK_TIMEOUT = Duration.minutes(5);
// Git holds the files it compares for deltas in memory, by default up to 512 MB each, on every
// thread. At 20 MB, many versions of one file still took gigabytes. Larger files are packed whole.
const FETCHED_OBJECTS_BIG_FILE_THRESHOLD = "5m";
// Git's defaults for `gc.autoPackLimit` and `gc.auto`.
const FETCHED_OBJECTS_PACK_LIMIT = 50;
const FETCHED_OBJECTS_LOOSE_LIMIT = 6_700;

// The background fetch's `reference-transaction` hook. Its directories come from the environment, so
// the file never changes: macOS scans every script it has not seen before it lets it run.
const STATUS_FETCH_HOOK = [
  "#!/bin/sh",
  'test "$1" = prepared || exit 0',
  "read -r _ || exit 0",
  "cat >/dev/null",
  "from=${T3CODE_FETCHED_OBJECTS:?} to=${T3CODE_REPOSITORY_OBJECTS:?}",
  ': > "$from/refs-moved" || exit 1',
  'cd "$from" || exit 1',
  // A pack's index goes last: Git reads a pack as soon as it sees the index. A link or
  // copy, not a rename: Git for Windows may still hold the file open.
  "for f in pack/pack-*.pack pack/pack-*.rev pack/pack-*.promisor [0-9a-f][0-9a-f]/* pack/pack-*.idx; do",
  '  test -f "$f" || continue',
  '  test -e "$to/$f" && continue',
  '  t="$to/${f%/*}/tmp_t3code_${f##*/}"',
  '  mkdir -p "$to/${f%/*}" || exit 1',
  '  ln "$f" "$to/$f" 2>/dev/null || { cp "$f" "$t" && mv "$t" "$to/$f"; } || exit 1',
  "done",
  "",
].join("\n");

const STATUS_UPSTREAM_REFRESH_FAILURE_BASE_COOLDOWN = Duration.seconds(30);
const STATUS_UPSTREAM_REFRESH_FAILURE_MAX_COOLDOWN = Duration.minutes(15);
const STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY = 2_048;
// Keeps each fetch command line well under Windows' 32 KiB limit.
const STATUS_FETCH_REFSPEC_BATCH = 100;
// Skips repeated missing-ref round trips when a checked-out branch's remote ref was deleted.
const STATUS_FETCH_MISSING_REF_TTL = Duration.minutes(5);
const STATUS_FETCH_MISSING_REF_REPO_LIMIT = 512;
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
const upstreamRefreshEnvironment = Effect.map(HostProcess.Environment, (environment) =>
  environment.T3CODE_GIT_PRESERVE_ASKPASS === "1"
    ? { ...STATUS_UPSTREAM_REFRESH_ENV, GIT_ASKPASS: environment.GIT_ASKPASS ?? "" }
    : STATUS_UPSTREAM_REFRESH_ENV,
);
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

class GitCurrentBranchCacheKey extends Data.Class<{
  cwd: string;
  physicalCwd: string | null;
  gitDir: string | null;
  gitCommonDir: string;
  worktreeRoot: string | null;
}> {}

interface GitRepositoryPaths {
  readonly gitCommonDir: string;
  /** This checkout's own git dir, known only when the combined layout read succeeded. */
  readonly gitDir: string | null;
  /** The cwd's physical path when the layout was read; a repointed alias no longer matches. */
  readonly physicalCwd: string | null;
  readonly worktreeRoot: string | null;
  readonly isAtRepositoryRoot: boolean | undefined;
}

interface GitRefsSnapshot {
  readonly defaultBranch: string | null;
  readonly localBranches: ReadonlyArray<VcsRef>;
  readonly remoteBranches: ReadonlyArray<VcsRef>;
  readonly hasPrimaryRemote: boolean;
  readonly worktreeStamp: string | null;
}

interface ExecuteGitOptions {
  stdin?: string | Uint8Array | undefined;
  timeoutMs?: number | null | undefined;
  // A function gets stderr and allows only the failures it recognizes.
  allowNonZeroExit?: boolean | ((stderr: string) => boolean) | undefined;
  fallbackErrorDetail?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  maxOutputBytes?: number | undefined;
  decodeStdout?: (bytes: Uint8Array) => string;
  appendTruncationMarker?: boolean | undefined;
  keepLineCallbacksAfterTruncation?: boolean | undefined;
  stopAtOutputLimit?: boolean | undefined;
  progress?: GitVcsDriver.ExecuteGitProgress | undefined;
  writesSharedConfig?: boolean | undefined;
  pushes?: boolean | undefined;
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
    // Symlinks and gitlinks contain paths and commit IDs regardless of their extension.
    const linksOnly =
      meta !== undefined &&
      [meta.oldMode, meta.newMode].every(
        (mode) => mode === "120000" || mode === "160000" || mode === "000000",
      );
    const binary = match[1] === "-" || (!linksOnly && isBinaryFormat(filePath));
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

function parsePorcelainPath(record: string): string | null {
  const fieldsBeforePath = PORCELAIN_V2_FIELDS_BEFORE_PATH[record[0] ?? ""];
  if (fieldsBeforePath === undefined) return null;
  const filePath = record.split(" ").slice(fieldsBeforePath).join(" ");
  return filePath.length > 0 ? filePath : null;
}

type RemoteRefsView = "all" | "mixed" | "remote";

interface RemoteRefsByPriority {
  readonly defaults: ReadonlyArray<VcsRef>;
  readonly rest: ReadonlyArray<VcsRef>;
}

interface SnapshotRefViews {
  readonly localNames: ReadonlySet<string>;
  readonly remotes: Map<RemoteRefsView, RemoteRefsByPriority>;
}

// Derived from a snapshot's own names only, so each entry is collected with its snapshot.
const refViewsBySnapshot = new WeakMap<GitRefsSnapshot, SnapshotRefViews>();

function snapshotRefViews(snapshot: GitRefsSnapshot): SnapshotRefViews {
  let views = refViewsBySnapshot.get(snapshot);
  if (views === undefined) {
    views = {
      localNames: new Set(snapshot.localBranches.map((ref) => ref.name)),
      remotes: new Map(),
    };
    refViewsBySnapshot.set(snapshot, views);
  }
  return views;
}

// A mixed list follows checkout's precedence for ambiguous short names and hides exact local
// name collisions; a remote-only list hides just the origin short-name matches.
function partitionRemoteRefs(
  remoteBranches: ReadonlyArray<VcsRef>,
  view: RemoteRefsView,
  localNames: ReadonlySet<string>,
): RemoteRefsByPriority {
  const defaults: Array<VcsRef> = [];
  const rest: Array<VcsRef> = [];
  for (const ref of remoteBranches) {
    if (
      view !== "all" &&
      ((view === "mixed" && localNames.has(ref.name)) ||
        isOriginRefShadowedByLocal(ref, localNames))
    ) {
      continue;
    }
    (ref.isDefault ? defaults : rest).push(ref);
  }
  return { defaults, rest };
}

// Pages the concatenated segments after the optional query filter, counting every match but
// collecting only the requested window.
function pageRefSegments(input: {
  segments: ReadonlyArray<ReadonlyArray<VcsRef>>;
  query?: string | undefined;
  cursor?: number | undefined;
  limit?: number | undefined;
}): {
  refs: ReadonlyArray<VcsRef>;
  nextCursor: number | null;
  totalCount: number;
} {
  const cursor = input.cursor ?? 0;
  const end = cursor + (input.limit ?? GIT_LIST_BRANCHES_DEFAULT_LIMIT);
  const matches = input.query ? refSearchMatcher(input.query) : null;
  const refs: Array<VcsRef> = [];
  let totalCount = 0;
  for (const segment of input.segments) {
    if (matches === null) {
      if (totalCount + segment.length > cursor && totalCount < end) {
        refs.push(...segment.slice(Math.max(cursor - totalCount, 0), end - totalCount));
      }
      totalCount += segment.length;
      continue;
    }
    for (const ref of segment) {
      if (!matches(ref.name)) continue;
      if (totalCount >= cursor && totalCount < end) refs.push(ref);
      totalCount += 1;
    }
  }
  const nextCursor = cursor + refs.length < totalCount ? cursor + refs.length : null;
  return { refs, nextCursor, totalCount };
}

function parseWorktreeBranchPaths(stdout: string) {
  const worktreePaths = new Map<string, string>();
  const detachedPaths: string[] = [];
  let currentPath: string | null = null;
  let currentBranch: string | null = null;
  let currentDetached = false;
  let currentPrunable = false;

  const flush = () => {
    if (currentPath !== null && !currentPrunable) {
      if (currentBranch !== null) worktreePaths.set(currentBranch, currentPath);
      else if (currentDetached) detachedPaths.push(currentPath);
    }
    currentPath = null;
    currentBranch = null;
    currentDetached = false;
    currentPrunable = false;
  };

  for (const field of stdout.split("\0")) {
    if (field === "") {
      flush();
    } else if (field.startsWith("worktree ")) {
      currentPath = field.slice("worktree ".length);
    } else if (field.startsWith("branch refs/heads/")) {
      currentBranch = field.slice("branch refs/heads/".length);
    } else if (field === "detached") {
      currentDetached = true;
    } else if (field === "prunable" || field.startsWith("prunable ")) {
      currentPrunable = true;
    }
  }
  flush();

  return { worktreePaths, detachedPaths };
}

function splitNullSeparatedPaths(input: string, truncated: boolean): string[] {
  const parts = input.split("\0");
  if (parts.length === 0) return [];

  if (truncated && parts[parts.length - 1]?.length) {
    parts.pop();
  }

  return parts.filter((value) => value.length > 0);
}

const EARLY_WORKTREE_PREFIX = ".early-";
const EARLY_WORKTREE_ABANDONED_MS = 60 * 60 * 1_000;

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

// Git expands `@{-1}` and `main@{upstream}` in a new branch's name to another branch, so the
// created branch would differ from the name callers record. No valid branch name contains `@{`.
const refuseRevisionAsNewBranchName = (operation: string, cwd: string, branch: string) =>
  branch.includes("@{")
    ? Effect.fail(
        new GitCommandError({
          operation,
          command: "git branch",
          cwd,
          detail: "Branch names cannot contain '@{'.",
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
  authentication_failed:
    "Git could not authenticate with the remote. Check Git credentials or SSH access on the server, then retry.",
  host_key_unverified:
    "Git could not verify the remote host's SSH key. Connect with ssh on the server to check the key, then retry.",
  remote_unreachable:
    "Git could not access the remote repository. Check the remote URL, network connection and repository permissions on the server, then retry.",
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

const STATUS_FETCH_REF_FORMAT =
  "%(refname)%00%(symref)%00%(worktreepath)%00%(upstream:remotename)%00%(upstream:remoteref)";
const STATUS_FETCH_CONFIG_PATTERN = String.raw`^(branch\..+\.(t3-merge-base-ref|t3-merge-base|gh-merge-base)|remote\..+\.(url|fetch))$`;

// Rejects malformed branch base config values that would fail `git fetch` as invalid refspecs
// or act as glob patterns in `git ls-remote`.
function isValidStatusFetchBranchName(name: string): boolean {
  if (
    name.length === 0 ||
    name === "@" ||
    name === "HEAD" ||
    name.startsWith("-") ||
    name.endsWith(".") ||
    name.includes("..") ||
    name.includes("@{") ||
    /[~^:?*[\\]/.test(name)
  ) {
    return false;
  }
  for (let index = 0; index < name.length; index++) {
    const code = name.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  return !name
    .split("/")
    .some(
      (segment) => segment.length === 0 || segment.startsWith(".") || segment.endsWith(".lock"),
    );
}

function matchRefspecPattern(pattern: string, ref: string): string | null {
  const star = pattern.indexOf("*");
  if (star < 0) return pattern === ref ? "" : null;
  if (pattern.indexOf("*", star + 1) >= 0) return null;
  const prefix = pattern.slice(0, star);
  const suffix = pattern.slice(star + 1);
  if (ref.length < prefix.length + suffix.length) return null;
  if (!ref.startsWith(prefix) || !ref.endsWith(suffix)) return null;
  return ref.slice(prefix.length, ref.length - suffix.length);
}

function parsePositiveFetchRefspec(raw: string): {
  readonly src: string;
  readonly dst: string;
  readonly srcStar: number;
  readonly dstStar: number;
} | null {
  if (raw.startsWith("^")) return null;
  const spec = raw.startsWith("+") ? raw.slice(1) : raw;
  const colon = spec.indexOf(":");
  if (colon <= 0) return null;
  const src = spec.slice(0, colon);
  const dst = spec.slice(colon + 1);
  const srcStar = src.indexOf("*");
  const dstStar = dst.indexOf("*");
  if (srcStar >= 0 !== dstStar >= 0) return null;
  if (srcStar >= 0 && (src.indexOf("*", srcStar + 1) >= 0 || dst.indexOf("*", dstStar + 1) >= 0)) {
    return null;
  }
  return { src, dst, srcStar, dstStar };
}

function substituteRefspecWildcard(template: string, starIndex: number, matched: string): string {
  return starIndex >= 0
    ? `${template.slice(0, starIndex)}${matched}${template.slice(starIndex + 1)}`
    : template;
}

function resolveRemoteTrackingRefs(
  sourceRef: string,
  fetchRefspecs: ReadonlyArray<string>,
): string[] {
  for (const raw of fetchRefspecs) {
    if (!raw.startsWith("^")) continue;
    if (matchRefspecPattern(raw.slice(1), sourceRef) !== null) return [];
  }
  const targets = new Set<string>();
  for (const raw of fetchRefspecs) {
    const parsed = parsePositiveFetchRefspec(raw);
    if (parsed === null) continue;
    const matched = matchRefspecPattern(parsed.src, sourceRef);
    if (matched === null) continue;
    const target = substituteRefspecWildcard(parsed.dst, parsed.dstStar, matched);
    if (target.startsWith("refs/remotes/")) targets.add(target);
  }
  return [...targets];
}

function resolveRemoteSourceRef(
  trackingRef: string,
  fetchRefspecs: ReadonlyArray<string>,
): string | null {
  for (const raw of fetchRefspecs) {
    const parsed = parsePositiveFetchRefspec(raw);
    if (parsed === null) continue;
    const matched = matchRefspecPattern(parsed.dst, trackingRef);
    if (matched === null) continue;
    const source = substituteRefspecWildcard(parsed.src, parsed.srcStar, matched);
    if (source.startsWith("refs/heads/")) return source;
  }
  return null;
}

function conflictingRemoteRefQueries(trackingRefs: ReadonlyArray<string>): string[] {
  const queries = new Set<string>();
  for (const trackingRef of trackingRefs) {
    if (!trackingRef.startsWith("refs/remotes/")) continue;
    const parts = trackingRef.split("/");
    // parts = ["refs", "remotes", "<namespace>", ...branchSegments]
    for (let length = 4; length < parts.length; length++) {
      queries.add(parts.slice(0, length).join("/"));
    }
    queries.add(`${trackingRef}/`);
  }
  return [...queries];
}

// Source-only refspecs make `git fetch --dry-run` print `From ...` and `* branch ... -> FETCH_HEAD`
// even when no tracking ref would move. Treat any other non-empty line conservatively as a move.
function dryRunWouldMoveRefs(stderr: string): boolean {
  const plain = stderr.replace(/\u001b\[[0-9;]*m/g, "");
  for (const rawLine of plain.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    if (line.startsWith("From ")) continue;
    if (/^\*\s+branch\s+.+\s+->\s+FETCH_HEAD$/.test(line)) continue;
    return true;
  }
  return false;
}

// Matches Git's stale-branch directory/file conflict diagnostic when fetching an explicit refspec.
function isRefConflictFetchFailure(stderr: string): boolean {
  return (
    classifyGitFailure(stderr) === "ref_name_conflict" ||
    /try running\s+'git remote prune\b|unable to update local ref\)/i.test(stderr)
  );
}

// Status reads only the remote's default branch plus the upstreams and recorded bases of
// checked-out branches. Fetching every branch takes tens of seconds on large remotes.
function statusFetchRefs(
  forEachRefStdout: string,
  configStdout: string,
  remoteName: string,
  pendingDefaultBranch: string | null = null,
): { readonly refs: string[]; readonly fetchRefspecs: string[] } {
  const trackingPrefix = `refs/remotes/${remoteName}/`;
  const checkedOut = new Set<string>();
  const localBranches = new Set<string>();
  const localUpstreams = new Map<string, string>();
  const existingDefaultCandidates = new Set<string>();
  const wanted = new Set<string>();
  let defaultBranch: string | null = null;

  for (const line of forEachRefStdout.split(/\r?\n/)) {
    if (line.length === 0) continue;
    const [refName = "", symref = "", worktreePath = "", upstreamRemote = "", upstreamRef = ""] =
      line.split("\0");
    if (refName === `${trackingPrefix}HEAD`) {
      defaultBranch = parseDefaultBranchFromRemoteHeadRef(symref, remoteName);
    } else if (refName.startsWith("refs/heads/")) {
      const localBranch = refName.slice("refs/heads/".length);
      localBranches.add(localBranch);
      const remoteBranch =
        upstreamRemote === remoteName && upstreamRef.startsWith("refs/heads/")
          ? upstreamRef.slice("refs/heads/".length)
          : null;
      if (remoteBranch !== null) {
        localUpstreams.set(localBranch, remoteBranch);
      }
      if (worktreePath.length > 0) {
        checkedOut.add(localBranch);
        if (remoteBranch !== null) wanted.add(remoteBranch);
      }
    } else {
      for (const candidate of DEFAULT_BASE_BRANCH_CANDIDATES) {
        if (refName === `${trackingPrefix}${candidate}`) {
          existingDefaultCandidates.add(candidate);
        }
      }
    }
  }

  if (pendingDefaultBranch !== null) {
    wanted.add(pendingDefaultBranch);
  }
  if (defaultBranch !== null) {
    wanted.add(defaultBranch);
  } else if (pendingDefaultBranch === null) {
    if (existingDefaultCandidates.size > 0) {
      for (const candidate of existingDefaultCandidates) wanted.add(candidate);
    } else {
      for (const candidate of DEFAULT_BASE_BRANCH_CANDIDATES) wanted.add(candidate);
    }
  }

  const remoteNames = new Set<string>([remoteName]);
  const fetchRefspecs: Array<string> = [];
  const recordedBases: Array<string> = [];
  const remoteFetchKey = `remote.${remoteName}.fetch`;
  // `git config --null --get-regexp` prints `<key>\n<value>\0`.
  for (const entry of configStdout.split("\0")) {
    const separator = entry.indexOf("\n");
    if (separator < 0) continue;
    const key = entry.slice(0, separator);
    if (key.startsWith("remote.") && key.endsWith(".url")) {
      const name = key.slice("remote.".length, -".url".length);
      if (name.length > 0) remoteNames.add(name);
      continue;
    }
    if (key === remoteFetchKey) {
      const spec = entry.slice(separator + 1).trim();
      if (spec.length > 0) fetchRefspecs.push(spec);
      continue;
    }
    if (!key.startsWith("branch.")) continue;
    const branch = key.slice("branch.".length, key.lastIndexOf("."));
    if (!checkedOut.has(branch)) continue;
    const base = entry.slice(separator + 1).trim();
    if (base.length > 0) recordedBases.push(base);
  }

  // Sort longest first so a remote named `foo/bar` beats a shorter `foo` prefix.
  const allRemoteNames = [...remoteNames].toSorted((left, right) => right.length - left.length);
  for (const base of recordedBases) {
    if (base.startsWith("refs/remotes/")) {
      const parsed = parseRemoteRefWithRemoteNames(
        base.slice("refs/remotes/".length),
        allRemoteNames,
      );
      if (parsed?.remoteName === remoteName) wanted.add(parsed.branchName);
    } else if (base.startsWith("refs/heads/")) {
      const tracked = localUpstreams.get(base.slice("refs/heads/".length));
      if (tracked !== undefined) wanted.add(tracked);
    } else if (base.startsWith("refs/")) {
      continue;
    } else {
      const tracked = localUpstreams.get(base);
      if (tracked !== undefined) {
        wanted.add(tracked);
        continue;
      }
      const parsed = parseRemoteRefWithRemoteNames(base, allRemoteNames);
      if (parsed !== null) {
        if (parsed.remoteName === remoteName) wanted.add(parsed.branchName);
        continue;
      }
      // `findBaseBranchForNoUpstream` checks `<primaryRemote>/<base>` for bare names without a slash.
      if (!localBranches.has(base) || !base.includes("/")) {
        wanted.add(base);
      }
    }
  }

  const refs = [...wanted]
    .filter(isValidStatusFetchBranchName)
    .toSorted()
    .map((branch) => `refs/heads/${branch}`)
    .filter(
      (sourceRef) =>
        fetchRefspecs.length === 0 ||
        resolveRemoteTrackingRefs(sourceRef, fetchRefspecs).length > 0,
    );
  return { refs, fetchRefspecs };
}

// Git exits 128 before writing any ref when an explicit refspec is absent on the remote.
function isMissingRemoteRefFailure(stderr: string): boolean {
  return stderr
    .split(/\r?\n/)
    .some((line) => /^fatal: couldn't find remote ref /i.test(line.trim()));
}

function parseAdvertisedRemoteHeads(stdout: string): Set<string> {
  const advertised = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    const refName = line.split("\t")[1]?.trim() ?? "";
    if (refName.startsWith("refs/heads/")) advertised.add(refName);
  }
  return advertised;
}

function isMissingGitCwdError(error: GitCommandError): boolean {
  if (!(error.cause instanceof PlatformError.PlatformError)) {
    return false;
  }

  const reason = error.cause.reason;
  if (reason._tag === "NotFound") {
    return reason.pathOrDescriptor === error.cwd;
  }

  return (
    reason._tag === "BadResource" &&
    reason.pathOrDescriptor === error.cwd &&
    typeof reason.cause === "object" &&
    reason.cause !== null &&
    "code" in reason.cause &&
    reason.cause.code === "ENOTDIR"
  );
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

// Git reports missing worktree registrations and registered-but-deleted paths differently.
function isMissingWorktreeStderr(stderr: string): boolean {
  const normalized = stderr.toLowerCase();
  return (
    normalized.includes("is not a working tree") ||
    normalized.includes("cannot remove working tree")
  );
}

// Checkout stderr lists the blocking file paths, so only these fixed diagnoses
// and a missing worktree's folder may replace the generic failure message.
const CHECKOUT_FAILURE_DETAILS: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /^error: Your local changes to the following files would be overwritten by checkout:/m,
    "Your local changes would be overwritten by switching branches. Commit, stash, or discard them, then switch again.",
  ],
  [
    /^error: (?:The following untracked working tree files would be (?:overwritten|removed) by checkout|Updating the following directories would lose untracked files in them):/m,
    "Untracked files would be overwritten by switching branches. Commit, move, or delete them, then switch again.",
  ],
  [
    /^error: you need to resolve your current index first/m,
    "There are unresolved conflicts. Resolve them and finish any merge, rebase, or similar operation in progress, or abort it, then switch again.",
  ],
  // The same prefix also reports permission errors, which waiting cannot fix.
  [
    /^(?:error|fatal): (?:cannot lock ref '.+': )?Unable to create '.+\.lock': File exists/m,
    "Another Git operation or a stale lock is blocking the switch. Wait for Git to finish, or check the repository on the server, then switch again.",
  ],
];

function checkoutFailureDetail(
  stderr: string,
  reason: GitCommandFailureReason | null,
  missingWorktree: string | undefined,
): string {
  // Not `git worktree prune`: it also drops worktrees that were only moved, with their staged changes.
  if (missingWorktree !== undefined) {
    return `Worktree missing. If moved: git worktree repair <new folder>. If deleted: git worktree remove <folder>. Folder: ${missingWorktree}`;
  }
  if (reason === "branch_checked_out_in_worktree") {
    return "This branch is already checked out in another worktree. Use that worktree, switch its branch, or remove it first.";
  }
  return (
    CHECKOUT_FAILURE_DETAILS.find(([pattern]) => pattern.test(stderr))?.[1] ??
    (reason === null ? undefined : GIT_FAILURE_REASON_DETAILS[reason]) ??
    "git checkout failed"
  );
}

// Pull merges, so Git words the same blocks differently from a checkout. Its stderr lists file
// paths too, so only these fixed diagnoses may replace the generic failure message.
const PULL_FAILURE_DETAILS: ReadonlyArray<readonly [RegExp, string]> = [
  [
    // With `pull.rebase` set, Git refuses uncommitted changes before it looks at the files.
    /^error: (?:Your local changes to the following files would be overwritten by merge:|cannot pull with rebase: )/m,
    "Your local changes are blocking the pull. Commit, stash, or discard them, then pull again.",
  ],
  [
    /^error: (?:The following untracked working tree files would be (?:overwritten|removed) by merge|Updating the following directories would lose untracked files in them):/m,
    "Untracked files would be overwritten by the pull. Commit, move, or delete them, then pull again.",
  ],
  [
    /^(?:error|fatal): (?:Pulling is not possible because you have unmerged files|You have not concluded your )/m,
    "There are unresolved conflicts or an unfinished merge or cherry-pick. Finish or abort it, then pull again.",
  ],
  [
    /^fatal: Not possible to fast-forward/m,
    "Both this branch and its upstream have new commits. Merge or rebase the upstream branch, then pull again.",
  ],
  [
    /^Your configuration specifies to merge with the ref /m,
    "The upstream branch was not fetched from the remote. It may have been deleted or renamed. Switch branches, or fix the upstream or fetch settings from a terminal, then pull again.",
  ],
  // The same prefix also reports permission errors, which waiting cannot fix.
  [
    /^(?:error|fatal): (?:.+: )?Unable to create '.+\.lock': File exists/m,
    "Another Git operation or a stale lock is blocking the pull. Wait for Git to finish, or check the repository on the server, then pull again.",
  ],
];

function pullFailureDetail(stderr: string): string {
  return (
    fetchFailureDetail(stderr) ??
    PULL_FAILURE_DETAILS.find(([pattern]) => pattern.test(stderr))?.[1] ??
    "git pull failed"
  );
}

// Fetch stderr can carry credentials; persist only fixed diagnoses or generic failures.
function fetchFailureDetail(stderr: string): string | undefined {
  const lines = stderr.split(/\r?\n/).map((line) => line.trim());
  if (
    lines.some((line) =>
      /^(?:fatal: (?:Authentication failed|could not read (?:Username|Password))\b|\S+: Permission denied \(publickey)/i.test(
        line,
      ),
    )
  ) {
    return "Git could not authenticate with the remote. Check Git credentials or SSH access on the server, then retry.";
  }
  if (isRemoteUnreachable(lines)) {
    return "Git could not reach the remote. Check the server's network connection and remote host, then retry.";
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

function isRemoteUnreachable(lines: ReadonlyArray<string>): boolean {
  return lines.some((line) =>
    /^(?:(?:fatal: |ssh: )?Could not resolve host(?:name)?\b|fatal: unable to access .+: (?:Could not resolve host|Failed to connect)\b|ssh: connect to host \S+ port \d+: (?:Connection timed out|Connection refused|Network is unreachable|No route to host)\b)/i.test(
      line,
    ),
  );
}

// A later fetch can succeed with nothing changed on the server: the network or the remote
// was down. Credentials, a missing repository and local ref trouble need someone to act.
function isTemporaryFetchFailure(stderr: string): boolean {
  return (
    isRemoteUnreachable(stderr.split(/\r?\n/).map((line) => line.trim())) ||
    isHttpTransferFailure(stderr) ||
    isSshConnectionDrop(stderr)
  );
}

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

// Covers a stalled or dropped HTTP(S) transfer, not a refused connection or an HTTP status.
// "unable to access" has no curl code, and curl's words vary by version, protocol and TLS library.
// curl also repeats host names, and a name like closed.example.com says nothing about a drop.
function isHttpTransferFailure(stderr: string): boolean {
  return stderr
    .split(/\r?\n/)
    .some((line) =>
      /^(?:error: RPC failed; curl \d+ |fatal: unable to access .+':.* (?:Operation too slow|(?:Recv|Send) failure|reset|closed|EOF|Empty reply|the peer|partial file|bytes missing|framing layer|SSL_ERROR_SYSCALL|non-properly terminated|(?:pull|push) function|receive handshake)(?![\w.-]*\w))/i.test(
        line.trim(),
      ),
    );
}

// Covers an SSH connection the other side dropped, not a refused connection, key or host key.
function isSshConnectionDrop(stderr: string): boolean {
  return stderr
    .split(/\r?\n/)
    .some((line) =>
      /^(?:(?:kex|ssh)_exchange_identification: .*\bConnection (?:closed|reset) by\b|Connection (?:closed|reset) by \S+ port \d+|Connection to \S+ closed by remote host\b|Read from remote host \S+: Connection reset by peer\b|client_loop: (?:send disconnect|ssh_packet_write_poll): )/i.test(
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
  // Git's detached auto-maintenance inherits GIT_TRACE2_EVENT and can append after the command
  // exits, so removing the directory can fail with ENOTEMPTY. A leftover temp file is harmless.
  const traceFilePath = yield* Effect.acquireRelease(
    fs.makeTempFile({ prefix: `t3code-git-trace2-${process.pid}-`, suffix: ".json" }),
    (file) => Effect.ignore(fs.remove(path.dirname(file), { recursive: true })),
  );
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

// With --output-indicator-new=~ only added lines start with "~". Records end at LF alone: a bare
// CR is content, and Git takes one after the marker run as the whitespace that ends it.
const ADDED_CONFLICT_BOUNDARY = /(?:^|\n)~(<+|>+)(?=[ \t\r\n])/g;
const CONFLICT_CHECK_GROUP_SIZE = 50;

// A lone "=======" is valid content such as a heading underline.
const addsConflictMarkers = (added: string, markerSizes: ReadonlyArray<number>) => {
  let hasOpen = false;
  let hasClose = false;
  for (const [, marker] of added.matchAll(ADDED_CONFLICT_BOUNDARY)) {
    if (!markerSizes.includes(marker!.length)) continue;
    if (marker![0] === "<") hasOpen = true;
    else hasClose = true;
  }
  return hasOpen && hasClose;
};

// Git reads conflict-marker-size with atoi (a long clamped, then cut to an int) and uses 7
// unless the result is positive.
const conflictMarkerSize = (attribute: string | undefined) => {
  const digits = /^[+-]?\d+/.exec(attribute ?? "")?.[0];
  if (digits === undefined) return 7;
  const long = BigInt.asIntN(64, BigInt(digits)) === BigInt(digits) ? BigInt(digits) : -1n;
  const size = Number(BigInt.asIntN(32, long));
  return size > 0 ? size : 7;
};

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

const isUtf8Line = (line: Uint8Array, truncated: boolean): boolean => {
  if (!truncated) return NodeBuffer.isUtf8(line);
  // A cut inside the final code point is valid for a truncated preview.
  try {
    decodeStrictUtf8(line, true);
    return true;
  } catch {
    return false;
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
    // Check for invalid bytes before flushing a character split by the output cap.
    const decoder =
      legacy === "gb18030" && !truncated
        ? gb18030Decoder
        : new TextDecoder(legacy, { ignoreBOM: true });
    const fallback = decoder.decode(bytes, { stream: truncated });
    if (fallback.includes("\uFFFD")) return lenientUtf8Decoder.decode(bytes);
    return truncated ? fallback + decoder.decode() : fallback;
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
      if (lines.length === 1 && isUtf8Line(lines[0]!, isTruncated(0))) {
        text += decodeStrictUtf8(lines[0]!, isTruncated(0));
        continue;
      }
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
        if (!isUtf8Line(line, isTruncated(index))) {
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
  decode: (bytes: Uint8Array, truncated: boolean) => string = decodeGitText,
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
    text: decode(Buffer.concat(chunks), truncated),
    truncated,
  };
});

/** Windows Git needs core.longpaths beyond MAX_PATH (260); OS LongPathsEnabled alone is insufficient. */
const windowsLongPathConfigEnv = (
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv =>
  platform === "win32" ? gitConfigEnv(env, "core.longpaths", "true", platform) : {};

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
  // Drive-mount index path -> its stamp when a refresh failed. Retrying the same index would
  // re-read the whole checkout on every poll.
  const failedDriveRefreshes = new Map<string, string>();
  const automaticFetchInterval = yield* VcsAutomaticFetchInterval;
  // WSL Git reading an index Git for Windows wrote on a drive mount sees every inode, owner and
  // ctime differ and re-reads every file, which can outlast a status poll.
  const driveMountInfo =
    hostPlatform === "linux"
      ? yield* fileSystem
          .readFileString("/proc/self/mountinfo")
          .pipe(Effect.orElseSucceed(() => ""))
      : "";
  // Untraced: it runs on every status poll, and off Linux it does no work.
  const isOnWindowsDrive = Effect.fnUntraced(function* (cwd: string) {
    if (driveMountInfo === "") return false;
    // A symlinked alias must classify by the mount the checkout really lives on.
    const physicalCwd = yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => cwd));
    return windowsMountFor(driveMountInfo, physicalCwd) !== undefined;
  });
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
  const statusFetchMissingRefs = new Map<string, Map<string, number>>();
  const pendingRemoteDefaultBranches = new Map<string, string>();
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
      // Git skips a hook it may not execute; Windows has no such bit, so any file counts.
      if (
        info === null ||
        info.type !== "File" ||
        (runnable && hostPlatform !== "win32" && (info.mode & 0o111) === 0)
      ) {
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
        // Git for Windows starts hooks with its own sh, which reads forward slashes.
        const target = hostPlatform === "win32" ? file.replaceAll("\\", "/") : file;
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
    // Windows has no such permission: Git's sh starts any file there.
    if (hostPlatform === "win32") return directory;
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
      // A hook can print more than the cap, which must not stop a push.
      const appendTruncationMarker = input.appendTruncationMarker ?? input.pushes ?? false;

      const runGitCommand = Effect.fn("runGitCommand")(function* () {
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
        const spawnEnv = { ...env, ...windowsLongPathConfigEnv(hostPlatform, env) };
        const resolved = yield* resolveSpawnCommand("git", [], { env: spawnEnv });
        const spawnError = (cause: unknown) =>
          new GitCommandError({
            ...gitCommandContext(commandInput),
            detail: "Failed to spawn Git process.",
            cause,
          });
        // cmd wrappers truncate multiline commits; leave git.cmd handling to Node lookup.
        const executable = resolved.shell ? "git" : resolved.command;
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
              env: spawnEnv,
              // SIGTERM first lets git remove its lock files; SIGKILL ends one that ignores it.
              forceKillAfter: "1 second",
              ...(runsGitWithoutConsole(hostPlatform, executable, commandInput.args)
                ? { detached: true, windowsHide: true }
                : {}),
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
                input.decodeStdout,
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
                detail: GIT_TIMEOUT_DETAIL,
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
  const withSharedConfigLock = makeRepositoryLock();
  // Concurrent creations for one branch would both pass Git's check that no worktree has it,
  // and would pick the same folder, which the loser's failed checkout then deletes.
  const worktreeCreationLocks = yield* KeyedLock.make<string>();
  const withWorktreeCreationLock = worktreeCreationLocks.withLock;
  // Pulls from one checkout share FETCH_HEAD, so concurrent ones (several projects in
  // subfolders of one repository) fail with "Cannot fast-forward to multiple branches".
  const withPullLock = makeRepositoryLock();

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
        input.timeoutMs === null || (input.timeoutMs ?? DEFAULT_TIMEOUT_MS) > DEFAULT_TIMEOUT_MS
          ? execution
          : Effect.gen(function* () {
              if (yield* GitVcsDriver.BackgroundGitWork) {
                return yield* backgroundGitProcesses.withPermit(execution);
              }
              // Wait for a review slot before taking a shared slot so queued previews
              // leave four slots for interactive commands.
              const bounded = gitProcesses.withPermit(execution);
              const review = yield* ReviewDiffGitWork;
              return yield* review ? reviewDiffGitProcesses.withPermit(bounded) : bounded;
            }),
      Effect.withSpan(input.operation, {
        kind: "client",
        attributes: {
          "git.operation": input.operation,
          "git.cwd": input.cwd,
          "git.args_count": input.args.length,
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
      ...(options.decodeStdout ? { decodeStdout: options.decodeStdout } : {}),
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
      ...(options.raisesOomScore ? { raisesOomScore: true } : {}),
    });
    return run.pipe(
      Effect.filterOrElse(
        ({ exitCode, stdout, stderr }) =>
          exitCode === 0 || options.runsAgainAfter?.test(stdout + stderr) !== true,
        () => Effect.delay(run, "50 millis"),
      ),
      Effect.flatMap((result) => {
        const allowed =
          typeof options.allowNonZeroExit === "function"
            ? options.allowNonZeroExit(result.stderr)
            : options.allowNonZeroExit;
        if (allowed || result.exitCode === 0) {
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

  const readTrimmed = (file: string) =>
    fileSystem.readFileString(file).pipe(
      Effect.map(trimAsciiWhitespace),
      Effect.orElseSucceed(() => ""),
    );
  // Git keeps a branch in use while a detached worktree rebases or bisects it, as checkout does.
  const readOperationBranch = Effect.fnUntraced(function* (worktreePath: string) {
    const dotGit = path.join(worktreePath, ".git");
    const gitFile = yield* readTrimmed(dotGit);
    const gitDir = gitFile.startsWith("gitdir: ")
      ? path.resolve(worktreePath, gitFile.slice("gitdir: ".length))
      : dotGit;
    const names = yield* fileSystem
      .readDirectory(gitDir)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    for (const state of ["rebase-merge", "rebase-apply"]) {
      if (!names.includes(state)) continue;
      const ref = yield* readTrimmed(path.join(gitDir, state, "head-name"));
      if (ref.startsWith("refs/heads/")) return ref.slice("refs/heads/".length);
    }
    const bisectStart = names.includes("BISECT_START")
      ? yield* readTrimmed(path.join(gitDir, "BISECT_START"))
      : "";
    return bisectStart === "" ? null : bisectStart;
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

    const { worktreePaths, detachedPaths } = parseWorktreeBranchPaths(result.stdout);
    const busyBranches = yield* Effect.forEach(
      detachedPaths,
      (worktreePath) =>
        readOperationBranch(worktreePath).pipe(
          Effect.map((branch) => (branch === null ? [] : [[branch, worktreePath] as const])),
        ),
      { concurrency: 16 },
    );
    const entries = [...worktreePaths, ...busyBranches.flat()].map(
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
      [
        "rev-parse",
        "--revs-only",
        ...(branch === undefined ? [] : [`refs/heads/${branch}`, spec]),
        "--symbolic-full-name",
        spec,
        "refs/remotes/origin/HEAD",
        "--",
      ],
      { allowNonZeroExit: true },
    );
    const lines = result.stdout.split("\n");
    const [headCommit, upstreamCommit] = branch === undefined ? [] : lines.splice(0, 2);
    const [upstreamLine = "", originHeadLine = ""] = lines;
    const upstreamRef = parseCurrentUpstreamRef(upstreamLine, spec);
    return {
      upstreamRef,
      atUpstream: headCommit !== undefined && headCommit === upstreamCommit,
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
      GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates
        .map(quoted)
        .join(hostPlatform === "win32" ? ";" : ":"),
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

  // Git looks for an object pack by pack, so the thousands of packs lazy fetches leave in a partial
  // clone slow every command. A multi-pack index restores one lookup without touching a pack.
  // A write would drop an existing index's bitmap and lands unused beside an incremental chain.
  const indexFetchedPacks = Effect.fn("GitVcsDriver.indexFetchedPacks")(function* (
    gitCommonDir: string,
    cwd: string,
    config: string,
  ) {
    if ([...config.matchAll(/^core\.multipackindex (.*)$/gm)].at(-1)?.[1] === "false") return;
    const packDir = path.join(gitCommonDir, "objects", "pack");
    const names = yield* fileSystem.readDirectory(packDir);
    // count-objects -v checks every loose object against every pack before the first index exists.
    const packs = names.filter((name) => name.startsWith("pack-") && name.endsWith(".pack")).length;
    if (
      packs <= FETCHED_OBJECTS_PACK_LIMIT ||
      names.some((name) => name.startsWith("multi-pack-index-") && name.endsWith(".bitmap"))
    ) {
      return;
    }
    // The header is "MIDX", four one-byte fields, then the big-endian count of packs it lists.
    const indexed = yield* Effect.scoped(
      Effect.gen(function* () {
        const file = yield* fileSystem.open(path.join(packDir, "multi-pack-index"), { flag: "r" });
        const header = new Uint8Array(12);
        if (Number(yield* file.read(header)) < header.length) return 0;
        const view = new DataView(header.buffer);
        return view.getUint32(0) === 0x4d_49_44_58 ? view.getUint32(8) : 0;
      }),
    ).pipe(Effect.orElseSucceed(() => 0));
    if (packs - indexed <= FETCHED_OBJECTS_PACK_LIMIT) return;
    // Git leaves the directory behind when it converts a chain to a single index.
    const chain = path.join(packDir, "multi-pack-index.d", "multi-pack-index-chain");
    if (yield* fileSystem.exists(chain)) return;
    // A running repack names its packs ".tmp-*" and renames or deletes them when it ends. Git would
    // index them too, then report objects the index places in them as missing.
    const indexes = names.filter((name) => name.endsWith(".idx") && !name.startsWith(".tmp-"));
    yield* runGit(
      "GitVcsDriver.indexFetchedPacks",
      cwd,
      ["--git-dir", gitCommonDir, "multi-pack-index", "write", "--stdin-packs"],
      {
        stdin: indexes.map((name) => `${name}\n`).join(""),
        timeoutMs: Duration.toMillis(FETCHED_OBJECTS_REPACK_TIMEOUT),
        raisesOomScore: true,
      },
    );
  });

  // T3's Git never starts auto maintenance (`SERVER_GIT_CONFIG`), so nothing else packs what
  // background fetches add. A geometric repack merges loose objects and small packs and leaves
  // a large pack alone, unlike that maintenance's full rewrite. It corrupted repositories before
  // Git 2.37 and broke on alternates before 2.41; before 2.53 it fails in a partial clone.
  const repackFetchedObjects = Effect.fn("GitVcsDriver.repackFetchedObjects")(function* (
    gitCommonDir: string,
  ) {
    const cwd = path.basename(gitCommonDir) === ".git" ? path.dirname(gitCommonDir) : gitCommonDir;
    if (!(yield* gitAtLeast(cwd, 41))) return;
    // Only `git config` honors GIT_CONFIG. Read the same settings as repack and multi-pack-index.
    const env: NodeJS.ProcessEnv = { GIT_CONFIG: undefined };
    if (hostPlatform === "win32") {
      for (const key of Object.keys(yield* HostProcess.Environment)) {
        if (key.toUpperCase() === "GIT_CONFIG") env[key] = undefined;
      }
    }
    if (!(yield* gitAtLeast(cwd, 53))) {
      const { stdout: config } = yield* executeGit(
        "GitVcsDriver.repackFetchedObjects.config",
        cwd,
        [
          "--git-dir",
          gitCommonDir,
          "config",
          "--type=bool-or-str",
          "--get-regexp",
          "^(extensions\\.partialclone|remote\\..+\\.(promisor|partialclonefilter)|core\\.multipackindex)$",
        ],
        { allowNonZeroExit: true, env },
      );
      if (
        /^(extensions\.partialclone .|remote\..+\.(promisor true$|partialclonefilter ))/m.test(
          config,
        )
      ) {
        return yield* indexFetchedPacks(gitCommonDir, cwd, config);
      }
    }
    const counts = yield* runGitStdout("GitVcsDriver.repackFetchedObjects.count", cwd, [
      "--git-dir",
      gitCommonDir,
      "count-objects",
      "-v",
    ]);
    const packs = Number(/^packs: (\d+)$/m.exec(counts)?.[1] ?? 0);
    const loose = Number(/^count: (\d+)$/m.exec(counts)?.[1] ?? 0);
    if (packs <= FETCHED_OBJECTS_PACK_LIMIT && loose <= FETCHED_OBJECTS_LOOSE_LIMIT) return;
    const { stdout: ownThreshold } = yield* executeGit(
      "GitVcsDriver.repackFetchedObjects.bigFileThreshold",
      cwd,
      ["--git-dir", gitCommonDir, "config", "--get", "core.bigFileThreshold"],
      { allowNonZeroExit: true, env },
    );
    yield* runGit(
      "GitVcsDriver.repackFetchedObjects",
      cwd,
      [
        ...(ownThreshold.trim() === ""
          ? ["-c", `core.bigFileThreshold=${FETCHED_OBJECTS_BIG_FILE_THRESHOLD}`]
          : []),
        "--git-dir",
        gitCommonDir,
        "repack",
        "-d",
        "-l",
        "-q",
        "--geometric=2",
      ],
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
    const envKeys = (name: string) =>
      hostPlatform === "win32"
        ? Object.keys(hostEnv)
            .filter((key) => key.toUpperCase() === name)
            .sort()
        : [name];
    const inherited = (name: string) => hostEnv[envKeys(name)[0] ?? name];
    const override = (name: string, value: string | undefined) =>
      Object.fromEntries([...envKeys(name), name].map((key) => [key, value]));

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
      // `git config` starts no hooks, so listing them to turn them off would only add a process.
    }).pipe(Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "all" }));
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
    const executable = (hostPlatform === "win32" ? legacy?.replaceAll("\\", "/") : legacy) ?? "ssh";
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
      // Git's own opt-outs from moving `<remote>/HEAD` on fetch; "create" and "always" still follow.
      const follow = yield* runGitStdout(
        "GitVcsDriver.refreshRemoteHead",
        fetchCwd,
        [...gitDirArgs, "config", "--get", `remote.${remoteName}.followRemoteHEAD`],
        true,
      ).pipe(Effect.map(trimAsciiWhitespace));
      if (follow === "never" || follow === "warn" || follow.startsWith("warn-if-not-")) {
        pendingRemoteDefaultBranches.delete(key);
        return;
      }
      const before = yield* resolveDefaultBranchName(fetchCwd, remoteName, gitDirArgs);
      // `set-head --auto` rewrites `<remote>/HEAD` and appends to its reflog even when the
      // default is unchanged, so every poll would dirty the repository. Ask first.
      const remoteHead = yield* executeGit(
        "GitVcsDriver.refreshRemoteHead",
        fetchCwd,
        [...gitDirArgs, "ls-remote", "--symref", "--", remoteName, "HEAD"],
        {
          allowNonZeroExit: true,
          env: { ...(yield* upstreamRefreshEnvironment), ...backgroundSshEnv },
          timeoutMs: Duration.toMillis(STATUS_UPSTREAM_REFRESH_TIMEOUT),
        },
      );
      if (remoteHead.exitCode !== 0) return;
      const remoteDefault = /^ref: refs\/heads\/(.+)\tHEAD$/m.exec(remoteHead.stdout)?.[1];
      if (remoteDefault === before) {
        pendingRemoteDefaultBranches.delete(key);
        return;
      }
      if (remoteDefault !== undefined) {
        // Fails without writing when the remote's new default has not been fetched yet.
        const setHead = yield* executeGit(
          "GitVcsDriver.refreshRemoteHead",
          fetchCwd,
          [...gitDirArgs, "remote", "set-head", "--", remoteName, remoteDefault],
          { allowNonZeroExit: true },
        );
        if (setHead.exitCode === 0) {
          pendingRemoteDefaultBranches.delete(key);
        } else if (pendingRemoteDefaultBranches.get(key) !== remoteDefault) {
          // Fetch this default on the next scoped poll, then run `set-head` right after it.
          pendingRemoteDefaultBranches.delete(key);
          pendingRemoteDefaultBranches.set(key, remoteDefault);
          if (pendingRemoteDefaultBranches.size > STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY) {
            const oldestKey = pendingRemoteDefaultBranches.keys().next().value;
            if (oldestKey !== undefined) pendingRemoteDefaultBranches.delete(oldestKey);
          }
          statusFetchMissingRefs.get(key)?.delete(`refs/heads/${remoteDefault}`);
          remoteHeadRefreshedAt.delete(key);
        } else if (backgroundSshEnv !== undefined) {
          // Retry fetch still did not populate `<remote>/<remoteDefault>` (e.g. custom mapping);
          // drop the pending entry so polls do not keep requesting an unmapped default.
          pendingRemoteDefaultBranches.delete(key);
        }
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
            env: { ...(yield* upstreamRefreshEnvironment), ...backgroundSshEnv },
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

  // Every background fetch runs this one file. The directory is named after its contents, so another
  // T3 version on the same state directory keeps its own.
  const statusFetchHookPath = yield* Effect.cached(
    Effect.suspend(() => sha256Hex(STATUS_FETCH_HOOK)).pipe(
      Effect.map((digest) =>
        path.join(stateDir, "fetch-hooks", digest.slice(0, 16), "reference-transaction"),
      ),
    ),
  );
  const statusFetchHook = Effect.gen(function* () {
    const hook = yield* statusFetchHookPath;
    const hooks = path.dirname(hook);
    const parent = path.dirname(hooks);
    const userId = yield* HostProcess.UserId;
    // Nobody else may choose what the server runs: a real entry of its own user, no link.
    const isOurs = (entry: string, type: FileSystem.File.Type) =>
      fileSystem.lstat(entry).pipe(
        Effect.map(
          (info) =>
            info.type === type &&
            (hostPlatform === "win32" ||
              ((info.mode & 0o522) === 0o500 && Option.getOrUndefined(info.uid) === userId)),
        ),
        Effect.orElseSucceed(() => false),
      );
    const folders = Effect.forEach([parent, hooks], (entry) => isOurs(entry, "Directory"));
    if ((yield* folders).includes(false)) {
      yield* fileSystem.makeDirectory(hooks, { recursive: true, mode: 0o700 });
      if ((yield* folders).includes(false)) return null;
    }
    const contents = fileSystem.readFileString(hook).pipe(Effect.orElseSucceed(() => null));
    if ((yield* isOurs(hook, "File")) && (yield* contents) === STATUS_FETCH_HOOK) return hook;
    // Renamed into place ready to run: Git skips a hook it may not execute and moves the refs all
    // the same, and another fetch may be about to start this one.
    const staged = yield* fileSystem.makeTempFileScoped({ directory: parent });
    yield* fileSystem.writeFileString(staged, STATUS_FETCH_HOOK);
    yield* fileSystem.chmod(staged, 0o755);
    yield* fileSystem.rename(staged, hook);
    return hook;
  }).pipe(
    Effect.scoped,
    Effect.orElseSucceed(() => null),
  );

  const fetchRemoteForStatus = Effect.fn("GitVcsDriver.fetchRemoteForStatus.wait")(function* (
    gitCommonDir: string,
    remoteName: string,
  ) {
    const key = `${gitCommonDir}\0${remoteName}`;
    const fetchCwd =
      path.basename(gitCommonDir) === ".git" ? path.dirname(gitCommonDir) : gitCommonDir;
    const gitDirArgs = ["--git-dir", gitCommonDir];
    // Source-only refspecs let Git apply the remote's configured fetch mapping.
    const fetchArgs = (mode: "--dry-run" | "--quiet", refs: readonly string[]) => [
      ...gitDirArgs,
      "fetch",
      mode,
      "--no-tags",
      // FETCH_HEAD is written without a lock; overlapping a user's `git pull` makes that pull fail.
      "--no-write-fetch-head",
      "--",
      remoteName,
      ...refs,
    ];
    const objectsPath = path.join(gitCommonDir, "objects");
    const fetchOptions = {
      fallbackErrorDetail: "Background Git fetch exited with a non-zero status.",
      timeoutMs: Duration.toMillis(STATUS_UPSTREAM_FETCH_TIMEOUT),
    };
    const filterCachedMissingRefs = (refs: readonly string[], now: number) => {
      const missing = statusFetchMissingRefs.get(key);
      if (missing === undefined) return refs;
      for (const [ref, expiresAt] of missing) {
        if (expiresAt <= now) missing.delete(ref);
      }
      if (missing.size === 0) {
        statusFetchMissingRefs.delete(key);
        return refs;
      }
      return refs.filter((ref) => !missing.has(ref));
    };
    const recordMissingRefs = (refs: readonly string[], now: number) => {
      if (refs.length === 0) return;
      const missing = statusFetchMissingRefs.get(key) ?? new Map<string, number>();
      statusFetchMissingRefs.delete(key);
      statusFetchMissingRefs.set(key, missing);
      if (statusFetchMissingRefs.size > STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY) {
        const oldestKey = statusFetchMissingRefs.keys().next().value;
        if (oldestKey !== undefined) statusFetchMissingRefs.delete(oldestKey);
      }
      const expiresAt = now + Duration.toMillis(STATUS_FETCH_MISSING_REF_TTL);
      for (const ref of refs) {
        missing.delete(ref);
        missing.set(ref, expiresAt);
      }
      while (missing.size > STATUS_FETCH_MISSING_REF_REPO_LIMIT) {
        const oldestRef = missing.keys().next().value;
        if (oldestRef === undefined) break;
        missing.delete(oldestRef);
      }
    };
    // Only `git config` honors GIT_CONFIG; `git fetch` reads the normal config stack.
    const clearGitConfigEnv = Effect.map(HostProcess.Environment, (hostEnv): NodeJS.ProcessEnv => {
      if (hostPlatform !== "win32") return { GIT_CONFIG: undefined };
      const cleared: NodeJS.ProcessEnv = { GIT_CONFIG: undefined };
      for (const envKey of Object.keys(hostEnv)) {
        if (envKey.toUpperCase() === "GIT_CONFIG") cleared[envKey] = undefined;
      }
      return cleared;
    });
    // Untraced helpers below: each Git call opens its own client span inside fetchRemoteForStatus.
    const readStatusFetchRefs = Effect.fnUntraced(function* () {
      const configEnv = yield* clearGitConfigEnv;
      const forEachRefArgs = [
        ...gitDirArgs,
        "for-each-ref",
        `--format=${STATUS_FETCH_REF_FORMAT}`,
        "refs/heads/",
        `refs/remotes/${remoteName}/HEAD`,
        ...DEFAULT_BASE_BRANCH_CANDIDATES.map((name) => `refs/remotes/${remoteName}/${name}`),
      ];
      const configArgs = [
        ...gitDirArgs,
        "config",
        "--null",
        "--get-regexp",
        STATUS_FETCH_CONFIG_PATTERN,
      ];
      const [localRefs, config] = yield* Effect.all(
        [
          executeGit("GitVcsDriver.fetchRemoteForStatus.refs", fetchCwd, forEachRefArgs, {
            fallbackErrorDetail: "Git could not list local branches for background fetch.",
            maxOutputBytes: 16 * 1024 * 1024,
          }),
          // Exits 1 when no branch records a base and no remote URL matches.
          executeGit("GitVcsDriver.fetchRemoteForStatus.config", fetchCwd, configArgs, {
            allowNonZeroExit: true,
            env: configEnv,
            fallbackErrorDetail: "Git could not read branch bases for background fetch.",
            maxOutputBytes: 16 * 1024 * 1024,
          }),
        ],
        { concurrency: 2 },
      );
      if (localRefs.stdoutTruncated) {
        return yield* new GitCommandError({
          ...gitCommandContext({
            operation: "GitVcsDriver.fetchRemoteForStatus.refs",
            cwd: fetchCwd,
            args: forEachRefArgs,
          }),
          detail: "Git returned too many local branches for background fetch.",
        });
      }
      const configStdout =
        config.exitCode === 1 && config.stdout === ""
          ? ""
          : config.exitCode === 0 && !config.stdoutTruncated
            ? config.stdout
            : null;
      if (configStdout === null) {
        return yield* new GitCommandError({
          ...gitCommandContext({
            operation: "GitVcsDriver.fetchRemoteForStatus.config",
            cwd: fetchCwd,
            args: configArgs,
          }),
          detail: "Git could not read branch bases for background fetch.",
          ...(config.exitCode === null ? {} : { exitCode: config.exitCode }),
        });
      }
      return statusFetchRefs(
        localRefs.stdout,
        configStdout,
        remoteName,
        pendingRemoteDefaultBranches.get(key) ?? null,
      );
    });
    const isStatusFetchPruneEnabled = Effect.fnUntraced(function* () {
      const configEnv = yield* clearGitConfigEnv;
      const remotePrune = yield* executeGit(
        "GitVcsDriver.fetchRemoteForStatus.pruneConfig",
        fetchCwd,
        [...gitDirArgs, "config", "--bool", "--get", `remote.${remoteName}.prune`],
        { allowNonZeroExit: true, env: configEnv },
      );
      if (remotePrune.exitCode === 0) return trimAsciiWhitespace(remotePrune.stdout) === "true";
      const fetchPrune = yield* executeGit(
        "GitVcsDriver.fetchRemoteForStatus.pruneConfig",
        fetchCwd,
        [...gitDirArgs, "config", "--bool", "--get", "fetch.prune"],
        { allowNonZeroExit: true, env: configEnv },
      );
      return fetchPrune.exitCode === 0 && trimAsciiWhitespace(fetchPrune.stdout) === "true";
    });
    const deleteDirectTrackingRef = Effect.fnUntraced(function* (trackingRef: string) {
      // Never dereference symbolic refs (such as `<remote>/HEAD` or a user symref).
      const inspected = yield* executeGit(
        "GitVcsDriver.fetchRemoteForStatus.pruneCheck",
        fetchCwd,
        [
          ...gitDirArgs,
          "for-each-ref",
          "--format=%(refname)%00%(symref)%00%(objectname)",
          "--",
          trackingRef,
        ],
        { allowNonZeroExit: true },
      );
      if (inspected.exitCode !== 0) return false;
      for (const line of inspected.stdout.split(/\r?\n/)) {
        if (line.length === 0) continue;
        const [refName = "", symref = "", oid = ""] = line.split("\0");
        if (refName !== trackingRef) continue;
        if (symref.length > 0 || oid.length === 0) return false;
        const deleted = yield* executeGit(
          "GitVcsDriver.fetchRemoteForStatus.pruneDelete",
          fetchCwd,
          [...gitDirArgs, "update-ref", "--no-deref", "-d", trackingRef, oid],
          { allowNonZeroExit: true },
        );
        return deleted.exitCode === 0;
      }
      return false;
    });
    const pruneMissingRemoteRefs = Effect.fnUntraced(function* (
      missing: readonly string[],
      fetchRefspecs: readonly string[],
    ) {
      if (
        missing.length === 0 ||
        fetchRefspecs.length === 0 ||
        !(yield* isStatusFetchPruneEnabled())
      ) {
        return false;
      }
      let pruned = false;
      for (const ref of missing) {
        for (const trackingRef of resolveRemoteTrackingRefs(ref, fetchRefspecs)) {
          if (yield* deleteDirectTrackingRef(trackingRef)) pruned = true;
        }
      }
      return pruned;
    });
    // A failed or killed fetch leaves its partial `tmp_pack_*` behind, and nothing tells it apart
    // from another Git process's. So the download goes to a directory only this fetch writes to,
    // named like Git's own quarantine so `git gc` prunes one a crash left. Refs must not point at
    // objects the repository does not hold yet.
    let keepPrivateObjects = false;
    const isolatedFetch = Effect.acquireUseRelease(
      fileSystem.makeTempDirectory({ directory: objectsPath, prefix: "tmp_objdir-t3code-" }),
      Effect.fnUntraced(function* (privateObjects) {
        const sshEnv = yield* statusFetchSshEnv(fetchCwd, gitCommonDir);
        const { refs: wanted, fetchRefspecs } = yield* readStatusFetchRefs();
        const refs = filterCachedMissingRefs(wanted, yield* Clock.currentTimeMillis);
        if (refs.length === 0) return sshEnv;
        const batches: Array<readonly string[]> = [];
        for (let start = 0; start < refs.length; start += STATUS_FETCH_REFSPEC_BATCH) {
          batches.push(refs.slice(start, start + STATUS_FETCH_REFSPEC_BATCH));
        }
        const refreshEnv = yield* upstreamRefreshEnvironment;
        // We clear inherited GIT_ALTERNATE_OBJECT_DIRECTORIES. Only this file can start
        // an alternates chain, and Git must resolve it again if a nested alternate changes.
        const hasAlternates = yield* fileSystem
          .exists(path.join(objectsPath, "info", "alternates"))
          .pipe(Effect.orElseSucceed(() => true));
        const objectDirectories = hasAlternates
          ? yield* runGitStdout("GitVcsDriver.fetchRemoteForStatus.alternates", fetchCwd, [
              ...gitDirArgs,
              "count-objects",
              "-v",
            ])
          : "";
        // Git for Windows starts hooks with its own sh, which reads forward slashes.
        const hookPath = (directory: string) =>
          hostPlatform === "win32" ? directory.replaceAll("\\", "/") : directory;
        const options = (writableObjects: string) => ({
          ...fetchOptions,
          env: {
            ...refreshEnv,
            ...sshEnv,
            T3CODE_FETCHED_OBJECTS: hookPath(writableObjects),
            T3CODE_REPOSITORY_OBJECTS: hookPath(objectsPath),
            ...privateObjectDirectoryEnv(writableObjects, objectsPath, objectDirectories),
          },
        });
        const gitResultError = (
          operation: string,
          args: readonly string[],
          result: GitVcsDriver.ExecuteGitResult,
          detail = fetchOptions.fallbackErrorDetail,
        ) => {
          const reason = classifyGitFailure(result.stderr);
          return new GitCommandError({
            ...gitCommandContext({ operation, cwd: fetchCwd, args }),
            ...(reason === null ? {} : { reason }),
            detail,
            ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
            stdoutLength: result.stdout.length,
            stderrLength: result.stderr.length,
          });
        };
        let prunedAny = false;
        const listRemoteHeads = Effect.fnUntraced(function* (patterns: readonly string[]) {
          const args = [...gitDirArgs, "ls-remote", "--heads", "--", remoteName, ...patterns];
          const listed = yield* executeGitWithStableDiagnostics(
            "GitVcsDriver.fetchRemoteForStatus.lsRemote",
            fetchCwd,
            args,
            {
              ...fetchOptions,
              allowNonZeroExit: true,
              env: { ...refreshEnv, ...sshEnv },
              maxOutputBytes: 16 * 1024 * 1024,
            },
          );
          if (listed.exitCode !== 0 || listed.stdoutTruncated) {
            return yield* gitResultError(
              "GitVcsDriver.fetchRemoteForStatus.lsRemote",
              args,
              listed,
              listed.stdoutTruncated && listed.exitCode === 0
                ? "Background Git ls-remote output exceeded the limit."
                : fetchOptions.fallbackErrorDetail,
            );
          }
          return parseAdvertisedRemoteHeads(listed.stdout);
        });
        // A deleted remote branch fails the whole batch; ask the remote only on that error so
        // healthy polls avoid an extra round trip.
        const filterAdvertisedBatch = Effect.fnUntraced(function* (batch: readonly string[]) {
          const advertised = yield* listRemoteHeads(batch);
          const present = batch.filter((ref) => advertised.has(ref));
          const missing = batch.filter((ref) => !advertised.has(ref));
          const cachedMissing = statusFetchMissingRefs.get(key);
          if (cachedMissing !== undefined) {
            for (const ref of present) cachedMissing.delete(ref);
            if (cachedMissing.size === 0) statusFetchMissingRefs.delete(key);
          }
          recordMissingRefs(missing, yield* Clock.currentTimeMillis);
          if (yield* pruneMissingRemoteRefs(missing, fetchRefspecs)) prunedAny = true;
          return present;
        });
        // When pruning is enabled, a stale parent or child tracking ref (e.g. `origin/topic`
        // blocking `origin/topic/sub`) fails an explicit refspec fetch until pruned.
        const pruneConflictingTrackingRefs = Effect.fnUntraced(function* (
          batch: readonly string[],
        ) {
          if (fetchRefspecs.length === 0 || !(yield* isStatusFetchPruneEnabled())) return false;
          const trackingRefs = batch.flatMap((ref) =>
            resolveRemoteTrackingRefs(ref, fetchRefspecs),
          );
          const queries = conflictingRemoteRefQueries(trackingRefs);
          if (queries.length === 0) return false;
          const existing = yield* executeGit(
            "GitVcsDriver.fetchRemoteForStatus.conflictCheck",
            fetchCwd,
            [
              ...gitDirArgs,
              "for-each-ref",
              "--format=%(refname)%00%(symref)%00%(objectname)",
              "--",
              ...queries,
            ],
            { allowNonZeroExit: true, maxOutputBytes: 16 * 1024 * 1024 },
          );
          if (existing.exitCode !== 0 || existing.stdoutTruncated) return false;
          const candidates: Array<{
            readonly trackingRef: string;
            readonly oid: string;
            readonly sourceRef: string;
          }> = [];
          for (const line of existing.stdout.split(/\r?\n/)) {
            if (line.length === 0) continue;
            const [refName = "", symref = "", oid = ""] = line.split("\0");
            if (symref.length > 0 || oid.length === 0) continue;
            const sourceRef = resolveRemoteSourceRef(refName, fetchRefspecs);
            if (sourceRef !== null) candidates.push({ trackingRef: refName, oid, sourceRef });
          }
          if (candidates.length === 0) return false;
          const advertised = yield* listRemoteHeads(candidates.map((item) => item.sourceRef));
          let pruned = false;
          for (const candidate of candidates) {
            if (advertised.has(candidate.sourceRef)) continue;
            const deleted = yield* executeGit(
              "GitVcsDriver.fetchRemoteForStatus.pruneDelete",
              fetchCwd,
              [
                ...gitDirArgs,
                "update-ref",
                "--no-deref",
                "-d",
                candidate.trackingRef,
                candidate.oid,
              ],
              { allowNonZeroExit: true },
            );
            if (deleted.exitCode === 0) pruned = true;
          }
          if (pruned) prunedAny = true;
          return pruned;
        });
        const runFetchBatch = Effect.fnUntraced(function* (
          operation: string,
          buildArgs: (batchRefs: readonly string[]) => readonly string[],
          writableObjects: string,
          batch: readonly string[],
        ) {
          let currentRefs: readonly string[] = batch;
          let args = buildArgs(currentRefs);
          let result = yield* executeGitWithStableDiagnostics(operation, fetchCwd, args, {
            ...options(writableObjects),
            allowNonZeroExit: true,
          });
          if (result.exitCode !== 0 && isMissingRemoteRefFailure(result.stderr)) {
            const present = yield* filterAdvertisedBatch(currentRefs);
            if (present.length === 0) return { refs: present, result: null };
            currentRefs = present;
            args = buildArgs(currentRefs);
            result = yield* executeGitWithStableDiagnostics(operation, fetchCwd, args, {
              ...options(writableObjects),
              allowNonZeroExit: true,
            });
          }
          if (
            result.exitCode !== 0 &&
            isRefConflictFetchFailure(result.stderr) &&
            (yield* pruneConflictingTrackingRefs(currentRefs))
          ) {
            args = buildArgs(currentRefs);
            result = yield* executeGitWithStableDiagnostics(operation, fetchCwd, args, {
              ...options(writableObjects),
              allowNonZeroExit: true,
            });
          }
          if (result.exitCode !== 0) {
            return yield* gitResultError(operation, args, result);
          }
          return { refs: currentRefs, result };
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
        const hook = (yield* gitAtLeast(fetchCwd, 28)) ? yield* statusFetchHook : null;
        // Each refs invalidation republishes status and resets idle poll backoff, so a fetch that
        // moved nothing must not cause one.
        const refsMoved = path.join(privateObjects, "refs-moved");
        // Git skips a hook it may not execute (a noexec mount) and moves the refs all the same,
        // so the hook has to be seen to start first. Windows has no such permission.
        const hookStarts = (hook: string) =>
          hostPlatform === "win32"
            ? Effect.succeed(true)
            : commandSpawner
                .spawn(
                  ChildProcess.make(hook, [], {
                    cwd: privateObjects,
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
                  Effect.catchCause(() => Effect.succeed(false)),
                );
        // The stamp holds ctime: a mode that was changed and put back leaves no other trace.
        const hookState = (hook: string) =>
          Effect.tryPromise({
            try: async () => (await indexFileStamp(hook)).key,
            catch: () => null,
          }).pipe(Effect.orElseSucceed(() => null));
        const hookBefore = hook === null ? null : yield* hookState(hook);
        if (hook !== null && hookBefore !== null && (yield* hookStarts(hook))) {
          yield* Effect.forEach(
            batches,
            (batch) =>
              runFetchBatch(
                "GitVcsDriver.fetchRemoteForStatus",
                (batchRefs) => [
                  "-c",
                  `core.hooksPath=${path.dirname(hook)}`,
                  ...fetchArgs("--quiet", batchRefs),
                ],
                privateObjects,
                batch,
              ),
            { discard: true },
          ).pipe(
            Effect.onExit(
              Effect.fnUntraced(function* (exit) {
                // If the hook changed meanwhile, Git may have moved refs without running it.
                const hookSkipped = (yield* hookState(hook)) !== hookBefore;
                const refsMayHaveMoved =
                  hookSkipped ||
                  // A fetch may have moved some refs before returning an error.
                  Exit.isFailure(exit) ||
                  prunedAny ||
                  (yield* fileSystem.exists(refsMoved).pipe(Effect.orElseSucceed(() => true)));
                // Keeps what a failed fetch finished downloading, so the next poll need not again.
                yield* adoptPrivateObjects(privateObjects, objectsPath).pipe(
                  Effect.tapCause((cause) => {
                    // Moved refs may need these objects, and nothing else holds them.
                    keepPrivateObjects = hookSkipped;
                    return Effect.logWarning(
                      "Could not adopt a background Git fetch's objects",
                      { privateObjects, kept: hookSkipped },
                      cause,
                    );
                  }),
                  (adopt) => (hookSkipped ? adopt : Effect.ignoreCause(adopt)),
                  Effect.ensuring(refsMayHaveMoved ? invalidateRefs : Effect.void),
                );
              }),
            ),
          );
          return sshEnv;
        }
        let sealedObjects: string | null = null;
        let invalidated = false;
        yield* Effect.forEach(
          batches,
          (batch) =>
            Effect.gen(function* () {
              const downloaded = yield* runFetchBatch(
                "GitVcsDriver.fetchRemoteForStatus.download",
                (batchRefs) => fetchArgs("--dry-run", batchRefs),
                privateObjects,
                batch,
              );
              yield* adoptPrivateObjects(privateObjects, objectsPath);
              if (downloaded.result === null || !dryRunWouldMoveRefs(downloaded.result.stderr)) {
                return;
              }
              // This fetch may only move refs to objects the repository now holds. If the remote moved
              // on since the dry run it would download, so it gets an object directory where `pack` is
              // a file and every transfer is a pack: it then fails, moves nothing, and the next poll
              // downloads. Git reports the unreadable `pack` on stderr and carries on.
              if (sealedObjects === null) {
                sealedObjects = path.join(privateObjects, "sealed");
                yield* fileSystem.makeDirectory(sealedObjects);
                yield* fileSystem.writeFileString(path.join(sealedObjects, "pack"), "");
              }
              invalidated = true;
              yield* executeGit(
                "GitVcsDriver.fetchRemoteForStatus",
                fetchCwd,
                ["-c", "fetch.unpackLimit=1", ...fetchArgs("--quiet", downloaded.refs)],
                options(sealedObjects),
              ).pipe(Effect.ensuring(invalidateRefs));
            }),
          { discard: true },
        ).pipe(Effect.onExit(() => (prunedAny && !invalidated ? invalidateRefs : Effect.void)));
        return sshEnv;
      }),
      (privateObjects) =>
        fileSystem.remove(privateObjects, { recursive: true, force: true }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not remove a background Git fetch's object directory", cause),
          ),
          Effect.when(Effect.sync(() => !keepPrivateObjects)),
        ),
    ).pipe(
      // A background poll must not start the repository's hooks (e.g. reference-transaction).
      Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "none" }),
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
          Effect.tap(() =>
            Effect.sync(() => {
              statusRemoteRefreshFailures.delete(key);
            }),
          ),
          Effect.tap((sshEnv) => refreshRemoteHead(gitCommonDir, remoteName, sshEnv)),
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

  const resolveGitCommonDirOutput = Effect.fn("resolveGitCommonDirOutput")(function* (
    cwd: string,
    commonDirOutput: string,
  ) {
    // Git reports relative paths from the physical cwd, which can differ from a symlink.
    const physicalCwd = yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => cwd));
    const resolvedGitCommonDir = path.isAbsolute(commonDirOutput)
      ? path.normalize(commonDirOutput)
      : path.resolve(physicalCwd, commonDirOutput);
    return yield* fileSystem
      .realPath(resolvedGitCommonDir)
      .pipe(Effect.orElseSucceed(() => resolvedGitCommonDir));
  });

  const readGitCommonDir = Effect.fn("readGitCommonDir")(function* (cwd: string) {
    const commonDirResult = yield* executeGitWithStableDiagnostics(
      "GitVcsDriver.resolveRepositoryPaths.commonDir",
      cwd,
      ["rev-parse", "--git-common-dir"],
      {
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

  // Git reports physical roots in the letter case on disk. On macOS, Effect's realPath follows
  // symlinks but keeps the case it was given, so a project saved in another case never matched.
  const resolvePhysicalCwd = (cwd: string) =>
    Effect.promise(() => NodeFS.promises.realpath(cwd).catch(() => null));

  const resolveRepositoryPathsUncached = Effect.fn("resolveRepositoryPathsUncached")(function* (
    cwd: string,
  ) {
    // Git startup can take several seconds under load, especially on managed Windows hosts.
    const layout = yield* executeGitWithStableDiagnostics(
      "GitVcsDriver.resolveRepositoryPaths.layout",
      cwd,
      ["rev-parse", "--git-common-dir", "--show-toplevel", "--absolute-git-dir"],
      { allowNonZeroExit: true },
    );
    // --show-toplevel fails outside a work tree (a bare repository), and a newline in any
    // path splits the output further; both fall back to separate reads.
    const fields = layout.stdout.replace(/\n$/, "").split("\n");
    const [commonDirOutput, worktreeRootOutput, gitDirOutput] =
      layout.exitCode === 0 && fields.length === 3 && fields.every((field) => field.length > 0)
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
    const physicalCwd = worktreeRoot === null ? null : yield* resolvePhysicalCwd(cwd);
    const isAtRepositoryRoot =
      worktreeRoot === null || physicalCwd === null
        ? undefined
        : path.relative(worktreeRoot, physicalCwd) === "";

    return {
      gitCommonDir,
      gitDir:
        gitDirOutput !== undefined && path.isAbsolute(gitDirOutput)
          ? path.normalize(gitDirOutput)
          : null,
      physicalCwd,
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
  // A project alias repointed to another checkout keeps its cached layout, so a cwd that now
  // resolves elsewhere reads its layout again before its branch and root are paired.
  const resolveCheckoutRepositoryPaths = Effect.fnUntraced(function* (
    cwd: string,
    refresh = false,
  ) {
    const repository = yield* resolveRepositoryPaths(cwd, refresh);
    if (repository?.physicalCwd == null) return repository;
    const physicalCwd = yield* resolvePhysicalCwd(cwd);
    if (physicalCwd === null || physicalCwd === repository.physicalCwd) return repository;
    const cacheKey = normalizeRepositoryPathsCacheKey(cwd);
    yield* Cache.invalidate(repositoryPathsRefreshCache, cacheKey);
    yield* Cache.invalidate(repositoryPathsCache, cacheKey);
    return yield* Cache.get(repositoryPathsCache, cacheKey);
  });

  const readBoundedMetadataFile = Effect.fnUntraced(function* (file: string, maxBytes: number) {
    const info = yield* fileSystem.lstat(file);
    return info.type === "File" && info.size <= BigInt(maxBytes)
      ? yield* fileSystem.readFileString(file)
      : null;
  });
  // Plain components only: no traversal, no reftable `.invalid` placeholder, no lock names.
  const isPlainRefComponent = (component: string) =>
    /^[\w-][\w+-]*(?:\.[\w+-]+)*$/.test(component) && !component.endsWith(".lock");
  type CheckoutLayout = Pick<
    GitRepositoryPaths,
    "gitDir" | "gitCommonDir" | "physicalCwd" | "worktreeRoot"
  >;
  const readCheckoutHead = Effect.fnUntraced(function* (cwd: string, repository: CheckoutLayout) {
    const { gitDir, physicalCwd, worktreeRoot } = repository;
    if (gitDir === null || physicalCwd === null || worktreeRoot === null) return undefined;
    // The cached layout belongs to the directory the cwd resolved to when it was read.
    if ((yield* resolvePhysicalCwd(cwd)) !== physicalCwd) return undefined;
    // Below the root, a repository created later in between owns the cwd; only Git sees it.
    if (path.relative(worktreeRoot, physicalCwd) !== "") return undefined;
    if ((yield* fileSystem.stat(physicalCwd)).type !== "Directory") return undefined;
    const dotGit = path.join(worktreeRoot, ".git");
    const dotGitType = (yield* fileSystem.lstat(dotGit)).type;
    const gitFile = dotGitType === "File" ? yield* readBoundedMetadataFile(dotGit, 4_096) : null;
    const linkedGitDir = gitFile === null ? undefined : /^gitdir: ([^\n]+)\n?$/.exec(gitFile)?.[1];
    const checkoutGitDir =
      dotGitType === "Directory"
        ? dotGit
        : linkedGitDir === undefined
          ? null
          : path.resolve(worktreeRoot, linkedGitDir);
    if (checkoutGitDir === null || path.normalize(checkoutGitDir) !== gitDir) return undefined;
    return yield* readBoundedMetadataFile(path.join(gitDir, "HEAD"), 4_096);
  });
  // Reads `ref: refs/heads/<name>` from this checkout's HEAD without starting Git, and only
  // when `symbolic-ref HEAD` would print it unchanged: the branch is a loose ref holding an
  // object ID, or has no loose file because it is packed or unborn (a packed ref is never
  // symbolic). Undefined defers every other layout or state to Git.
  const readCurrentBranchFromMetadata = Effect.fn("GitVcsDriver.readCurrentBranchFromMetadata")(
    function* (cwd: string, repository: CheckoutLayout, knownHead?: string) {
      const { gitCommonDir } = repository;
      const head = knownHead ?? (yield* readCheckoutHead(cwd, repository));
      if (!head) return undefined;
      const branch = /^ref: refs\/heads\/([^\n]+)\n?$/.exec(head)?.[1];
      const components = branch?.split("/") ?? [];
      if (branch === undefined || !components.every(isPlainRefComponent)) return undefined;
      const loose = yield* readBoundedMetadataFile(
        path.join(gitCommonDir, "refs", "heads", ...components),
        256,
      ).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined));
      if (loose === undefined) return branch;
      return loose !== null && /^(?:[\da-f]{40}|[\da-f]{64})\n?$/.test(loose) ? branch : undefined;
    },
    Effect.orElseSucceed(() => undefined),
  );
  const readLiveCurrentBranch = Effect.fnUntraced(function* (
    operation: string,
    cwd: string,
    repository: CheckoutLayout,
  ) {
    const branch = yield* readCurrentBranchFromMetadata(cwd, repository);
    return branch !== undefined ? branch : yield* readCurrentBranch(operation, cwd);
  });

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
    const repository = yield* resolveCheckoutRepositoryPaths(cwd);
    if (repository?.worktreeRoot == null) return null;
    // The cached branch outlives a checkout made outside T3 Code, so it is read fresh.
    const currentBranch = needsCurrentBranch
      ? yield* readLiveCurrentBranch("GitVcsDriver.review.currentBranch", cwd, repository)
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
    return yield* fetchRemoteForStatus(cacheKey.gitCommonDir, cacheKey.remoteName).pipe(
      Effect.as(true as const),
    );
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

  // Excluding checkpoint matches from Git's output still walks their loose refs on Windows.
  // Collect sibling prefixes, including custom ones, so Git can skip that directory entirely.
  // Untraced: readBranchPickerRefs' span covers both reads.
  const readPickerRefScope = Effect.fnUntraced(
    function* (cwd: string) {
      if (hostPlatform !== "win32") return null;
      const layout = yield* resolveRepositoryPaths(cwd);
      if (!layout?.gitDir) return null;
      const head = yield* readCheckoutHead(cwd, layout);
      if (!head) return null;
      const detached = /^(?:[a-f0-9]{40}|[a-f0-9]{64})\n?$/.test(head);
      // A symbolic branch can change targets without changing HEAD. Let Git resolve the chain.
      if (!detached && (yield* readCurrentBranchFromMetadata(cwd, layout, head)) === undefined)
        return null;
      const common = layout.gitCommonDir;
      if (yield* fileSystem.exists(path.join(common, "reftable"))) return null;
      const prefixes = new Set([
        "refs/heads",
        "refs/remotes",
        "refs/tags",
        "refs/replace",
        "refs/bisect",
        "refs/worktree",
        "refs/rewritten",
      ]);
      const parents = ["refs", "refs/t3", "refs/t3/orchestration-v2"];
      for (const parent of parents) {
        const entries = yield* fileSystem
          .readDirectory(path.join(common, parent))
          .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])));
        for (const name of entries) {
          const ref = parent + "/" + name;
          if (parents.includes(ref) || ref === CHECKPOINT_REFS_PREFIX) continue;
          if (!isPlainRefComponent(name)) return null;
          prefixes.add(ref);
        }
      }
      // Packed refs can have no corresponding loose directory.
      const packed = yield* readBoundedMetadataFile(
        path.join(common, "packed-refs"),
        1_048_576,
      ).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("")));
      if (packed === null) return null;
      for (const line of packed.split("\n")) {
        if (!line || line.startsWith("#") || line.startsWith("^")) continue;
        const ref = line.slice(line.indexOf(" ") + 1);
        if (ref.startsWith(CHECKPOINT_REFS_PREFIX_SLASH)) continue;
        // Match the same sibling as a loose ref. Asking Git for all of refs/t3 walks checkpoints.
        const parent = parents.findLast((dir) => ref.startsWith(dir + "/"));
        if (!parent) return null;
        const name = ref.slice(parent.length + 1).split("/", 1)[0];
        if (!name || !isPlainRefComponent(name)) return null;
        const prefix = parent + "/" + name;
        if (parents.includes(prefix) || prefix === CHECKPOINT_REFS_PREFIX) return null;
        prefixes.add(prefix);
      }
      // A checkout with many custom namespaces can exceed the Windows command line limit.
      if ([...prefixes].join(" ").length > 16_384) return null;
      return { head, detached, prefixes };
    },
    Effect.orElseSucceed(() => null),
  );

  const readBranchPickerRefs = Effect.fn("GitVcsDriver.readBranchPickerRefs")(
    function* (cwd: string) {
      // show-ref checks that every object exists, even for private checkpoints we discard.
      // Git 2.45+ can enumerate HEAD and refs together without opening their objects.
      const scope = yield* readPickerRefScope(cwd);
      const includeRootRefs = !scope && (yield* gitAtLeast(cwd, 45));
      const result = yield* executeGit(
        "GitVcsDriver.readBranchPickerRefs",
        cwd,
        scope
          ? ["for-each-ref", "--format=%(HEAD)%(objectname) %(refname)", ...scope.prefixes]
          : includeRootRefs
            ? [
                "for-each-ref",
                "--include-root-refs",
                "--format=%(objectname) %(refname)",
                `--exclude=${CHECKPOINT_REFS_PREFIX_SLASH}**`,
                "HEAD",
                "refs/",
              ]
            : ["show-ref", "--head"],
        {
          allowNonZeroExit: true,
          maxOutputBytes: REF_SNAPSHOT_MAX_OUTPUT_BYTES,
          // Keep source locations so traces are distinguishable from warnings about skipped refs.
          env: { GIT_TRACE_BARE: "0", GIT_TRACE2_BRIEF: "0", GIT_TRACE2_PERF_BRIEF: "0" },
        },
      );
      // Git can warn about skipped refs and still exit zero. Trace diagnostics share stderr.
      if (
        result.exitCode !== 0 ||
        result.stdoutTruncated ||
        (!result.stdout && !scope?.detached) ||
        result.stderrTruncated ||
        result.stderr.split(/\r?\n/).some((line) => {
          if (line === "" || /^\d{2}:\d{2}:\d{2}\.\d+\s+\S+:\d+\s+/.test(line)) return false;
          if (!line.startsWith("{")) return true;
          const record = decodeTrace2Record(line);
          return (
            Result.isFailure(record) ||
            typeof record.success.event !== "string" ||
            typeof record.success.sid !== "string"
          );
        })
      ) {
        return null;
      }
      const visibleRefs =
        scope || includeRootRefs ? result.stdout : filterPrivateCheckpointRefs(result.stdout);
      const marked = scope && /(?:^|\n)\*/.test(visibleRefs);
      // Git can miss a new namespace or mark a branch just before HEAD detaches.
      if (scope) {
        const after = yield* readPickerRefScope(cwd);
        if (
          !after ||
          after.head !== scope.head ||
          after.prefixes.size !== scope.prefixes.size ||
          !after.prefixes.isSubsetOf(scope.prefixes)
        )
          return null;
      }
      let identity = "";
      if (scope?.detached) {
        if (marked) return null;
        identity = scope.head;
      } else if (!marked) {
        // An unborn branch has no ref for %(HEAD) to mark.
        const symbolicHead = yield* executeGit(
          "GitVcsDriver.readBranchPickerRefs",
          cwd,
          ["symbolic-ref", "--quiet", "HEAD"],
          { allowNonZeroExit: true },
        );
        // Exit 1 means detached HEAD; other failures require a full status read.
        if (symbolicHead.exitCode !== 0 && (scope || symbolicHead.exitCode !== 1)) return null;
        identity = symbolicHead.stdout;
      }
      // Deepening a shallow clone changes ancestry without moving refs.
      const gitCommonDir = yield* resolveGitCommonDir(cwd);
      const shallowPath = path.join(gitCommonDir, "shallow");
      const shallow = (yield* fileSystem.exists(shallowPath))
        ? yield* fileSystem.readFileString(shallowPath)
        : "";
      return `${visibleRefs}\0${identity}\0${shallow}`;
    },
    Effect.orElseSucceed(() => null),
  );

  const lastRefSnapshotDigestByCwd = new Map<
    string,
    { readonly gitCommonDir: string; digest: string | null }
  >();
  const readRefSnapshot: GitVcsDriver.GitVcsDriver["Service"]["readRefSnapshot"] = Effect.fn(
    "GitVcsDriver.readRefSnapshot",
  )(
    function* (cwd, refs) {
      const gitCommonDir = yield* resolveGitCommonDir(cwd);
      const localRefs = refs ?? (yield* readBranchPickerRefs(cwd));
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
      const previousDigest = lastRefSnapshotDigestByCwd.get(cwd)?.digest;
      if (snapshotDigest === null || previousDigest !== snapshotDigest) {
        lastRefSnapshotDigestByCwd.delete(cwd);
        if (snapshotDigest !== null) {
          lastRefSnapshotDigestByCwd.set(cwd, { gitCommonDir, digest: snapshotDigest });
        }
        if (lastRefSnapshotDigestByCwd.size > REPOSITORY_PATHS_CACHE_CAPACITY) {
          const oldestCwd = lastRefSnapshotDigestByCwd.keys().next().value;
          if (oldestCwd !== undefined) lastRefSnapshotDigestByCwd.delete(oldestCwd);
        }
        yield* invalidateListRefsSnapshots(gitCommonDir, currentListRefsGeneration(gitCommonDir));
      }
      return previousDigest === null ? null : snapshot;
    },
    Effect.orElseSucceed(() => null),
  );

  // Returns the upstream remote name it read, or undefined when it did not read one.
  const refreshStatusUpstreamIfStale = Effect.fn("refreshStatusUpstreamIfStale")(function* (
    cwd: string,
    knownHeadRef?: string,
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
    yield* Cache.get(
      statusRemoteRefreshCache,
      new StatusRemoteRefreshCacheKey({ gitCommonDir, remoteName }),
    ).pipe(Effect.ignore);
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
      { allowNonZeroExit: true },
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

  const isAncestorRef = (cwd: string, ancestor: string, descendant: string) =>
    executeGit(
      "GitVcsDriver.resolvePublishedBranchRef.isAncestor",
      cwd,
      ["merge-base", "--is-ancestor", ancestor, descendant],
      { allowNonZeroExit: true },
    ).pipe(Effect.map((result) => result.exitCode === 0));

  // Deleting a branch also drops its `pushRemote`, so every remote is checked under the name a
  // push publishes to, and the full local name for a `branch.<name>.remote = .` publish.
  // The newest tip wins; diverged tips keep the push remote, then the primary, and the full name
  // before the stripped one, which for `origin/main` is the default branch.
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
    let published: string | null = null;
    const refNames = new Set<string>();
    for (const remoteName of [pushRemoteName, primaryRemoteName, ...remoteNames]) {
      if (remoteName === null || !remoteNames.includes(remoteName)) continue;
      refNames.add(`refs/remotes/${remoteName}/${branch}`);
      refNames.add(`refs/remotes/${remoteName}/${resolvePublishBranchName(branch, remoteName)}`);
    }
    for (const refName of refNames) {
      const exists = yield* executeGit(
        "GitVcsDriver.resolvePublishedBranchRef.hasCommit",
        cwd,
        ["rev-parse", "--verify", "--quiet", `${refName}^{commit}`],
        { allowNonZeroExit: true },
      ).pipe(Effect.map((result) => result.exitCode === 0));
      if (!exists) continue;
      if (
        published === null ||
        (!(yield* isAncestorRef(cwd, refName, published)) &&
          (yield* isAncestorRef(cwd, published, refName)))
      ) {
        published = refName;
      }
    }
    return published;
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
    function* (cwd: string, remoteName: string) {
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
        fetchUrl.endsWith("\n") && !fetchUrl.slice(0, -1).includes("\n") && pushUrls === fetchUrl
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
    const findMatchingRemote = (remoteFetchUrls: Map<string, string>) =>
      Array.from(remoteFetchUrls.entries()).find(
        ([, remoteUrl]) =>
          sourceControlDefinitions.repositoryKeyFromRemote(remoteUrl) === normalizedTargetUrl,
      )?.[0];

    const remoteFetchUrls = yield* listRemoteFetchUrls;
    const existing = findMatchingRemote(remoteFetchUrls);
    if (existing !== undefined) return existing;

    let remoteName = preferredName;
    let suffix = 1;
    while (remoteFetchUrls.has(remoteName)) {
      remoteName = `${preferredName}-${suffix}`;
      suffix += 1;
    }

    return yield* executeGitWithStableDiagnostics(
      "GitVcsDriver.ensureRemote.add",
      input.cwd,
      ["remote", "add", "--", remoteName, input.url],
      { writesSharedConfig: true },
    ).pipe(
      retryWhileConfigLocked,
      Effect.as(remoteName),
      // A parallel launch for the same fork may have added it since the listing above.
      Effect.catch((error) =>
        listRemoteFetchUrls.pipe(
          Effect.flatMap((current) => {
            const added = findMatchingRemote(current);
            return added === undefined ? Effect.fail(error) : Effect.succeed(added);
          }),
        ),
      ),
    );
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

  const readStatusDetailsRemote = Effect.fn("readStatusDetailsRemote")(function* (
    cwd: string,
    options: GitVcsDriver.GitRemoteStatusOptions = {},
    forPush = false,
  ) {
    const includeAheadOfDefault = options.includeAheadOfDefault !== false;
    const requireDivergence = forPush || options.requireUpstreamDivergence === true;
    // A checkout can change during a fetch. Read the branch after it for push decisions.
    if (requireDivergence && options.refreshUpstream !== false) yield* refreshStatusUpstream(cwd);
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
    if (!requireDivergence && options.refreshUpstream !== false) {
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
    const {
      upstreamRef: currentUpstreamRef,
      originDefault,
      atUpstream,
    } = upstreamRemoteName === ""
      ? { upstreamRef: null, originDefault: undefined, atUpstream: false }
      : yield* readCurrentUpstreamRefAndOriginDefault(cwd, statusBranch);
    let upstreamRef = currentUpstreamRef;
    // Trimming a remote that starts with Unicode whitespace can leave a leading slash.
    if (currentUpstreamRef?.startsWith("/")) {
      upstreamRef = (yield* resolveCurrentUpstream(cwd, currentUpstreamRef))?.upstreamRef ?? null;
    }
    let aheadCount = 0;
    let behindCount = 0;

    if (upstreamRef && (requireDivergence || !atUpstream)) {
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
      const counts = /^(\d+)\s+(\d+)$/.exec(divergence.stdout.trim());
      if (divergence.exitCode === 0 && counts) {
        aheadCount = Number(counts[1]);
        behindCount = Number(counts[2]);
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
    } else if (!upstreamRef && branch && (includeAheadOfDefault || forPush)) {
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
      const configEnv: NodeJS.ProcessEnv =
        hostPlatform === "win32"
          ? Object.fromEntries(
              [
                ...Object.keys(env).filter((key) => key.toUpperCase() === "GIT_CONFIG"),
                "GIT_CONFIG",
              ].map((key) => [key, undefined]),
            )
          : { GIT_CONFIG: undefined };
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
      if (refreshUpstream) {
        yield* refreshStatusUpstreamIfStale(
          cwd,
          branch === null ? "" : `refs/heads/${branch}`,
        ).pipe(Effect.ignoreCause({ log: true }));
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

  const indexStampOf = ({ dev, ino, size, mtimeNs, ctimeNs }: NodeFS.BigIntStats) => ({
    size,
    mtimeNs,
    ctimeNs,
    key: `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`,
  });
  // Every status read stats the index, and a slow or network disk can take seconds to answer.
  // Asynchronous, so that only this read waits and not the whole server.
  const indexFileStamp = async (file: string) =>
    indexStampOf(await NodeFS.promises.stat(file, { bigint: true }));
  const lockedIndexKey = (file: string) =>
    indexStampOf(NodeFS.statSync(file, { bigint: true })).key;

  const INDEX_REFRESH_SLOW_READ_MS = 200;
  // Only stat calls already take seconds over a drive mount, so wait until a read nears its timeout.
  const DRIVE_INDEX_REFRESH_SLOW_READ_MS = 20_000;
  // Once an index is refreshed, repeating copy + `update-index --refresh` while `.git/index` is
  // unchanged is a no-op unless a slow clean filter re-hashes a newly touched file. Waiting for
  // the next whole second avoids whole-second ctime ambiguity on builds that ignore ctime nsec.
  const refreshedIndexKeys = new Map<
    string,
    { readonly key: string; readonly recordedAtSec: number }
  >();
  const recordRefreshedIndexKey = (indexPath: string, key: string, recordedAtSec: number) => {
    refreshedIndexKeys.delete(indexPath);
    refreshedIndexKeys.set(indexPath, { key, recordedAtSec });
    if (refreshedIndexKeys.size > STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY) {
      const oldestKey = refreshedIndexKeys.keys().next().value;
      if (oldestKey !== undefined) refreshedIndexKeys.delete(oldestKey);
    }
  };

  // Puts `copyPath` in the index's place under index.lock, unless the index changed since
  // `expectedKey`. Returns the new index's key.
  const replaceIndex = <E>(
    copyPath: string,
    indexPath: string,
    expectedKey: string,
    onFailure: (cause: unknown) => E,
  ) => {
    const lockPath = `${indexPath}.lock`;
    let heldLock: string | undefined;
    return Effect.try({
      // Synchronous, so a busy event loop cannot stretch the time a Git command finds the lock.
      try: () => {
        const lock = NodeFS.openSync(lockPath, "wx");
        try {
          try {
            heldLock = indexLockIdentity(NodeFS.fstatSync(lock, { bigint: true }));
          } finally {
            NodeFS.closeSync(lock);
          }
          if (lockedIndexKey(indexPath) !== expectedKey) return undefined;
          // Rename the copy to keep its timestamp and avoid a shared inode.
          NodeFS.renameSync(copyPath, indexPath);
          return lockedIndexKey(indexPath);
        } finally {
          NodeFS.rmSync(lockPath, { force: true });
          heldLock = undefined;
        }
      },
      catch: onFailure,
    }).pipe(
      Effect.ensuring(
        Effect.suspend(() =>
          heldLock === undefined ? Effect.void : releaseIndexLock(lockPath, heldLock),
        ),
      ),
    );
  };

  // Refresh a private copy so status reads can save stale stat data without holding index.lock
  // while Git re-hashes files. Hard links and byte-identical swaps can both wake the index watcher.
  let indexRefreshCopies = 0;
  const saveIndexRefresh = Effect.fn("GitVcsDriver.statusDetails.saveIndexRefresh")(function* (
    cwd: string,
    indexPath: string,
    env: NodeJS.ProcessEnv | undefined,
    mayReuse: boolean,
    timeoutMs?: number,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const nowSec = Math.floor(now / 1000);
    const cachedRefresh = mayReuse ? refreshedIndexKeys.get(indexPath) : undefined;
    const skipped =
      cachedRefresh !== undefined &&
      nowSec > cachedRefresh.recordedAtSec &&
      (yield* Effect.tryPromise({
        try: async () => cachedRefresh.key === (await indexFileStamp(indexPath)).key,
        catch: () => false,
      }).pipe(Effect.orElseSucceed(() => false)));
    if (skipped) return true;

    const saveFailed = (cause: unknown) =>
      new GitCommandError({
        operation: "GitVcsDriver.statusDetails.saveIndexRefresh",
        command: "swap refreshed index",
        cwd,
        detail: "Failed to save the refreshed index.",
        cause,
      });
    yield* Effect.acquireUseRelease(
      Effect.tryPromise({
        try: async () => {
          const original = await indexFileStamp(indexPath);
          const copyPath = indexRefreshCopyPath(indexPath, now, ++indexRefreshCopies);
          await NodeFS.promises.copyFile(indexPath, copyPath, NodeFS.constants.COPYFILE_EXCL);
          return { copyPath, original };
        },
        catch: saveFailed,
      }),
      ({ copyPath, original }) =>
        Effect.gen(function* () {
          const copied = yield* Effect.tryPromise({
            try: async () => {
              // A newer timestamp can make Git trust racily clean entries. Round down again
              // to whole seconds if the filesystem rounds the subsecond timestamp up.
              const mtime = Number(original.mtimeNs / 1000n) / 1e6;
              await NodeFS.promises.utimes(copyPath, mtime, mtime);
              const copied = await indexFileStamp(copyPath);
              if (copied.mtimeNs <= original.mtimeNs) return copied;
              const seconds = Math.floor(mtime);
              await NodeFS.promises.utimes(copyPath, seconds, seconds);
              return indexFileStamp(copyPath);
            },
            catch: saveFailed,
          });
          if (copied.mtimeNs > original.mtimeNs) return;
          const refreshResult = yield* executeGit(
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
            { allowNonZeroExit: true, timeoutMs, env: { ...env, GIT_INDEX_FILE: copyPath } },
          );
          if (refreshResult.exitCode !== 0 && refreshResult.exitCode !== 1) return;
          const refreshed = yield* Effect.tryPromise({
            try: () => indexFileStamp(copyPath),
            catch: saveFailed,
          });
          const recordedAtSec = Math.floor((yield* Clock.currentTimeMillis) / 1000);
          if (refreshed.key === copied.key) {
            recordRefreshedIndexKey(indexPath, original.key, recordedAtSec);
            return;
          }
          // A size change can mean Git dropped an extension.
          if (refreshed.size !== original.size) return;
          const [refreshedBytes, currentBytes] = yield* Effect.all(
            [fileSystem.readFile(copyPath), fileSystem.readFile(indexPath)],
            { concurrency: 2 },
          );
          if (Buffer.compare(refreshedBytes, currentBytes) === 0) {
            // Git re-reads files stamped in the index's own second on every status and diff.
            // Only a rewrite past that second helps. A repeat would wake our own watcher.
            const second = original.mtimeNs / 1_000_000_000n;
            if (
              !mayReuse ||
              currentBytes.length > IN_PROCESS_INDEX_MAX_BYTES ||
              inspectIndex(currentBytes)?.newestMtimeSeconds !== Number(second)
            ) {
              recordRefreshedIndexKey(indexPath, original.key, recordedAtSec);
              return;
            }
            // The copy's ctime precedes Git's reads. If Git started in the index's second,
            // an edit after it read a file can still match all the stats it saves.
            if (copied.ctimeNs / 1_000_000_000n <= second) return;
          }
          const key = yield* replaceIndex(copyPath, indexPath, original.key, saveFailed);
          if (key !== undefined) recordRefreshedIndexKey(indexPath, key, recordedAtSec);
        }),
      ({ copyPath }) =>
        removeIndexRefreshCopy(copyPath).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
        ),
    ).pipe(Effect.ignore({ log: "Debug" }));
    return false;
  });

  const isDefaultRefName = (name: string | null, base: string | null) =>
    name !== null && (name === base || (base === null && (name === "main" || name === "master")));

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

  // Review already has blob IDs. Status only requests numstat, so look up the base of
  // a UTF-16 candidate without adding raw records to every poll.
  const utf16Blobs = yield* Cache.makeWith(
    Effect.fn("GitVcsDriver.utf16Blob")(function* ({
      cwd,
      ref,
      file,
      limit,
    }: {
      cwd: string;
      ref: string;
      file: string | undefined;
      limit: number;
    }) {
      let oid = ref;
      if (file !== undefined) {
        const entry = yield* runGitStdout("GitVcsDriver.utf16Base", cwd, [
          "--literal-pathspecs",
          "ls-tree",
          "-z",
          ref,
          "--",
          file,
        ]);
        if (!entry) return { text: "", size: 0 };
        const match = /^100[0-7]{3} blob ([a-f0-9]+)\t/.exec(entry);
        if (!match) return { text: null, size: 0 };
        oid = match[1]!;
      }
      let size = 0;
      const result = yield* executeGit("GitVcsDriver.utf16Blob", cwd, ["cat-file", "blob", oid], {
        maxOutputBytes: limit,
        appendTruncationMarker: true,
        stopAtOutputLimit: true,
        decodeStdout: (bytes) => {
          size = bytes.byteLength;
          return size === 0 ? "" : (decodeUtf16(bytes) ?? "\0");
        },
      });
      return {
        text: result.stdoutTruncated || result.stdout === "\0" ? null : result.stdout,
        size,
      };
    }),
    {
      capacity: UTF16_REVIEW_CANDIDATE_LIMIT,
      timeToLive: (exit, key) =>
        Exit.isSuccess(exit) && key.ref !== "HEAD" ? Duration.seconds(30) : Duration.zero,
    },
  );

  const convertUtf16Files = Effect.fn("GitVcsDriver.convertUtf16Files")(function* (
    cwd: string,
    parsed: ParsedReviewNumstat,
    options: {
      base?: string | null;
      stagedDeletions?: ReadonlySet<string> | undefined;
      commit?: boolean;
      ignoreWhitespace?: boolean;
      includePatch?: boolean;
      deferredPaths?: Set<string>;
      confirmedContent?: (file: ReviewDiffFileStat) => Uint8Array | string | undefined;
    },
  ) {
    const patches = new Map<string, string>();
    let remaining = REVIEW_FILE_FINGERPRINT_TOTAL_BYTES;
    // Charge raw bytes, including the BOM and blobs that turn out to be binary.
    const readBlob = Effect.fnUntraced(function* (ref: string, file?: string) {
      if (remaining <= 0) return null;
      const limit = Math.min(remaining, REVIEW_FILE_FINGERPRINT_MAX_BYTES);
      const blob = yield* Cache.get(utf16Blobs, { cwd, ref, file, limit });
      remaining -= blob.size;
      return blob.text;
    });
    let candidates = 0;
    for (const [index, file] of parsed.files.entries()) {
      if (
        !parsed.binaryPaths.has(file.path) ||
        isBinaryFormat(file.path) ||
        file.changeType === "rename-pure"
      )
        continue;
      const meta = parsed.rawByPath.get(file.path);
      if (
        meta &&
        [meta.oldMode, meta.newMode].some((mode) => mode !== "000000" && !mode.startsWith("100"))
      )
        continue;
      const overLimit = ++candidates > UTF16_REVIEW_CANDIDATE_LIMIT;
      // A grouped answer is final for each file it includes. Leave a candidate out
      // for retry if we cannot give both sides the same limits as a single read.
      const sides = file.changeType === "new" || file.changeType === "deleted" ? 1 : 2;
      if (
        options.deferredPaths &&
        (overLimit || remaining < sides * REVIEW_FILE_FINGERPRINT_MAX_BYTES)
      ) {
        options.deferredPaths.add(file.path);
        continue;
      }
      if (overLimit || remaining <= 0) break;
      const converted = yield* Effect.gen(function* () {
        let after: string | null = "";
        const confirmed = options.confirmedContent?.(file);
        if (file.changeType !== "deleted" && !options.stagedDeletions?.has(file.path)) {
          const oid =
            typeof confirmed === "string" ? confirmed : options.commit ? meta?.newOid : undefined;
          if (oid !== undefined) {
            after = yield* readBlob(oid);
            if (after === null) return null;
          } else if (meta || (yield* fileSystem.exists(path.resolve(cwd, file.path)))) {
            const bytes = yield* readWorkingTreeReviewBytes(
              { cwd, newPath: file.path },
              cwd,
              Math.min(remaining, REVIEW_FILE_FINGERPRINT_MAX_BYTES),
              typeof confirmed === "object" ? confirmed : undefined,
            );
            remaining -= bytes.length;
            after = bytes.length === 0 ? "" : decodeUtf16(bytes);
            if (after === null) return null;
          }
        }
        let before: string | null = "";
        if (meta && file.changeType !== "new") {
          before = yield* readBlob(meta.oldOid);
        } else if (options.base) {
          before = yield* readBlob(options.base, file.previousPath ?? file.path);
        }
        if (before === null || (!before && !after)) return null;
        return utf16ReviewDiff(file, before, after, options);
      }).pipe(Effect.orElseSucceed(() => null));
      if (converted === null) continue;
      const { patch, additions, deletions } = converted;
      parsed.files[index] = { ...file, additions, deletions };
      if (patch) patches.set(file.path, patch);
    }
    return patches;
  });

  const readStatusDetailsLocal = Effect.fn("readStatusDetailsLocal")(function* (
    cwd: string,
    options?: GitVcsDriver.GitLocalStatusOptions,
  ) {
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
          "--absolute-git-dir",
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
      configValues.get("status.showuntrackedfiles")?.trim() ?? null,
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
    const [index, commonDir, root, gitDir] =
      (paths.exitCode === 0 || (pinHead && paths.exitCode === 1)) &&
      fields.length === 4 &&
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
    const hardenedStatusConfig: { readonly args: readonly string[]; readonly stamp?: string } = {
      args: WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
    };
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
        return hardenedStatusConfig;
      }
      const version = yield* executeGit("GitVcsDriver.version", cwd, ["version"]);
      if (!gitVersionAtLeast(version.stdout, 37)) return hardenedStatusConfig;
      // Git 2.38 added --format, avoiding paths and hashes in the bounded listing.
      const modesOnly = gitVersionAtLeast(version.stdout, 38);
      const stamp = yield* readIndexStamp(cwd, index);
      const eligible = yield* Cache.get(indexWithoutGitlinks, { root, stamp, modesOnly });
      if (!eligible || (yield* readIndexStamp(cwd, index)) !== stamp) {
        return hardenedStatusConfig;
      }
      return {
        args: ["-c", `core.fsmonitor=${monitor}`, "-c", `core.untrackedCache=${untracked}`],
        stamp,
      };
    }).pipe(Effect.orElseSucceed(() => hardenedStatusConfig));
    const repositoryPaths =
      commonDir && root
        ? {
            gitCommonDir: yield* fileSystem
              .realPath(commonDir)
              .pipe(Effect.orElseSucceed(() => path.normalize(commonDir))),
            gitDir: gitDir === undefined ? null : path.normalize(gitDir),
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
        [...statusConfig, ...pollStatConfig, "diff-index", "-M", "--numstat", "-z", ref, "--"],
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
            return Effect.succeed(parseReviewNumstatWithMeta(result.stdout));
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
    // On a drive mount the refresh runs in the background, since rehashing a Windows-written index
    // can outlast the poll. Until one succeeds, reads compare only size and whole-second mtime.
    const onWindowsDrive =
      indexPath !== undefined && options?.fullStatCheck !== true && (yield* isOnWindowsDrive(cwd));
    const driveIndexReady = Effect.fnUntraced(function* (indexFile: string) {
      const currentStamp = readIndexStamp(cwd, indexFile).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      const isRefreshed = Effect.map(
        currentStamp,
        (current) => current !== undefined && refreshedIndexKeys.get(indexFile)?.key === current,
      );
      if (yield* isRefreshed) return true;
      const stamp = yield* currentStamp;
      if (stamp === undefined || failedDriveRefreshes.get(indexFile) === stamp) return false;
      const key = path.resolve(repositoryPaths?.worktreeRoot ?? cwd);
      yield* FiberMap.run(
        indexRefreshes,
        key,
        withPrivateLfs((env) =>
          saveIndexRefresh(cwd, indexFile, env, false, WORKTREE_INDEX_REFRESH_TIMEOUT_MS),
        ).pipe(
          Effect.andThen(isRefreshed),
          Effect.map((refreshed) => {
            if (refreshed) failedDriveRefreshes.delete(indexFile);
            else failedDriveRefreshes.set(indexFile, stamp);
          }),
        ),
        { onlyIfMissing: true },
      );
      const running = yield* FiberMap.get(indexRefreshes, key);
      if (Option.isSome(running)) {
        yield* Fiber.await(running.value).pipe(Effect.timeoutOption(DRIVE_INDEX_REFRESH_WAIT));
      }
      return yield* isRefreshed;
    });
    const relaxStatCheck =
      onWindowsDrive && !(yield* driveIndexReady(path.resolve(cwd, indexPath)));
    const pollStatConfig = relaxStatCheck ? ["-c", "core.checkStat=minimal"] : [];
    // Each reader re-hashes every stat-stale file itself, so the refresh saves the hashes first.
    // diff-index does not read status output, so both spawn together; a non-repository discards it.
    const resolvedIndexPath = indexPath ? path.resolve(cwd, indexPath) : undefined;
    const slowReadMs = onWindowsDrive
      ? DRIVE_INDEX_REFRESH_SLOW_READ_MS
      : INDEX_REFRESH_SLOW_READ_MS;
    const refreshOnNextRead = () => {
      // A relaxed read did not use the saved stats, so it says nothing about them.
      if (resolvedIndexPath !== undefined && !relaxStatCheck) {
        refreshedIndexKeys.delete(resolvedIndexPath);
      }
    };
    const [[statusResult, numstatResult, read], [hasPrimaryRemote, defaultBranch]] =
      yield* withPrivateLfs((env) =>
        Effect.all(
          [
            (resolvedIndexPath && !onWindowsDrive
              ? saveIndexRefresh(cwd, resolvedIndexPath, env, indexRefreshReusable)
              : Effect.succeed(onWindowsDrive)
            ).pipe(
              Effect.flatMap((skippedRefresh) =>
                Effect.gen(function* () {
                  // The index can gain a gitlink while the private refresh runs.
                  const config = yield* readStatusConfig;
                  const args = [
                    ...config.args,
                    ...pollStatConfig,
                    "status",
                    "--porcelain=2",
                    "--branch",
                    "-z",
                    ...(untrackedFilesHidden ? ["--untracked-files=normal"] : []),
                    ...(includeDivergence ? [] : ["--no-ahead-behind"]),
                  ];
                  const startedAt = yield* Clock.currentTimeMillis;
                  const [status, numstat] = yield* Effect.all(
                    [
                      readStatus(env, args),
                      (includeNumstat
                        ? readWorkingTree(pinnedHead ?? "HEAD", env, config.args)
                        : Effect.succeed(parseReviewNumstatWithMeta(""))
                      ).pipe(Effect.result),
                    ],
                    { concurrency: "unbounded" },
                  ).pipe(
                    // A timed-out read is slow too; the next poll must refresh instead.
                    Effect.ensuring(
                      Effect.gen(function* () {
                        if (
                          skippedRefresh &&
                          (yield* Clock.currentTimeMillis) - startedAt >= slowReadMs
                        ) {
                          refreshOnNextRead();
                        }
                      }),
                    ),
                  );
                  return [status, numstat, { args, config }] as const;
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
          args: read.args,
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
    // Status numstat has no change types. A staged deletion stays deleted even when
    // an untracked file appears at the same path before the UTF-16 read.
    const stagedDeletions = new Set<string>();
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
        if (value === "(detached)" || value === "(unknown)") {
          // Git uses these markers for detached and not-yet-checked-out HEAD, but also accepts
          // them as branch names. Only a symbolic HEAD naming the same branch disambiguates it.
          const branch = yield* readCurrentBranch(
            "GitVcsDriver.statusDetails.markerBranch",
            cwd,
          ).pipe(Effect.orElseSucceed(() => null));
          refName = branch === value ? value : null;
        } else {
          refName = value;
        }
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
          if (line.startsWith("1 D")) stagedDeletions.add(pathValue);
          if (line.startsWith("? ")) untrackedRoots.push(pathValue);
        }
        // A rename record is followed by its original path as a separate record. Listing it
        // keeps the deletion selectable when committing only some files.
        if (line.startsWith("2 ")) {
          const originalPath = statusRecords[++index];
          if (originalPath) {
            changedFilesWithoutNumstat.add(originalPath);
            if (line.startsWith("2 R")) stagedDeletions.add(originalPath);
          }
        }
      }
    }

    if (commonDir && root && repositoryPaths?.worktreeRoot) {
      const { gitCommonDir, gitDir, worktreeRoot } = repositoryPaths;
      const cacheKey = normalizeRepositoryPathsCacheKey(cwd);
      if (!(yield* Cache.has(repositoryPathsCache, cacheKey))) {
        const physicalCwd = yield* resolvePhysicalCwd(cwd);
        const isAtRepositoryRoot =
          physicalCwd === null ? undefined : path.relative(worktreeRoot, physicalCwd) === "";
        if (
          currentListRefsGeneration(gitCommonDir) === refsGeneration &&
          !(yield* Cache.has(repositoryPathsCache, cacheKey))
        ) {
          yield* Cache.set(repositoryPathsCache, cacheKey, {
            gitCommonDir,
            gitDir,
            physicalCwd,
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
    if (numstatEntries.binaryPaths.size && repositoryPaths?.worktreeRoot) {
      yield* convertUtf16Files(repositoryPaths.worktreeRoot, numstatEntries, {
        base: headOid,
        stagedDeletions,
      });
    }
    const fileStatMap = new Map<string, { insertions: number; deletions: number }>();
    for (const entry of numstatEntries.files) {
      // An index refresh that was skipped or not saved can leave a touched-but-unchanged binary
      // file stat-dirty, making `diff-index --numstat` emit `-\t-` (0/0) for a path `git status`
      // proved clean.
      if (
        entry.additions === 0 &&
        entry.deletions === 0 &&
        !changedFilesWithoutNumstat.has(entry.path)
      ) {
        refreshOnNextRead();
        continue;
      }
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

    const isDefaultBranch = isDefaultRefName(refName, defaultBranch);
    const needsFallbackAhead = includeDivergence && !upstreamRef && refName !== null;
    const needsAheadOfDefault = includeDivergence && refName !== null && !isDefaultBranch;
    const currentFailedTotals = options?.includeBranchChanges
      ? untrackedTotalsFailures.get(totalsCwd)
      : undefined;
    const untrackedTotalsBackingOff =
      currentFailedTotals !== undefined &&
      untrackedRootsKeyIncludes(untrackedRootsKey, currentFailedTotals.roots) &&
      (yield* Clock.currentTimeMillis) < currentFailedTotals.retryAt;
    // The index can gain a gitlink after status, so reuse its config only for the index it checked.
    const totalsConfig =
      index === undefined || read.config.stamp === undefined
        ? Effect.succeed(WORKSPACE_GIT_HARDENED_CONFIG_ARGS)
        : readIndexStamp(cwd, index).pipe(
            Effect.map((stamp) =>
              stamp === read.config.stamp ? read.config.args : WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
            ),
            Effect.orElseSucceed(() => WORKSPACE_GIT_HARDENED_CONFIG_ARGS),
          );
    const [baseAheadCount, branchChanges] = yield* Effect.all(
      [
        refName !== null && (needsFallbackAhead || needsAheadOfDefault)
          ? computeAheadCountAgainstBase(cwd, refName).pipe(Effect.orElseSucceed(() => 0))
          : Effect.succeed(0),
        options?.includeBranchChanges && !untrackedTotalsBackingOff
          ? withPrivateLfs((env) =>
              readBranchChangeTotals(totalsCwd, refName, {
                untrackedRoots,
                stagedDeletions,
                untrackedRootsGeneration: rootsGeneration.generation,
                headOid,
                ...(cwd === repositoryPaths?.worktreeRoot && pinnedHead === headOid
                  ? { workingTreeTotals: { insertions, deletions } }
                  : {}),
                ...(index ? { indexPath: index } : {}),
                ...(env ? { env } : {}),
                relaxStatCheck,
                gitConfigArgs: totalsConfig,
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
      hasOriginRemote: hasPrimaryRemote,
      isDefaultBranch,
      branch: refName,
      ...(headOid ? { headSha: headOid } : {}),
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

  // PR discovery needs HEAD and the primary remote's default, never file contents.
  // Keep the checkout and index path in the same Git invocation, including in linked worktrees.
  const readNonDefaultBranch = Effect.fn("GitVcsDriver.readNonDefaultBranch")(function* (
    cwd: string,
  ) {
    const result = yield* executeGitWithStableDiagnostics(
      "GitVcsDriver.discoveryHead",
      cwd,
      [
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "index",
        "--git-common-dir",
        "--show-toplevel",
        "--symbolic-full-name",
        "--verify",
        "--quiet",
        "HEAD",
      ],
      { allowNonZeroExit: true },
    );
    if (result.exitCode !== 0 && isNonRepositoryGitStderr(result.stderr)) return null;
    const fields = result.stdout.replace(/\n$/, "").split("\n");
    const [index, commonDir, root, head] = fields;
    if (
      result.exitCode !== 0 ||
      fields.length !== 4 ||
      !index ||
      !commonDir ||
      !root ||
      !head ||
      !path.isAbsolute(index) ||
      !path.isAbsolute(commonDir) ||
      !path.isAbsolute(root)
    ) {
      // Unborn HEAD, older Git or newline in a path. Reuse the existing parser and lock checks.
      const details = yield* statusDetailsLocal(cwd, {
        includeDivergence: false,
        includeNumstat: false,
      });
      return details.isRepo && !details.isDefaultBranch ? details.branch : null;
    }
    const branch = branchNameFromHeadRef(head);
    if (branch === null) return null;
    if (yield* fileSystem.exists(index + ".lock").pipe(Effect.orElseSucceed(() => true))) {
      return null;
    }
    const key = yield* fileSystem
      .realPath(commonDir)
      .pipe(Effect.orElseSucceed(() => path.normalize(commonDir)));
    const hasRemote = yield* Cache.get(primaryRemoteExistsCache, key).pipe(
      Effect.orElseSucceed(() => false),
    );
    const defaultBranch = hasRemote
      ? yield* Cache.get(defaultBranchCache, key).pipe(Effect.orElseSucceed(() => null))
      : null;
    return isDefaultRefName(branch, defaultBranch) ? null : branch;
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
    yield* refreshStatusUpstream(cwd);
    return yield* readStatusDetailsLocal(cwd, options);
  });

  const statusDetailsRemote: GitVcsDriver.GitVcsDriver["Service"]["statusDetailsRemote"] =
    Effect.fn("statusDetailsRemote")(function* (cwd, options) {
      return yield* readStatusDetailsRemote(cwd, options);
    });

  const status: GitVcsDriver.GitVcsDriver["Service"]["status"] = (input) =>
    statusDetails(input.cwd).pipe(
      Effect.map((details) => ({
        isRepo: details.isRepo,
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

  const isNulFailure = (stderr: string) => isNulFileFailure(stderr, hostPlatform);
  // Names the other files of a folder that holds one named NUL.
  const leaveOutNulFiles = (
    cwd: string,
    filePaths: readonly string[],
    env: NodeJS.ProcessEnv | undefined,
  ) =>
    Effect.forEach(
      filePaths,
      (filePath) => {
        if (isNulFile(filePath, hostPlatform)) return Effect.succeed([]);
        if (!filePath.endsWith("/")) return Effect.succeed([filePath]);
        return executeGit(
          "GitVcsDriver.commit.selectedFolder",
          cwd,
          [
            "ls-files",
            "--cached",
            "--others",
            "--exclude-standard",
            "--full-name",
            "-z",
            "--",
            `:(top,literal)${filePath}`,
          ],
          { env, maxOutputBytes: Number.POSITIVE_INFINITY },
        ).pipe(
          Effect.map((result) => {
            const files = splitNullSeparatedGitStdoutPaths(result);
            const others = files.filter((file) => !isNulFile(file, hostPlatform));
            return others.length < files.length ? others : [filePath];
          }),
        );
      },
      { concurrency: 4 },
    ).pipe(Effect.map((paths) => paths.flat()));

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
      // read-tree and reset drop force-added ignored files, and add -A then refuses them.
      const readStagedIgnored = Effect.fnUntraced(function* () {
        // ls-files takes no pathspecs on stdin; stay well below Windows' command-line limit.
        const chunks: Array<Array<string>> = [];
        let chunkLength = 0;
        for (const repoPath of filePaths) {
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
        const outputs = yield* Effect.forEach(
          chunks,
          (chunk) =>
            runGitStdoutWithOptions(
              "GitVcsDriver.commit.stagedIgnored",
              cwd,
              [
                "ls-files",
                "--cached",
                "--ignored",
                "--exclude-standard",
                "--stage",
                "--full-name",
                "-z",
                "--",
                ...chunk,
              ],
              { ...(env ? { env } : {}), maxOutputBytes: Number.POSITIVE_INFINITY },
            ),
          { concurrency: 4 },
        );
        const entries = new Map<string, string>();
        for (const stdout of outputs) {
          for (const [filePath, record] of indexEntriesByPath(stdout)) {
            // Skip unmerged paths: they carry stages 1-3, not one force-added stage-0 entry.
            const single = record.indexOf("\0") === record.length - 1;
            if (single && record.slice(0, record.indexOf("\t")).endsWith(" 0")) {
              entries.set(filePath, record);
            }
          }
        }
        return entries;
      });
      let stagedIgnored: Map<string, string>;
      if (env) {
        stagedIgnored = yield* readStagedIgnored();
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
        const readOperationPaths = (heads: ReadonlyArray<string>) =>
          runGitStdout("GitVcsDriver.commit.mergeHead", cwd, [
            "rev-parse",
            ...heads.flatMap((head) => ["--git-path", head]),
          ]).pipe(Effect.map((stdout) => stdout.replace(/\n$/, "")));
        const headPaths = (yield* readOperationPaths(
          inProgressHeads.map(({ head }) => head),
        )).split("\n");
        // Git prints literal newlines in metadata paths, so fall back to reading each path alone.
        const resolvedHeadPaths =
          headPaths.length === inProgressHeads.length && headPaths.every(Boolean)
            ? headPaths
            : yield* Effect.forEach(inProgressHeads, ({ head }) => readOperationPaths([head]));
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
        stagedIgnored = yield* readStagedIgnored();
        // A deletion already staged no longer matches git add unless we restore its index entry.
        yield* runGit("GitVcsDriver.commit.reset", cwd, ["reset", "--quiet", ...selection.args], {
          stdin: selection.stdin,
        });
      }
      if (stagedIgnored.size > 0) {
        // add -u refreshes the restored entries without tripping over ignored parent directories.
        yield* runGit(
          "GitVcsDriver.commit.restoreStagedIgnored",
          cwd,
          [...config, "update-index", "-z", "--index-info"],
          { ...(env ? { env } : {}), stdin: [...stagedIgnored.values()].join("") },
        );
        const ignoredSelection = commitPathspecs([...stagedIgnored.keys()], fromStdin);
        yield* runGit(
          "GitVcsDriver.commit.addSelectedIgnored",
          cwd,
          [...config, "add", "-u", ...ignoredSelection.args],
          { env, stdin: ignoredSelection.stdin },
        );
      }
      const addSelected = Effect.fnUntraced(function* (
        paths: readonly string[],
        allowNonZeroExit?: ExecuteGitOptions["allowNonZeroExit"],
      ) {
        const remaining = paths.filter((filePath) => !stagedIgnored.has(filePath));
        if (remaining.length === 0) return true;
        const { args, stdin } = commitPathspecs(remaining, fromStdin);
        const added = yield* executeGit(
          "GitVcsDriver.commit.addSelected",
          cwd,
          [...config, "add", "-A", ...args],
          { env, stdin, allowNonZeroExit },
        );
        return added.exitCode === 0;
      });
      if (!(yield* addSelected(filePaths, isNulFailure))) {
        const others = yield* leaveOutNulFiles(cwd, filePaths, env);
        yield* addSelected(others);
        // git commit --only refuses a path that Git does not know, such as a folder with only a NUL
        // file. It never adds untracked files, so other folders stay whole and keep deletions that
        // are already staged. With nothing left, the original selection finds nothing to commit.
        const known = [...others, ...stagedIgnored.keys()];
        const kept = filePaths.filter((filePath) =>
          filePath.endsWith("/")
            ? known.some((file) => file.startsWith(filePath))
            : !isNulFile(filePath, hostPlatform),
        );
        if (kept.length > 0) {
          return { ...commitPathspecs(kept, fromStdin), filePaths: kept, fromStdin };
        }
      }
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
        const operation = "GitVcsDriver.commit.conflictMarkers";
        // check-attr reads paths from its own directory; unmerged paths start at the root.
        const root = (yield* runGitStdout(operation, cwd, [
          "rev-parse",
          "--show-toplevel",
        ])).replace(/\n$/, "");
        const attributes = (yield* runGitStdoutWithOptions(
          operation,
          root,
          ["check-attr", "-z", "--stdin", "conflict-marker-size"],
          {
            ...(env ? { env } : {}),
            stdin: `${unmergedPaths.join("\0")}\0`,
            maxOutputBytes: Number.POSITIVE_INFINITY,
          },
        )).split("\0");
        const markerSizeOf = (index: number) => conflictMarkerSize(attributes[index * 3 + 2]);
        // Git merges text under -diff, yet diff --check skips whatever it calls binary. Read the
        // lines added to "ours" as text, after working-tree-encoding and clean filters. Marker
        // lines "ours" already holds are content.
        const readAddedLines = (files: ReadonlyArray<string>) =>
          executeGit(
            operation,
            cwd,
            [
              "-c",
              "diff.relative=false",
              "diff",
              "--ours",
              "--text",
              "--no-color",
              "--no-ext-diff",
              "--no-textconv",
              "--submodule=short",
              "--unified=0",
              "--output-indicator-new=~",
              "--",
              ...files.map((file) => `:(top,literal)${file}`),
            ],
            {
              ...(env ? { env } : {}),
              maxOutputBytes:
                files.length === 1 ? Number.POSITIVE_INFINITY : REVIEW_METADATA_MAX_OUTPUT_BYTES,
            },
          );
        // Resolved files add no marker lines, so one read usually clears a whole group of them.
        const suspects = (yield* Effect.forEach(
          Arr.chunksOf([...unmergedPaths.entries()], CONFLICT_CHECK_GROUP_SIZE),
          (group) =>
            readAddedLines(group.map(([, file]) => file)).pipe(
              Effect.map(({ stdout, stdoutTruncated }) =>
                stdoutTruncated ||
                addsConflictMarkers(
                  stdout,
                  group.map(([index]) => markerSizeOf(index)),
                )
                  ? group
                  : [],
              ),
              Effect.orElseSucceed(() => group),
            ),
        )).flat();
        const conflicted: string[] = [];
        for (const [index, file] of suspects) {
          const { stdout: added } = yield* readAddedLines([file]).pipe(
            Effect.mapError(
              (cause) =>
                new GitCommandError({
                  operation,
                  command: "git commit",
                  cwd,
                  detail: `Could not check ${file} for conflict markers.`,
                  cause,
                }),
            ),
          );
          if (addsConflictMarkers(added, [markerSizeOf(index)])) conflicted.push(file);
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
      const addAll = [...config, "add", "-A"];
      const added = yield* executeGit("GitVcsDriver.commit.addAll", cwd, addAll, {
        env,
        allowNonZeroExit: isNulFailure,
      });
      if (added.exitCode !== 0) {
        const root = (yield* readWorktreeRoot(cwd)) ?? cwd;
        yield* runGit(
          "GitVcsDriver.commit.addAll",
          root,
          [...addAll, "--", ":/", EXCLUDE_NUL_FILES],
          { env },
        );
      }
    }
  });

  // Git commits the full index, including staged submodule updates and paths outside cwd.
  const commitDiff = [
    "-c",
    "diff.relative=false",
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--ignore-submodules=none",
  ];
  const diffCached = [...commitDiff, "--cached"];

  const readContextPatch = (
    operation: string,
    cwd: string,
    revisions: readonly string[],
    maxOutputBytes: number,
    env?: NodeJS.ProcessEnv,
  ) => {
    const patch = (algorithm: string, timeoutMs?: number) =>
      runGitStdoutWithOptions(
        operation,
        cwd,
        [...commitDiff, "--no-color", "--submodule=short", "--patch", algorithm, ...revisions],
        { env, timeoutMs, maxOutputBytes, appendTruncationMarker: true, stopAtOutputLimit: true },
      );
    // Minimal diffs fit more context in the prompt, but can take over 20 seconds on large reorders.
    // Use the command timeout so waiting for a Git process slot doesn't spend the budget.
    return patch("--minimal", 2_000).pipe(
      Effect.catchIf(
        (error) => error.detail === GIT_TIMEOUT_DETAIL,
        () => patch("--diff-algorithm=myers"),
      ),
      Effect.map(collapseBinaryFormatPatches),
    );
  };

  const prepareCommitContext: GitVcsDriver.GitVcsDriver["Service"]["prepareCommitContext"] =
    Effect.fn("prepareCommitContext")(function* (cwd, filePaths, options) {
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const readGitPaths = (names: ReadonlyArray<string>) =>
            runGitStdout("GitVcsDriver.prepareCommitContext.gitPaths", cwd, [
              "rev-parse",
              ...names.flatMap((name) => ["--git-path", name]),
            ]).pipe(Effect.map((stdout) => stdout.replace(/\n$/, "")));
          const gitPaths = (yield* readGitPaths(["index", "objects"])).split("\n");
          // Git prints literal newlines in metadata paths, so fall back to reading each path alone.
          const [indexValue = "", objectsValue = ""] =
            gitPaths.length === 2 && gitPaths.every(Boolean)
              ? gitPaths
              : [yield* readGitPaths(["index"]), yield* readGitPaths(["objects"])];
          // Git's relative paths use the physical cwd, even when the project uses a symlink.
          const physicalCwd = yield* fileSystem.realPath(cwd);
          const indexPath = path.resolve(physicalCwd, indexValue);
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
              path.resolve(physicalCwd, objectsValue),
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
            [...diffCached, "--name-status"],
            { env, maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES },
          ).pipe(Effect.map((stdout) => stdout.replace(/\n$/, "")));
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

          const stagedPatch = yield* readContextPatch(
            "GitVcsDriver.prepareCommitContext.stagedPatch",
            cwd,
            ["--cached"],
            PREPARED_COMMIT_PATCH_MAX_OUTPUT_BYTES,
            env,
          );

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
      const unsplitIndex = (indexFile: string) =>
        runGit(
          "GitVcsDriver.commit.snapshotIndex",
          cwd,
          ["-c", "core.splitIndex=false", "update-index", "--no-split-index"],
          { env: { GIT_INDEX_FILE: indexFile } },
        );
      yield* unsplitIndex(backup);
      const readHead = executeGit(
        "GitVcsDriver.commit.snapshotIndex",
        cwd,
        ["rev-parse", "--verify", "--quiet", "HEAD"],
        { allowNonZeroExit: true },
      ).pipe(Effect.map((result) => result.stdout.trim()));
      const head = yield* readHead;
      const lockPath = `${indexPath}.lock`;
      // The rename replaces the whole index, so compare and patch it from the repository root.
      const readRoot = runGitStdout("GitVcsDriver.commit.snapshotIndex", cwd, [
        "rev-parse",
        "--show-toplevel",
      ]).pipe(Effect.map((stdout) => stdout.replace(/\n$/, "")));
      const listEntries = (root: string, env?: NodeJS.ProcessEnv) =>
        executeGit("GitVcsDriver.commit.snapshotIndex", root, ["ls-files", "--stage", "-z"], {
          env,
          maxOutputBytes: Number.POSITIVE_INFINITY,
        }).pipe(Effect.map((result) => indexEntriesByPath(result.stdout)));
      const stagedCopy = path.join(directory, "staged");
      let readStaged: ((root: string) => ReturnType<typeof listEntries>) | undefined;
      const restore = Effect.acquireUseRelease(
        fileSystem.writeFile(lockPath, new Uint8Array(), { flag: "wx" }),
        () =>
          Effect.gen(function* () {
            // The index belongs to whatever is checked out now; a stale snapshot would undo a switch.
            if ((yield* readHead) !== head) return;
            if (readStaged !== undefined) {
              const root = yield* readRoot;
              const staged = yield* readStaged(root);
              // Git unlocks the index while pre-commit runs. Keep entries others staged meanwhile.
              const current = yield* listEntries(root);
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
        () => releaseIndexLock(lockPath),
      ).pipe(Effect.ignore({ log: true }));
      return {
        // Only a rollback compares entries, so save the index file instead of listing every path.
        recordStaged: copyIndexFile(indexPath, stagedCopy).pipe(
          Effect.andThen(unsplitIndex(stagedCopy)),
          Effect.as((root: string) => listEntries(root, { GIT_INDEX_FILE: stagedCopy })),
          Effect.catch(() =>
            readRoot.pipe(
              Effect.flatMap((root) => listEntries(root)),
              Effect.map((entries) => () => Effect.succeed(entries)),
            ),
          ),
          Effect.map((read) => {
            readStaged = read;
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
          () => releaseIndexLock(lockPath),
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

  const wouldStripCommitMessage = Effect.fnUntraced(function* (cwd: string, message: string) {
    // Only `git config` honors GIT_CONFIG. Read the same settings as `git commit`.
    const env: NodeJS.ProcessEnv = { GIT_CONFIG: undefined };
    if (hostPlatform === "win32") {
      for (const key of Object.keys(yield* HostProcess.Environment)) {
        if (key.toUpperCase() === "GIT_CONFIG") env[key] = undefined;
      }
    }
    const config = yield* runGitStdoutWithOptions(
      "GitVcsDriver.commit.cleanup",
      cwd,
      ["config", "--null", "--get-regexp", "^(commit\\.cleanup|core\\.comment(char|string))$"],
      { env },
    ).pipe(
      Effect.catchIf(
        (error) => error.exitCode === 1,
        () => Effect.succeed(""),
      ),
    );
    let strip = false;
    let prefix = "#";
    // Since Git 2.45 the two prefix settings are aliases. The last one wins.
    for (const entry of config.split("\0")) {
      const [key, value] = entry.split("\n");
      if (value === undefined) continue;
      if (key === "commit.cleanup") strip = value === "strip";
      else if (key === "core.commentchar" || (yield* gitAtLeast(cwd, 45))) prefix = value;
    }
    // Leave strip enabled for hook comments unless Git would remove a supplied line.
    return (
      strip &&
      prefix.toLowerCase() !== "auto" &&
      message.split("\n").some((line) => line.startsWith(prefix))
    );
  });

  const commit: GitVcsDriver.GitVcsDriver["Service"]["commit"] = Effect.fn("commit")(function* (
    cwd,
    subject,
    body,
    options?: GitVcsDriver.GitCommitOptions,
  ) {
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
          const checkStagedChanges = selection
            ? runGit(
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
            : executeGit("GitVcsDriver.commit.stagedChanges", cwd, [...diffCached, "--quiet"], {
                allowNonZeroExit: true,
              }).pipe(Effect.map(({ exitCode }) => exitCode !== 0));
          // Every commit needs the config read, so it overlaps a check the commit waits for anyway.
          const [hasStagedChanges, stripsMessageLine] = yield* Effect.all(
            [checkStagedChanges, wouldStripCommitMessage(cwd, `${subject}\n${body}`)],
            { concurrency: 2 },
          );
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
            ...(stripsMessageLine ? ["--cleanup=whitespace"] : []),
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
      const names = ["--name-only", "--no-renames", "-z"];
      const output = {
        maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES,
        appendTruncationMarker: true,
      };
      const committed = yield* executeGit(
        "GitVcsDriver.commit.committedPaths",
        cwd,
        [...commitDiff, ...names, base, commitSha, "--"],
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
                [...commitDiff, ...names, commitSha, currentHead, "--"],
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
      return true;
    },
    Effect.catch((cause) =>
      Effect.logWarning("could not record the branch upstream", { cause }).pipe(Effect.as(false)),
    ),
  );

  // `publishes` is false only when HEAD goes to the head of its current `upstream`.
  const resolvePushDestination = Effect.fn("resolvePushDestination")(function* (
    cwd: string,
    branch: string,
    hasUpstream: boolean,
  ) {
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
        if (isAliasOfUpstreamHead(branch, mergeBranch, `${configuredRemoteName}/${mergeBranch}`)) {
          goneUpstream = { remoteName: configuredRemoteName, branchName: mergeBranch };
        } else {
          goneBaseUpstream = {
            remoteName: configuredRemoteName,
            branchName: mergeBranch,
            upstreamRef: `${configuredRemoteName}/${mergeBranch}`,
          };
        }
      }
      // Without a merge ref the branch remote is where plain `git push` goes; with one it may be the base's.
      const branchRemote =
        mergeRef === null && configuredRemoteName !== "." ? configuredRemoteName : null;
      const remoteName = yield* resolvePushRemoteName(
        cwd,
        branch,
        branchRemote ?? goneUpstream?.remoteName,
      );
      if (!remoteName) return null;
      // A gone local upstream still gets the full local name, as below. So does the branch remote,
      // or `fork/main` would land on the fork's `main`.
      const branchName =
        goneUpstream?.branchName ??
        (configuredRemoteName === "." || remoteName === branchRemote
          ? branch
          : resolvePublishBranchName(branch, remoteName));
      return {
        remoteName,
        branchName,
        viaBranchRemote: remoteName === branchRemote,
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
    if (isAliasOfUpstreamHead(branch, upstream.branchName, upstream.upstreamRef)) {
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
    const details = yield* readStatusDetailsRemote(cwd, { includeAheadOfDefault: false }, true);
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
    if (requestedRemoteName) {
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
    const destination = yield* resolvePushDestination(cwd, branch, details.hasUpstream);
    // The local ref can be stale when a branch was deleted or rewound elsewhere.
    const refreshAndCheck = (remoteName: string, remoteBranch: string) =>
      fetchRemoteTrackingBranch({ cwd, remoteName, remoteBranch }).pipe(
        Effect.andThen(remoteRefContainsHead(cwd, `${remoteName}/${remoteBranch}`, source)),
        Effect.orElseSucceed(() => false),
      );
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
        const pushRemoteHasHead =
          (yield* pushesOnlyToFetchUrl(cwd, pushRemote)) &&
          (yield* refreshAndCheck(pushRemote, branchName));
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
        const { remoteName, branchName } = destination;
        const remoteRef = `${remoteName}/${branchName}`;
        if (
          (yield* remoteRefContainsHead(cwd, remoteRef, source)) &&
          (yield* pushesOnlyToFetchUrl(cwd, remoteName))
        ) {
          if (!destination.viaBranchRemote) {
            if (!(yield* remoteBranchGone(cwd, remoteName, branchName))) {
              return { status: "skipped_up_to_date" as const, branch };
            }
          } else if (yield* refreshAndCheck(remoteName, branchName)) {
            return {
              status: "skipped_up_to_date" as const,
              branch,
              upstreamBranch: remoteRef,
              setUpstream: yield* recordPushedUpstream(cwd, branch, remoteName, branchName),
            };
          }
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
    const branchPattern = refName.replace(/[.+(){}|$]/g, "\\$&");
    // `git config` alone reads only the file `GIT_CONFIG` names, and a pull reads all of them.
    const branchConfig = yield* executeGit(
      "GitVcsDriver.pullCurrentBranch.branchConfig",
      cwd,
      ["config", "--null", "--get-regexp", `^branch\\.${branchPattern}\\.(remote|mergeoptions)$`],
      { allowNonZeroExit: true, env: { GIT_CONFIG: undefined } },
    );
    let remote = "";
    let mergeOptions = "";
    // One `key\nvalue` per record. As in Git, the last value of a key wins.
    for (const record of branchConfig.stdout.split("\0")) {
      const end = record.indexOf("\n");
      if (end === -1) continue;
      const value = trimAsciiWhitespace(record.slice(end + 1));
      if (record.slice(0, end).endsWith(".remote")) remote = value;
      else mergeOptions = value;
    }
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
    // Git overwrites an ignored file the new commits track, and no copy is left. Pull has no flag
    // against that, but its merge reads these options, for this branch only. Only `-c` reaches Git
    // before 2.31, and it splits at the first `=`, so a branch name with one needs the environment.
    const mergeOptionsKey = `branch.${refName}.mergeOptions`;
    const keepIgnored = `${mergeOptions} --no-overwrite-ignore`.trim();
    const configInEnv = refName.includes("=");
    const configArgs = configInEnv ? [] : ["-c", `${mergeOptionsKey}=${keepIgnored}`];
    // After a successful pull, HEAD before and after decides the result, so its output is not
    // needed. A large fast-forward's diffstat can exceed the output cap, which must not fail a
    // pull Git applied.
    // A deadline would kill git mid-checkout (e.g. a slow LFS smudge) and strand a half-updated tree.
    const options = {
      timeoutMs: null,
      appendTruncationMarker: true,
      allowNonZeroExit: true,
      env: {
        ...(configInEnv
          ? gitConfigEnv(yield* HostProcess.Environment, mergeOptionsKey, keepIgnored, hostPlatform)
          : {}),
        GIT_REFLOG_ACTION: "pull --ff-only",
      },
    };
    const run = (command: ReadonlyArray<string>) =>
      executeGitWithStableDiagnostics(
        "GitVcsDriver.pullCurrentBranch.pull",
        cwd,
        [...configArgs, ...command],
        options,
      );
    // The fetch runs on its own, so a branch switched during it is seen before files change.
    let args = ["fetch"];
    let result = yield* run(args);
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
        args = ["fetch", "--", remote, mergeRef];
        fetchedUpstreamOnly = true;
        result = yield* run(args);
      }
    }
    // Only pull may fetch into the checked out branch.
    const refused = /^fatal: refusing to fetch into /im.test(result.stderr);
    if (result.exitCode === 0 || refused) {
      const fetchHeadPath = yield* runGitStdout("GitVcsDriver.pullCurrentBranch.fetchHead", cwd, [
        "rev-parse",
        "--git-path",
        "FETCH_HEAD",
      ]);
      const fetchHead = yield* fileSystem
        .readFileString(path.resolve(cwd, fetchHeadPath.replace(/\r?\n$/, "")))
        .pipe(Effect.orElseSucceed(() => ""));
      // The other lines say "not-for-merge" between the tabs.
      const targets = [...fetchHead.matchAll(/^([\da-f]+)\t\t/gm)].map((match) => match[1]!);
      if ((yield* readCurrentBranch("GitVcsDriver.pullCurrentBranch.branch", cwd)) !== refName) {
        return yield* new GitCommandError({
          ...gitCommandContext({ operation: "GitVcsDriver.pullCurrentBranch", cwd, args }),
          detail: "The branch was switched during the pull, so nothing was pulled.",
        });
      }
      args = ["pull", "--ff-only"];
      // Otherwise a whole pull handles or reports it. --no-tags skips a needless upload-pack.
      if (!refused && targets.length === 1) args.push("--no-tags", ".", targets[0]!);
      result = yield* run(args);
    }
    if (result.exitCode !== 0) {
      const reason = classifyGitFailure(result.stderr);
      return yield* new GitCommandError({
        ...gitCommandContext({ operation: "GitVcsDriver.pullCurrentBranch.pull", cwd, args }),
        ...(reason === null ? {} : { reason }),
        detail: pullFailureDetail(result.stderr),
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
          [...commitDiff, "--stat", "--no-color", "--end-of-options", diffRange],
          {
            maxOutputBytes: RANGE_DIFF_SUMMARY_MAX_OUTPUT_BYTES,
            appendTruncationMarker: true,
          },
        ),
        readContextPatch(
          "GitVcsDriver.readRangeContext.diffPatch",
          cwd,
          ["--end-of-options", diffRange],
          RANGE_DIFF_PATCH_MAX_OUTPUT_BYTES,
        ),
      ],
      { concurrency: "unbounded" },
    );

    return {
      commitSummary,
      diffSummary,
      diffPatch,
    };
  });

  const readReviewConversionInputs = Effect.fnUntraced(function* (cwd: string) {
    const hostEnv = yield* HostProcess.Environment;
    // Only `git config` honors `GIT_CONFIG`; `git diff` reads the full config stack.
    const env: NodeJS.ProcessEnv =
      hostPlatform === "win32"
        ? Object.fromEntries(
            [
              ...Object.keys(hostEnv).filter((key) => key.toUpperCase() === "GIT_CONFIG"),
              "GIT_CONFIG",
            ].map((key) => [key, undefined]),
          )
        : { GIT_CONFIG: undefined };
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
    return result.exitCode === 0 || (result.exitCode === 1 && result.stdout === "") ? result : null;
  });

  // A review index is a throwaway copy, so Git's stat refresh was lost and every stale entry was
  // re-hashed on each read: seconds per read when status cannot save its refresh, as with an
  // fsmonitor index. Reads copy a private refreshed copy instead while the index is unchanged.
  const reviewIndexLocks = yield* KeyedLock.make<string>();
  const isolatedConfig = {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: hostPlatform === "win32" ? "NUL" : "/dev/null",
    GIT_CONFIG_COUNT: "0",
    GIT_CONFIG_PARAMETERS: undefined,
    GIT_ATTR_NOSYSTEM: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
  };
  const reviewIndexCopies = new Map<
    string,
    { readonly directory: string; readonly stamp: string }
  >();
  // Indexes, with their stamp, in which a review's diff found stale entries. Looking for them walks
  // the whole worktree and takes every edited file for one, so reviews do it only for these.
  const staleReviewIndexes = new Map<string, string>();
  const removeReviewCopy = (directory: string) =>
    fileSystem.remove(directory, { recursive: true, force: true }).pipe(Effect.ignore);
  yield* Effect.addFinalizer(() =>
    Effect.forEach(reviewIndexCopies.values(), (copy) => removeReviewCopy(copy.directory), {
      discard: true,
    }),
  );
  const readIndexStamp = (cwd: string, indexPath: string) =>
    Effect.tryPromise({
      try: async () => (await indexFileStamp(indexPath)).key,
      catch: (cause) =>
        new GitCommandError({
          operation: "GitVcsDriver.review.indexStamp",
          command: "stat index",
          cwd,
          detail: "Failed to read the index.",
          cause,
        }),
    });
  // diff-files reports stat-dirty paths before content comparison. Only these can skip a
  // conversion after refresh. Match their names, effective attributes and config on every read.
  // External filters can change behavior without any of those changing.
  const readReviewIndexStamp = Effect.fn("GitVcsDriver.review.indexStamp")(
    function* (cwd: string, indexPath: string) {
      // Git 2.41 added --attr-source, needed to pin conversions during refresh.
      if (hostPlatform !== "linux" || !(yield* gitAtLeast(cwd, 41))) return null;
      const device = yield* Effect.tryPromise({
        try: async () => {
          const { type } = await NodeFS.promises.statfs(cwd);
          if (!REVIEW_LOCAL_FILESYSTEMS.has(type)) return null;
          return (await NodeFS.promises.stat(cwd)).dev;
        },
        catch: (cause) =>
          new GitCommandError({
            operation: "GitVcsDriver.review.indexStamp",
            command: "statfs",
            cwd,
            detail: "Failed to identify the worktree filesystem.",
            cause,
          }),
      });
      if (device === null) return null;
      const stamp = yield* readIndexStamp(cwd, indexPath);
      // Only pass unquoted Git paths to lstat. Decoding arbitrary bytes as display text
      // and encoding them again could select a different file.
      const quotePaths = ["-c", "core.quotePath=true"];
      const paths = yield* executeGit(
        "GitVcsDriver.review.stalePaths",
        cwd,
        [
          ...WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
          ...quotePaths,
          "diff-files",
          "--name-status",
          "--no-renames",
          "--ignore-submodules=all",
          "--no-ext-diff",
          "--no-textconv",
        ],
        { maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES },
      );
      if (
        !paths.stdout ||
        paths.stdoutTruncated ||
        paths.stdout.includes("\uFFFD") ||
        paths.stdout.includes('"')
      )
        return null;
      // Keep deletions in the stamp so restoring a file invalidates the copy.
      // Only existing files can have their stat data refreshed.
      const modified: string[] = [];
      for (const line of paths.stdout.split("\n")) {
        if (!line || line.startsWith("D\t")) continue;
        if (!line.startsWith("M\t")) return null;
        modified.push(line.slice(2));
      }
      if (modified.length === 0) return null;
      const stdin = modified.join("\n") + "\n";
      const [config, attrs] = yield* Effect.all(
        [
          readReviewConversionInputs(cwd),
          executeGitWithStableDiagnostics(
            "GitVcsDriver.review.indexAttributes",
            cwd,
            [
              ...WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
              ...quotePaths,
              "check-attr",
              "--all",
              "--stdin",
            ],
            { stdin, maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES },
          ),
        ],
        { concurrency: 2 },
      );
      if (
        !config ||
        config.stdout.includes("\uFFFD") ||
        attrs.stdoutTruncated ||
        attrs.stderr ||
        /: (filter|ident|crlf|working-tree-encoding): |: text: unset$/m.test(attrs.stdout) ||
        attrs.stdout.includes("\uFFFD")
      )
        return null;
      // With weaker stat checks, an in-place edit restoring size and mtime can match the
      // refreshed entry even though the real index would still recheck it.
      if (
        config.stdout
          .split("\0")
          .some(
            (entry) =>
              /^(core\.trustctime|core\.checkstat)\n/.test(entry) &&
              !/^(core\.trustctime\ntrue|core\.checkstat\ndefault)$/i.test(entry),
          )
      )
        return null;
      // check-attr prints both boolean text and literal text=set as "set". Only an
      // explicit eol makes their conversion equivalent in the absence of crlf.
      if (attrs.stdout.includes(": text: set")) {
        const lines = new Set(attrs.stdout.split("\n"));
        for (const line of lines) {
          if (!line.endsWith(": text: set")) continue;
          const file = line.slice(0, -": text: set".length);
          if (!lines.has(`${file}: eol: lf`) && !lines.has(`${file}: eol: crlf`)) return null;
        }
      }
      const conversions = yield* sha256Hex(
        config.stdout + "\0" + paths.stdout + "\0" + attrs.stdout,
      );
      if ((yield* readIndexStamp(cwd, indexPath)) !== stamp) return null;
      return {
        key: `${device}:${stamp}:${conversions}`,
        device,
        modified,
        stdin,
        attributes: attrs.stdout,
        config: config.stdout,
      };
    },
    Effect.orElseSucceed(() => null),
  );

  const refreshReviewIndexCopy = Effect.fn("GitVcsDriver.review.prepareIndexCopy")(
    function* (cwd: string, indexPath: string, stamp: string) {
      // A temp cleaner can remove idle copies while the server is still running.
      const existing = reviewIndexCopies.get(indexPath);
      if (
        existing?.stamp === stamp &&
        (yield* fileSystem.exists(path.join(existing.directory, "index")))
      )
        return;
      const inputs = yield* readReviewIndexStamp(cwd, indexPath);
      if (inputs?.key !== stamp) return;
      // A conversion rule can change and change back within one refresh. Pin the tree and
      // config in a private git directory so even info/attributes cannot change mid-read.
      const layout = yield* runGitStdout("GitVcsDriver.review.attributeTree", cwd, [
        "rev-parse",
        "--path-format=absolute",
        "--show-toplevel",
        "--git-path",
        "objects",
        "HEAD^{tree}",
      ]);
      const [root, objects, tree, extra] = layout.replace(/\n$/, "").split("\n");
      if (
        !root ||
        !objects ||
        !tree ||
        extra !== undefined ||
        !/^[0-9a-f]{40}$/.test(tree) ||
        layout.includes("\uFFFD")
      )
        return;
      // Node may finish copying after cancellation. Removing the private parent directory
      // prevents a late copy from recreating the file after this scope has closed.
      let published = false;
      const directory = yield* Effect.acquireRelease(
        fileSystem.makeTempDirectory({ prefix: "t3code-review-indexes-" }),
        (dir) => (published ? Effect.void : removeReviewCopy(dir)),
      );
      yield* executeGit(
        "GitVcsDriver.review.init",
        directory,
        ["init", "--quiet", "--template=", "--object-format=sha1"],
        { env: isolatedConfig },
      );
      const copyPath = path.join(directory, "index");
      const env = { GIT_INDEX_FILE: copyPath };
      const pinnedEnv = {
        ...env,
        ...isolatedConfig,
        GIT_DIR: path.join(directory, ".git"),
        GIT_WORK_TREE: root,
        GIT_OBJECT_DIRECTORY: objects,
      };
      const pinned = [
        `--attr-source=${tree}`,
        "-c",
        `core.attributesFile=${isolatedConfig.GIT_CONFIG_GLOBAL}`,
      ];
      for (const entry of inputs.config.split("\0")) {
        const key = entry.split("\n", 1)[0];
        if (key === "core.sparsecheckout") return;
        if (
          key &&
          /^core\.(autocrlf|eol|safecrlf|checkroundtripencoding|filemode|ignorecase|symlinks|trustctime|checkstat|precomposeunicode)$/.test(
            key,
          )
        ) {
          pinned.push("-c", entry.replace("\n", "="));
        }
      }
      const splitConfig = [
        "-c",
        "core.splitIndex=false",
        "-c",
        "splitIndex.sharedIndexExpire=never",
      ];
      yield* copyIndexFile(indexPath, copyPath);
      yield* executeGit(
        "GitVcsDriver.review.expandIndexCopy",
        cwd,
        [...WORKSPACE_GIT_HARDENED_CONFIG_ARGS, ...splitConfig, "update-index", "--no-split-index"],
        { env },
      );
      const attrs = yield* executeGitWithStableDiagnostics(
        "GitVcsDriver.review.pinnedAttributes",
        cwd,
        [...pinned, "-c", "core.quotePath=true", "check-attr", "--all", "--stdin"],
        { env: pinnedEnv, stdin: inputs.stdin, maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES },
      );
      if (attrs.stderr || attrs.stdoutTruncated || attrs.stdout !== inputs.attributes) return;
      const refreshSecond = Math.floor((yield* Clock.currentTimeMillis) / 1000);
      const refreshed = yield* executeGit(
        "GitVcsDriver.review.refreshIndexCopy",
        cwd,
        [
          ...pinned,
          "-c",
          "core.fsmonitor=false",
          "-c",
          "core.untrackedCache=keep",
          ...splitConfig,
          "update-index",
          "-q",
          "--ignore-submodules",
          "--refresh",
        ],
        { allowNonZeroExit: true, env: pinnedEnv },
      );
      // Exit 1 can report dirty entries while still saving refreshed stats.
      if (refreshed.exitCode !== 0 && refreshed.exitCode !== 1) return;

      // Git may compare ctime in whole seconds. An equal-size edit restoring an older
      // mtime in that same second could otherwise match only the refreshed index.
      const stable = yield* Effect.forEach(
        inputs.modified,
        (file) =>
          Effect.tryPromise({
            try: async () => {
              const stat = await NodeFS.promises.lstat(path.join(cwd, file));
              return stat.dev === inputs.device && stat.ctimeMs < refreshSecond * 1000;
            },
            catch: (cause) =>
              new GitCommandError({
                operation: "GitVcsDriver.review.prepareIndexCopy",
                command: "lstat",
                cwd,
                detail: "Failed to check the worktree file change time.",
                cause,
              }),
          }),
        { concurrency: 32 },
      );
      if (!stable.every(Boolean)) return;
      if ((yield* readReviewIndexStamp(cwd, indexPath))?.key !== stamp) return;
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          // Publish only complete, immutable copies. Another worktree may evict one at any time.
          const evict = reviewIndexCopies.has(indexPath)
            ? indexPath
            : reviewIndexCopies.size >= REVIEW_INDEX_COPY_CAPACITY
              ? reviewIndexCopies.keys().next().value
              : undefined;
          const old = evict === undefined ? undefined : reviewIndexCopies.get(evict);
          if (evict !== undefined) reviewIndexCopies.delete(evict);
          reviewIndexCopies.set(indexPath, { directory, stamp });
          published = true;
          if (old) yield* removeReviewCopy(old.directory);
        }),
      );
    },
    Effect.scoped,
    (refresh, _cwd, indexPath) => reviewIndexLocks.withLock(indexPath, refresh),
    Effect.catch((error) => Effect.logDebug("Review index copy unavailable", error)),
  );

  const prepareReviewIndex = Effect.fn("prepareReviewIndex")(function* (
    cwd: string,
    untrackedPaths: ReadonlyArray<string>,
    allowPartial: boolean,
    knownIndexPath: string | undefined,
    isolated: boolean,
    gitConfigArgs: ReadonlyArray<string>,
    forReview: boolean,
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
      // Hashing a large index takes over a third of this add, and nothing verifies this one.
      "-c",
      "index.skipHash=true",
    ];
    let finish: Effect.Effect<unknown> = Effect.void;
    let unchecked: { readonly indexPath: string; readonly indexStamp: string } | undefined;
    if (!isolated) {
      const indexPath = knownIndexPath ?? path.resolve(cwd, indexValue.replace(/\n$/, ""));
      const exists = yield* fileSystem.exists(indexPath);
      if (exists && forReview && hostPlatform === "linux") {
        const indexStamp = yield* readIndexStamp(cwd, indexPath).pipe(
          Effect.orElseSucceed(() => null),
        );
        // Finding stale entries below lets `git diff` take optional locks. It runs `git status` in
        // submodules and nested repositories, which would then lock and write their own indexes.
        if (
          indexStamp !== null &&
          staleReviewIndexes.get(indexPath) !== indexStamp &&
          !pathsToAdd.some((relativePath) => relativePath.endsWith("/")) &&
          (yield* Cache.get(indexWithoutGitlinks, {
            root: cwd,
            stamp: indexStamp,
            modesOnly: yield* gitAtLeast(cwd, 38),
          }).pipe(Effect.orElseSucceed(() => false)))
        ) {
          unchecked = { indexPath, indexStamp };
        }
      }
      const stamp =
        exists && unchecked === undefined
          ? ((yield* readReviewIndexStamp(cwd, indexPath))?.key ?? null)
          : null;
      const copy = reviewIndexCopies.get(indexPath);
      const copiedRefreshed =
        copy !== undefined &&
        copy.stamp === stamp &&
        (yield* copyIndexFile(path.join(copy.directory, "index"), tempIndexPath).pipe(
          Effect.isSuccess,
        ));
      if (exists && !copiedRefreshed) {
        yield* copyIndexFile(indexPath, tempIndexPath);
      } else if (!exists) {
        yield* executeGit(
          "GitVcsDriver.review.emptyIndex",
          cwd,
          [...gitConfigArgs, "read-tree", "--empty"],
          { env },
        );
      }
      if (!copiedRefreshed && stamp !== null) {
        // Runs beside the rest of this read for the reads after it, and ends with this read.
        finish = Fiber.await(
          yield* refreshReviewIndexCopy(cwd, indexPath, stamp).pipe(Effect.forkScoped),
        );
      }
    }
    const addSparse = yield* gitAtLeast(cwd, 34);
    // With core.splitIndex=false this add also writes a standalone index, even from a split copy.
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
    // An index that changed since may have gained a submodule.
    if (
      unchecked !== undefined &&
      (yield* readIndexStamp(cwd, unchecked.indexPath).pipe(Effect.orElseSucceed(() => null))) ===
        unchecked.indexStamp
    ) {
      const { indexPath, indexStamp } = unchecked;
      const readTempStamp = readIndexStamp(cwd, tempIndexPath).pipe(
        Effect.orElseSucceed(() => null),
      );
      const beforeDiff = yield* readTempStamp;
      // `git diff` rewrites its index only when it found unchanged files with stale entries.
      finish = Effect.map(readTempStamp, (afterDiff) => {
        if (afterDiff !== beforeDiff) staleReviewIndexes.set(indexPath, indexStamp);
      });
      // Newer Git skips that rewrite without optional locks.
      return { env: { ...env, GIT_OPTIONAL_LOCKS: "1" }, omitted, finish };
    }
    return { env, omitted, finish };
  });

  const readEmptyTreeHash = Effect.fn("readEmptyTreeHash")(function* (cwd: string) {
    // Git for Windows resolves a NUL argument against the subfolder it runs in, so hash empty stdin.
    const { stdout } = yield* executeGit(
      "GitVcsDriver.review.emptyTree",
      cwd,
      ["hash-object", "-t", "tree", "--stdin"],
      { stdin: "" },
    );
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
    forReview = false,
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
        (onlyPath === undefined || candidate === onlyPath || candidate === `${onlyPath}/`) &&
        !isNulFile(candidate, hostPlatform),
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
      forReview,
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
      true,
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
      readonly stagedDeletions: ReadonlySet<string>;
      readonly untrackedRootsGeneration: number;
      readonly headOid: string | null;
      readonly workingTreeTotals?: { readonly insertions: number; readonly deletions: number };
      readonly indexPath?: string;
      readonly env?: NodeJS.ProcessEnv;
      readonly relaxStatCheck?: boolean;
      readonly gitConfigArgs?: Effect.Effect<readonly string[]>;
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
    const gitConfigArgs = yield* (
      options?.gitConfigArgs ?? Effect.succeed(WORKSPACE_GIT_HARDENED_CONFIG_ARGS)
    );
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
            gitConfigArgs,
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
    const pollStatConfig = options?.relaxStatCheck ? ["-c", "core.checkStat=minimal"] : [];
    const readNumstat = (ref: string) =>
      executeGit(
        "GitVcsDriver.readBranchChangeTotals",
        cwd,
        // Plumbing: porcelain diff refreshes and rewrites the real index, taking index.lock.
        [...gitConfigArgs, ...pollStatConfig, "diff-index", "-M", "--numstat", "-z", ref, "--"],
        {
          allowNonZeroExit: true,
          maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES,
          env: { ...options?.env, ...untracked.env },
        },
      );
    let base = mergeBase;
    let result = yield* readNumstat(base).pipe(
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
      base = yield* readEmptyTreeHash(cwd);
      result = yield* readNumstat(base);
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
    const parsed = parseReviewNumstatWithMeta(result.stdout);
    if (parsed.binaryPaths.size) {
      yield* convertUtf16Files(cwd, parsed, {
        base: base === "HEAD" ? (options?.headOid ?? "HEAD") : base,
        stagedDeletions: options?.stagedDeletions,
      });
    }
    for (const file of parsed.files) {
      insertions += file.additions;
      deletions += file.deletions;
    }
    if ("finish" in untracked) yield* untracked.finish;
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
    const { baseRef, mergeBase } = yield* resolveReviewMergeBase(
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
        baseRef === null ? "HEAD" : `${mergeBase}..HEAD`,
        "--",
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

  // `diff.ignoreSubmodules=all` hides submodule updates. `dirty` shows them without scanning
  // submodule files. As config rather than a flag, it leaves `ignore` in .gitmodules in effect.
  const readReviewSubmoduleConfigArgs = Effect.fn("readReviewSubmoduleConfigArgs")(function* (
    cwd: string,
  ) {
    const hasSubmodules = yield* fileSystem
      .exists(path.join(cwd, ".gitmodules"))
      .pipe(Effect.orElseSucceed(() => false));
    if (!hasSubmodules) return [];
    const setting = yield* executeGit(
      "GitVcsDriver.getReviewDiffPreview.ignoreSubmodules",
      cwd,
      ["config", "--get", "diff.ignoreSubmodules"],
      { allowNonZeroExit: true, env: { GIT_CONFIG: undefined } },
    ).pipe(
      Effect.map((result) => result.stdout.trim()),
      Effect.orElseSucceed(() => ""),
    );
    return setting === "all" ? ["-c", "diff.ignoreSubmodules=dirty"] : [];
  });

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
      // A blob OID from `--raw`, or worktree bytes with a path only if Git may convert them.
      readonly newContent:
        | string
        | {
            readonly bytes: Uint8Array;
            readonly filterPath: string | null;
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
      readonly mayConvert: boolean;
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
        { entries: Array<string>; filter: string | null; autoEol?: boolean; mayConvert?: boolean }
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
        if (attr === "ident" || attr === "working-tree-encoding" || attr === "filter") {
          entry.mayConvert = true;
        }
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
          mayConvert: entry.mayConvert === true || entry.autoEol !== undefined,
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
          autoCrlf = value?.toLowerCase() === "input" || gitBool(value);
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
        const result = yield* readReviewConversionInputs(cwd);
        if (result === null) return null;
        if (result.stdout === "") {
          return { digest: "", externalCleanFilters: new Set<string>(), autoCrlf: false };
        }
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
                    stage.endsWith(" e69de29bb2d1d6434b8b29ae775ad8c2e48c5391 0") ||
                    stage.endsWith(
                      " 473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813 0",
                    )),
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
                      newContent: { bytes: target.bytes, filterPath: null, lfIndex: false },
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
        for (const entry of inspected) {
          if (entry._tag === "done") continue;
          uniqueAttrPaths.add(entry.file.path);
          if (entry.file.previousPath !== null) uniqueAttrPaths.add(entry.file.previousPath);
        }
        const conversions = new Map<
          ReviewDiffFileStat,
          { payload: string; encoded: boolean; autoEol: boolean; mayConvert: boolean }
        >();
        if (uniqueAttrPaths.size > 0) {
          const [conversionConfig, pathAttrs] = yield* Effect.all(
            [
              readConversionConfig(),
              pathAttributes.read([...uniqueAttrPaths].toSorted(), options.env),
            ],
            { concurrency: 2 },
          );
          for (const entry of inspected) {
            if (entry._tag === "done") continue;
            if (conversionConfig === null) {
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
              continue;
            }
            // External clean filters transform worktree bytes via scripts whose edits do not
            // change raw file bytes, attributes, or config; omit fingerprints so clients refetch.
            if (
              entry._tag !== "resolved" &&
              fileAttrs.filter !== null &&
              conversionConfig.externalCleanFilters.has(fileAttrs.filter)
            ) {
              continue;
            }
            const payload = [
              `cfg:${conversionConfig.digest}`,
              `p:${fileAttrs.encoded}`,
              ...(previousAttrs === null ? [] : [`prev:${previousAttrs.encoded}`]),
            ].join("\0");
            conversions.set(entry.file, {
              payload,
              encoded: fileAttrs.encoded.includes(":working-tree-encoding="),
              autoEol: fileAttrs.autoEol ?? conversionConfig.autoCrlf,
              mayConvert: fileAttrs.mayConvert || conversionConfig.autoCrlf,
            });
          }
        }
        // Allocate the shared content-hash byte budget in deterministic file order; files above
        // the budget omit a fingerprint rather than falling back to lossy size+mtime metadata.
        const planned = inspected.map((entry) => {
          if (entry._tag === "done") return entry;
          if (!conversions.has(entry.file)) return { _tag: "done" as const, file: entry.file };
          if (entry._tag === "resolved" || entry._tag === "cached") return entry;
          const cached = workingTreeHashCache.get(entry.fullPath);
          if (cached !== undefined) {
            return {
              _tag: "cached" as const,
              file: entry.file,
              oldTag: entry.oldTag,
              status: entry.status,
              fullPath: entry.fullPath,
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
            reservation: { remaining: size },
            deferred,
          };
        });
        const contents = yield* Effect.forEach(
          planned,
          (entry) => {
            if (entry._tag === "done" || entry._tag === "resolved") return Effect.succeed(null);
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
            return hashed;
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

        // Git consults the index for automatic CRLF conversion only. A working-tree
        // encoding can introduce CR during decoding, before Git normalizes newlines.
        const paths = new Set<string>();
        // Ask Git to inspect the index blobs only for the initial stat of a file read.
        // On confirmation we just need the entry's OID, which is part of the fingerprint.
        let probeEol = false;
        for (const [i, entry] of planned.entries()) {
          const content = contents[i];
          if (!content) continue;
          const conversion = conversions.get(entry.file);
          if (!content.bytes.includes(13) && !conversion?.encoded) continue;
          paths.add(entry.file.path);
          probeEol ||=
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
        }
        const indexByPath = probeEol
          ? yield* readIndexEntries([...paths], options.env, true)
          : paths.size > 0
            ? yield* indexEntries.read([...paths].toSorted(), options.env)
            : undefined;
        return yield* Effect.forEach(planned, (entry, i) =>
          Effect.gen(function* () {
            if (entry._tag === "done") return entry.file;
            const content = contents[i];
            if (entry._tag !== "resolved" && !content) return entry.file;
            const index =
              entry._tag !== "resolved" && paths.has(entry.file.path)
                ? indexByPath?.get(entry.file.path)
                : { entry: "", lfIndex: false };
            if (index == null) return entry.file;
            const { payload: config, mayConvert } = conversions.get(entry.file)!;
            const payload = index.entry === "" ? config : config + "\0idx:" + index.entry;
            let hash = combinedConversionHashCache.get(payload);
            if (hash === undefined) {
              const digested = yield* digest
                .digest(Digest.sha256, new TextEncoder().encode(payload))
                .pipe(
                  Effect.map((bytes) => Hex.encode(bytes).slice(0, 16)),
                  Effect.orElseSucceed(() => null),
                );
              if (digested === null) {
                return entry.file;
              }
              hash = digested;
              combinedConversionHashCache.set(payload, hash);
            }

            if (entry._tag === "resolved") {
              return withFingerprint(
                entry.file,
                formatFingerprint(entry.oldTag, entry.contentTag, hash, entry.status),
                entry.newContent,
              );
            }
            return withFingerprint(
              entry.file,
              formatFingerprint(entry.oldTag, `wt-${content!.hash}`, hash, entry.status),
              {
                bytes: content!.bytes,
                filterPath: mayConvert ? entry.file.path : null,
                lfIndex: index.lfIndex,
              },
            );
          }),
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
      const { bytes, filterPath, lfIndex } = content.newContent;
      const algorithm = newOid.length === 64 ? Digest.sha256 : Digest.sha1;
      const blob = Buffer.concat([Buffer.from(`blob ${bytes.byteLength}\0`), bytes]);
      const raw = yield* digest.digest(algorithm, blob).pipe(Effect.orElseSucceed(() => null));
      if (raw === null) return false;
      const matchesRaw = Hex.encode(raw) === newOid;
      if (filterPath === null) return matchesRaw;
      if (!matchesRaw && (!lfIndex || content.binary)) return false;
      const filtered = yield* executeGit(
        "GitVcsDriver.getReviewDiffPreview.hashObject",
        cwd,
        ["hash-object", `--path=${filterPath}`, "--stdin"],
        { stdin: bytes, env, allowNonZeroExit: true, maxOutputBytes: 1024 },
      ).pipe(
        Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() : "")),
        Effect.orElseSucceed(() => ""),
      );
      if (filtered !== newOid) return false;
      if (matchesRaw) return true;
      // Automatic conversion preserves CRLF when the index already contains it. Require a
      // matching stage-0 entry and prove the only transformation was newline normalization.
      const converted = yield* digest
        .digest(algorithm, crlfToLfBlobObject(bytes))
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
    // Confirm Git's binary section against the raw blobs before substituting display text.
    const renderReview = Effect.fnUntraced(function* (
      parsed: ParsedReviewNumstat,
      files: ReadonlyArray<ReviewDiffFileStat>,
      patch: Pick<GitVcsDriver.ExecuteGitResult, "stdout" | "stdoutTruncated">,
    ) {
      if (parsed.binaryPaths.size === 0) return { ...patch, files };
      const candidates = [...files];
      const deferredPaths = new Set<string>();
      const patches = yield* convertUtf16Files(
        cwd,
        { ...parsed, files: candidates },
        {
          ...(group.length > 1 ? { deferredPaths } : {}),
          commit: input.commitSha !== undefined,
          ignoreWhitespace: input.ignoreWhitespace === true,
          includePatch: patch.stdout.length > 0,
          confirmedContent: (file) => {
            const content = fingerprintedContent.get(file)?.newContent;
            return typeof content === "object" ? content.bytes : content;
          },
        },
      );
      const updated = deferredPaths.size
        ? candidates.filter((file) => !deferredPaths.has(file.path))
        : candidates;
      if (!patches.size || !patch.stdout) return { ...patch, files: updated };
      const converted = updated.filter((file) => patches.has(file.path));
      const sections = splitReviewPatch(patch.stdout);
      let remaining = patchLimit;
      let stdout = "";
      for (const section of sections) {
        const marker = section.indexOf("\nBinary files ");
        const file =
          marker === -1
            ? undefined
            : converted.find((file) => reviewSectionNamesFile(section, file));
        const text =
          file && section.endsWith(" differ\n")
            ? section.slice(0, marker + 1) + patches.get(file.path)
            : section;
        const size = Buffer.byteLength(text);
        if (size > remaining) {
          if (group.length > 1 && stdout) return { stdout, stdoutTruncated: false, files: updated };
          stdout += new TextDecoder().decode(Buffer.from(text).subarray(0, remaining), {
            stream: true,
          });
          return { stdout, stdoutTruncated: true, files: updated };
        }
        remaining -= size;
        stdout += text;
      }
      return { ...patch, stdout, files: updated };
    });
    if (input.commitSha !== undefined || input.file?.sourceKind === "commit") {
      if (!input.commitSha || (input.file && input.file.sourceKind !== "commit")) {
        return yield* reviewCommitError(cwd, "Selected commit request is invalid.");
      }
      const commit = yield* resolveReviewCommit(cwd, input.commitSha);
      const message = yield* Effect.forkChild(readReviewCommitMessage(cwd, commit.sha));
      const diffArgs = [
        ...REVIEW_DIFF_ARGS,
        "--ignore-submodules=none",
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
        Effect.flatMap((stat) => {
          const parsed = parseReviewNumstatWithMeta(stat.stdout);
          return attachFileFingerprints(parsed, { comparesWorktree: false }).pipe(
            Effect.map((files) => ({ parsed, files })),
          );
        }),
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
          ? stats.files
          : yield* confirmFingerprints(
              stats.files,
              patch.stdout,
              readCommitStats.pipe(Effect.map((next) => next.files)),
            );
      const rendered = yield* renderReview(stats.parsed, files, patch);
      const { subject } = yield* Fiber.join(message);
      const diffHash = yield* hashReviewDiff(cwd, rendered.stdout, rendered.files);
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
            diff: rendered.stdout,
            files: rendered.files,
            diffHash,
            truncated: rendered.stdoutTruncated,
            ...(input.metadataOnly && !input.file ? { patchesDeferred: true } : {}),
          },
        ],
      };
    }

    const dirtyRef = sourceKind === "branch-range" ? null : "HEAD";
    const [review, submoduleConfigArgs] = yield* Effect.all(
      [
        tracked !== undefined
          ? Effect.succeed(tracked.review)
          : sourceKind === "working-tree"
            ? Effect.succeed({ baseRef: input.baseRef ?? null, mergeBase: null })
            : previewMergeBase !== undefined
              ? Effect.succeed({ baseRef: input.baseRef ?? null, mergeBase: previewMergeBase })
              : resolveReviewMergeBase(cwd, repository.currentBranch, input.baseRef),
        readReviewSubmoduleConfigArgs(cwd),
      ],
      { concurrency: 2 },
    );

    const diffArgs = [
      ...submoduleConfigArgs,
      ...REVIEW_DIFF_ARGS,
      ...(input.ignoreWhitespace ? ["--ignore-all-space"] : []),
    ];
    const readStats = Effect.fn("GitVcsDriver.getReviewDiffPreview.stat")(function* (
      ref: string,
      env?: NodeJS.ProcessEnv,
      probeEol = true,
    ) {
      const args = [
        // The rewrite that reveals stale entries, which a user can turn off for their own index.
        ...(env ? ["-c", "diff.autoRefreshIndex=true"] : []),
        ...diffArgs,
        "--raw",
        "--no-abbrev",
        "--numstat",
        "-z",
      ];
      const result = yield* executeGit(
        "GitVcsDriver.getReviewDiffPreview.stat",
        cwd,
        [...args, ref, "--", ...pathArgs],
        { allowNonZeroExit: true, maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES, env },
      );
      if (result.exitCode === 0) {
        const parsed = parseReviewNumstatWithMeta(result.stdout);
        return {
          ref,
          parsed,
          files: yield* attachFileFingerprints(parsed, {
            comparesWorktree: true,
            probeEol,
            env,
          }),
        };
      }
      if (ref === "HEAD" && isUnbornHeadStderr(result.stderr)) {
        const emptyTree = yield* readEmptyTreeHash(cwd);
        const stdout = yield* runGitStdoutWithOptions(
          "GitVcsDriver.getReviewDiffPreview.unbornStat",
          cwd,
          [...args, emptyTree, "--", ...pathArgs],
          { maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES, env },
        );
        const parsed = parseReviewNumstatWithMeta(stdout);
        return {
          ref: emptyTree,
          parsed,
          files: yield* attachFileFingerprints(parsed, {
            comparesWorktree: true,
            probeEol,
            env,
          }),
        };
      }
      return yield* new GitCommandError({
        operation: "GitVcsDriver.getReviewDiffPreview.stat",
        cwd,
        command: "git diff --numstat",
        detail: "Could not read complete diff statistics.",
        exitCode: result.exitCode,
      });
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
        indexedStat.files.some(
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
      if (mode === "metadata" || stat.files.length === 0) {
        return yield* renderReview(stat.parsed, stat.files, { stdout: "", stdoutTruncated: false });
      }
      const patch = yield* readPatch(stat.ref, env);
      if (input.file === undefined) return yield* renderReview(stat.parsed, stat.files, patch);
      const files = yield* confirmFingerprints(
        stat.files,
        patch.stdout,
        readStats(stat.ref, env, false).pipe(Effect.map((next) => next.files)),
        env,
      );
      return yield* renderReview(stat.parsed, files, patch);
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
      if (index && "finish" in index) yield* index.finish;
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
    // Stay well below Windows' command-line limit.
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
      {
        maxOutputBytes: REVIEW_DIFF_FILE_MAX_OUTPUT_BYTES,
        decodeStdout: (bytes) => decodeUtf16(bytes) ?? decodeGitText(bytes),
      },
    );
    if (result.stdout.includes("\0")) {
      return yield* reviewDiffFileError(input, `Cannot expand binary file '${relativePath}'.`);
    }
    return result.stdout;
  });

  const readWorkingTreeReviewBytes = Effect.fn("readWorkingTreeReviewBytes")(function* (
    input: Pick<ReviewDiffFileContentsInput, "cwd" | "newPath">,
    repositoryRoot: string,
    limit = REVIEW_DIFF_FILE_MAX_OUTPUT_BYTES,
    confirmed?: Uint8Array,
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
    const tooLarge = () =>
      fileError("fs.stat", `Diff file '${input.newPath}' exceeds the 1 MB expansion limit.`);
    if (info.size > BigInt(limit) || (confirmed && confirmed.byteLength > limit))
      return yield* tooLarge();
    if (confirmed) return confirmed;
    const chunks = yield* Stream.runCollect(
      fileSystem.stream(realTarget, { bytesToRead: limit + 1 }),
    ).pipe(
      Effect.mapError((cause) =>
        fileError("fs.readFile", `Could not read diff file '${input.newPath}'.`, cause),
      ),
    );
    const bytes = Buffer.concat(chunks);
    if (bytes.length > limit) return yield* tooLarge();
    return bytes;
  });

  const readWorkingTreeReviewFile = Effect.fn("readWorkingTreeReviewFile")(function* (
    input: ReviewDiffFileContentsInput,
    repositoryRoot: string,
  ) {
    const bytes = yield* readWorkingTreeReviewBytes(input, repositoryRoot);
    const utf16 = decodeUtf16(bytes);
    if (utf16 !== null) return utf16;
    if (bytes.includes(0)) {
      return yield* reviewDiffFileError(input, `Cannot expand binary file '${input.newPath}'.`);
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
    const readOldContents =
      input.changeType === "new"
        ? Effect.succeed("")
        : Effect.gen(function* () {
            const oldRevision =
              input.sourceKind === "working-tree"
                ? (input.baseRef ?? "HEAD")
                : (yield* resolveReviewMergeBase(input.cwd, null, input.baseRef ?? undefined))
                    .mergeBase;
            return yield* readReviewFileAtRevision(input, oldRevision, input.oldPath);
          });
    const readNewContents =
      input.changeType === "deleted"
        ? Effect.succeed("")
        : Effect.gen(function* () {
            const repositoryRoot = yield* runGitStdout(
              "GitVcsDriver.getReviewDiffFileContents.repositoryRoot",
              input.cwd,
              ["rev-parse", "--show-toplevel"],
            ).pipe(Effect.map((value) => value.replace(/\n$/, "")));
            if (repositoryRoot.length === 0) {
              return yield* reviewDiffFileError(
                input,
                "Could not resolve the Git repository root.",
              );
            }
            return yield* readWorkingTreeReviewFile(input, repositoryRoot);
          });
    const [oldContents, newContents] = yield* Effect.all([readOldContents, readNewContents], {
      concurrency: 2,
    });
    return { oldContents, newContents };
  });

  const readConfigValue: GitVcsDriver.GitVcsDriver["Service"]["readConfigValue"] = (cwd, key) =>
    runGitStdout("GitVcsDriver.readConfigValue", cwd, ["config", "--get", key], true).pipe(
      Effect.map(trimAsciiWhitespace),
      Effect.map((trimmed) => (trimmed.length > 0 ? trimmed : null)),
    );

  // Git never waits for .git/config.lock, and git run outside T3, such as an agent's, can hold it.
  // Only writes that are safe to repeat retry.
  const retryWhileConfigLocked = <A>(effect: Effect.Effect<A, GitCommandError>) =>
    effect.pipe(
      Effect.retry({
        while: (error) => error.reason === "config_locked",
        times: 10,
        schedule: Schedule.spaced("50 millis"),
      }),
    );

  const writeConfigValue: GitVcsDriver.GitVcsDriver["Service"]["writeConfigValue"] = Effect.fn(
    "writeConfigValue",
  )(function* (input) {
    yield* executeGitWithStableDiagnostics(
      "GitVcsDriver.writeConfigValue",
      input.cwd,
      ["config", input.key, input.value],
      { writesSharedConfig: true },
    ).pipe(retryWhileConfigLocked);
  });

  // Git refuses, or resolves to nothing, a name that a branch and a tag share.
  const qualifyBranchName = Effect.fnUntraced(function* (cwd: string, refName: string) {
    return !refName.startsWith("refs/") && (yield* branchExists(cwd, refName))
      ? `refs/heads/${refName}`
      : refName;
  });

  // `git branch` writes a remote start point's upstream itself and fails outright if the
  // config is locked, so tracking is recorded afterwards by a write that retries.
  const createBranchAt = Effect.fn("createBranchAt")(function* (
    operation: string,
    input: GitVcsDriver.GitCreateBranchInput,
    fallbackErrorDetail: string,
  ) {
    yield* refuseRevisionAsNewBranchName(operation, input.cwd, input.branch);
    // `git branch` does not read a lone - as the previous checkout.
    const startPoint =
      input.startPoint === "-" ? "@{-1}" : yield* qualifyBranchName(input.cwd, input.startPoint);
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
    yield* executeGitWithStableDiagnostics(
      `${operation}.track`,
      input.cwd,
      ["branch", `--set-upstream-to=${startRef}`, "--", input.branch],
      { writesSharedConfig: true },
    ).pipe(
      retryWhileConfigLocked,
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
      [
        "rev-parse",
        "--symbolic-full-name",
        "--verify",
        "--end-of-options",
        yield* qualifyBranchName(cwd, refName),
      ],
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

  const readGitRefsSnapshot = Effect.fn("readGitRefsSnapshot")(function* (gitCommonDir: string) {
    const fetchCwd =
      path.basename(gitCommonDir) === ".git" ? path.dirname(gitCommonDir) : gitCommonDir;
    const gitDirArgs = ["--git-dir", gitCommonDir] as const;
    // Read occupancy first so a concurrent worktree addition changes the cached stamp.
    const worktrees = yield* Cache.get(worktreeBranchPathsCache, gitCommonDir);
    const [refsResult, remoteNamesResult] = yield* Effect.all(
      [
        executeGitWithStableDiagnostics(
          "GitVcsDriver.listRefs.snapshotRefs",
          fetchCwd,
          [
            ...gitDirArgs,
            "for-each-ref",
            "--format=%(refname)%09%(committerdate:unix)%09%(symref)%09%(upstream)",
            "refs/heads",
            "refs/remotes",
          ],
          {
            timeoutMs: 30_000,
            maxOutputBytes: 16 * 1024 * 1024,
            fallbackErrorDetail: "Git ref snapshot enumeration failed.",
          },
        ).pipe(
          Effect.tapError((error) =>
            Effect.sync(() => {
              // A missing tip can be restored without moving the ref. Every worktree shares
              // the failed listing, so each needs to reload even if its digest still matches.
              if (error.exitCode !== 128) return;
              for (const snapshot of lastRefSnapshotDigestByCwd.values()) {
                if (snapshot.gitCommonDir === gitCommonDir) snapshot.digest = null;
              }
            }),
          ),
        ),
        executeGit("GitVcsDriver.listRefs.remoteNames", fetchCwd, [...gitDirArgs, "remote"], {
          timeoutMs: 5_000,
          allowNonZeroExit: true,
        }),
      ],
      { concurrency: 2 },
    );

    const remoteNamesInGitOrder =
      remoteNamesResult.exitCode === 0 ? parseRemoteNamesInGitOrder(remoteNamesResult.stdout) : [];
    const remoteNames =
      remoteNamesResult.exitCode === 0 ? parseRemoteNames(remoteNamesResult.stdout) : [];
    if (remoteNamesResult.exitCode !== 0 && remoteNamesResult.stderr.trim().length > 0) {
      yield* Effect.logWarning(
        `GitVcsDriver.listRefs: remote name lookup returned code ${remoteNamesResult.exitCode} for ${gitCommonDir}: ${remoteNamesResult.stderr.trim()}. Falling back to an empty remote name list.`,
      );
    }
    // Like `rev-parse --verify`, for-each-ref resolves a symref chain and skips a dangling one.
    const originHead = /^refs\/remotes\/origin\/HEAD\t[^\t]*\t([^\t\n]+)/m.exec(refsResult.stdout);
    const originDefaultBranch = originHead
      ? parseDefaultBranchFromRemoteHeadRef(originHead[1]!, "origin")
      : null;
    // Same fallback as resolvePrimaryDefaultBranchName: without an origin, the first remote is primary.
    const [firstRemoteName] = remoteNamesInGitOrder;
    const fallbackRemoteName =
      originDefaultBranch === null &&
      firstRemoteName !== undefined &&
      !remoteNamesInGitOrder.includes("origin")
        ? firstRemoteName
        : null;
    const defaultBranch =
      fallbackRemoteName === null
        ? originDefaultBranch
        : yield* resolveDefaultBranchName(fetchCwd, fallbackRemoteName, gitDirArgs);
    const defaultRemoteName = fallbackRemoteName ?? "origin";
    const localBranches: Array<{ readonly ref: VcsRef; readonly lastCommit: number }> = [];
    const remoteBranches: Array<{ readonly ref: VcsRef; readonly lastCommit: number }> = [];

    for (const line of refsResult.stdout.split("\n")) {
      if (line.length === 0) continue;
      const [fullRefName, lastCommitRaw, symbolicTarget, upstreamRef] = line.split("\t");
      if (!fullRefName || symbolicTarget) continue;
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
      if (!fullRefName.startsWith("refs/remotes/")) continue;

      const name = fullRefName.slice("refs/remotes/".length);
      const parsedRemoteRef = parseRemoteRefWithRemoteNames(name, remoteNames);
      const remoteBranch: VcsRef = {
        name,
        current: false,
        isRemote: true,
        isDefault:
          defaultBranch !== null &&
          parsedRemoteRef?.remoteName === defaultRemoteName &&
          parsedRemoteRef.branchName === defaultBranch,
        worktreePath: null,
        ...(parsedRemoteRef ? { remoteName: parsedRemoteRef.remoteName } : {}),
      };
      remoteBranches.push({ ref: remoteBranch, lastCommit });
    }

    const byRecencyThenName = (
      left: { readonly ref: VcsRef; readonly lastCommit: number },
      right: { readonly ref: VcsRef; readonly lastCommit: number },
    ) =>
      left.lastCommit !== right.lastCommit
        ? right.lastCommit - left.lastCommit
        : left.ref.name.localeCompare(right.ref.name);

    return {
      defaultBranch,
      localBranches: localBranches.toSorted(byRecencyThenName).map(({ ref }) => ref),
      remoteBranches: remoteBranches.toSorted(byRecencyThenName).map(({ ref }) => ref),
      hasPrimaryRemote: remoteNames.length > 0,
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
  // Readers only ask for the current epoch and Cache expires entries lazily, so a superseded
  // snapshot (megabytes in a repository with many remote branches) would stay until evicted.
  const advanceListRefsEpoch = Effect.fn("GitVcsDriver.advanceListRefsEpoch")(function* (
    gitCommonDir: string,
  ) {
    const previous = listRefsEpochByCommonDir.get(gitCommonDir);
    const epoch = bumpListRefsEpoch(gitCommonDir);
    if (previous !== undefined) {
      yield* Cache.invalidate(
        listRefsSnapshotCache,
        new GitRefsSnapshotCacheKey({ gitCommonDir, epoch: previous }),
      );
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
  const invalidateListRefsSnapshots = Effect.fn("GitVcsDriver.invalidateListRefsSnapshots")(
    function* (gitCommonDir: string, generation: number) {
      bumpListRefsGeneration(gitCommonDir);
      yield* advanceListRefsEpoch(gitCommonDir);
      yield* Cache.invalidate(
        listRefsRefreshSnapshotCache,
        new GitRefsRefreshCacheKey({ gitCommonDir, generation }),
      );
    },
  );
  const resolveListRefsSnapshot = Effect.fn("resolveListRefsSnapshot")(function* (
    gitCommonDir: string,
    refresh: boolean,
  ) {
    while (true) {
      const generation = currentListRefsGeneration(gitCommonDir);
      const currentEpoch = listRefsEpochByCommonDir.get(gitCommonDir);
      if (refresh || currentEpoch === undefined) {
        const key = new GitRefsRefreshCacheKey({ gitCommonDir, generation });
        const cached = yield* Cache.getOption(listRefsRefreshSnapshotCache, key);
        if (Option.isNone(cached)) {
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
      const snapshot = yield* Cache.get(
        listRefsSnapshotCache,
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

  // Single-flight only: concurrent ref lists share one read, and none outlives a checkout.
  const listRefsCurrentBranchCache = yield* Cache.makeWith(
    (key: GitCurrentBranchCacheKey) =>
      readLiveCurrentBranch("GitVcsDriver.listRefs.currentBranch", key.cwd, key),
    { capacity: REPOSITORY_PATHS_CACHE_CAPACITY, timeToLive: () => Duration.zero },
  );

  const listRefs: GitVcsDriver.GitVcsDriver["Service"]["listRefs"] = Effect.fn("listRefs")(
    function* (input) {
      const repositoryPaths = yield* resolveCheckoutRepositoryPaths(
        input.cwd,
        input.refresh === true,
      ).pipe(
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
          resolveListRefsSnapshot(repositoryPaths.gitCommonDir, input.refresh === true),
          Cache.get(
            listRefsCurrentBranchCache,
            new GitCurrentBranchCacheKey({
              cwd: normalizeRepositoryPathsCacheKey(input.cwd),
              physicalCwd: repositoryPaths.physicalCwd,
              gitDir: repositoryPaths.gitDir,
              gitCommonDir: repositoryPaths.gitCommonDir,
              worktreeRoot: repositoryPaths.worktreeRoot,
            }),
          ).pipe(Effect.orElseSucceed(() => null)),
        ],
        { concurrency: 2 },
      );
      const { worktreeRoot } = repositoryPaths;
      const views = snapshotRefViews(snapshot);
      // The snapshot misses a branch created outside T3 Code until it refreshes. An unborn HEAD
      // names a branch with no ref yet, so the ref must exist before it is listed.
      const currentBranchUnlisted = currentBranch !== null && !views.localNames.has(currentBranch);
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
        !views.localNames.has(queriedName) &&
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
      // A detached checkout still holds the branch it is rebasing or bisecting.
      const operationBranch =
        currentBranch === null && worktreeRoot !== null
          ? yield* readOperationBranch(worktreeRoot)
          : null;
      const currentLocals: Array<VcsRef> = [];
      const defaultLocals: Array<VcsRef> = [];
      const otherLocals: Array<VcsRef> = [];
      const addLocal = (ref: VcsRef) =>
        (ref.current ? currentLocals : ref.isDefault ? defaultLocals : otherLocals).push(ref);
      unlistedCurrentBranch.forEach(addLocal);
      unlistedQueriedBranch.forEach(addLocal);
      for (const ref of snapshot.localBranches) {
        const current = ref.name === currentBranch;
        addLocal({
          ...ref,
          worktreePath:
            worktreeRoot === null
              ? ref.worktreePath
              : current || ref.name === operationBranch
                ? worktreeRoot
                : ref.worktreePath === worktreeRoot
                  ? null
                  : ref.worktreePath,
          current,
        });
      }
      const remoteView: RemoteRefsView = input.includeMatchingRemoteRefs
        ? "all"
        : input.refKind === "remote"
          ? "remote"
          : "mixed";
      const extraLocals = [...unlistedCurrentBranch, ...unlistedQueriedBranch];
      let remotes: RemoteRefsByPriority | null = null;
      if (input.refKind !== "local") {
        if (extraLocals.length > 0 && remoteView !== "all") {
          // Visibility against names the snapshot does not hold is not worth keeping.
          const localNames = new Set(views.localNames);
          for (const ref of extraLocals) localNames.add(ref.name);
          remotes = partitionRemoteRefs(snapshot.remoteBranches, remoteView, localNames);
        } else {
          remotes = views.remotes.get(remoteView) ?? null;
          if (remotes === null) {
            remotes = partitionRemoteRefs(snapshot.remoteBranches, remoteView, views.localNames);
            views.remotes.set(remoteView, remotes);
          }
        }
      }
      // Current first, then defaults, then the rest, with locals ahead of remotes in each tier.
      const segments =
        remotes === null
          ? [currentLocals, defaultLocals, otherLocals]
          : input.refKind === "remote"
            ? [remotes.defaults, remotes.rest]
            : [currentLocals, defaultLocals, remotes.defaults, otherLocals, remotes.rest];
      const refs = pageRefSegments({
        segments,
        query: input.query,
        cursor: input.cursor,
        limit: input.limit,
      });

      return {
        ...(repositoryPaths.isAtRepositoryRoot === undefined
          ? {}
          : { isAtRepositoryRoot: repositoryPaths.isAtRepositoryRoot }),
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

  // False when Git has to re-read the files.
  const settleNewWorktree = Effect.fn("GitVcsDriver.createWorktree.settle")(
    function* (worktreePath: string, tracePath: string, commands: number) {
      if (!startedOnlyGit(yield* fileSystem.readFileString(tracePath), commands)) return false;
      const index = yield* runGitStdout("GitVcsDriver.createWorktree.indexPath", worktreePath, [
        "rev-parse",
        "--git-path",
        "index",
      ]);
      const indexPath = path.resolve(worktreePath, index.trim());
      const failed = (cause: unknown) =>
        new GitCommandError({
          operation: "GitVcsDriver.createWorktree.settle",
          command: "swap settled index",
          cwd: worktreePath,
          detail: "Failed to save the settled worktree index.",
          cause,
        });
      const now = yield* Clock.currentTimeMillis;
      return yield* Effect.acquireUseRelease(
        Effect.sync(() => indexRefreshCopyPath(indexPath, now, ++indexRefreshCopies)),
        (copyPath) =>
          Effect.gen(function* () {
            const { key, mtimeNs } = yield* Effect.tryPromise({
              try: () => indexFileStamp(indexPath),
              catch: failed,
            });
            const indexSecond = Number(mtimeNs / 1_000_000_000n);
            if (
              !(yield* settleCheckout({ root: worktreePath, indexPath, indexSecond, copyPath }))
            ) {
              return false;
            }
            return (yield* replaceIndex(copyPath, indexPath, key, failed)) !== undefined;
          }),
        (copyPath) =>
          removeIndexRefreshCopy(copyPath).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
          ),
      );
    },
    Effect.timeoutOption(WORKTREE_INDEX_REFRESH_TIMEOUT_MS),
    Effect.map(Option.getOrElse(() => false)),
    Effect.catch((cause) =>
      Effect.logDebug("new worktree files could not be settled", { cause }).pipe(Effect.as(false)),
    ),
  );

  // A checkout stamps most files in the second it writes the index, and Git re-reads every file
  // stamped in the index's own second or later ("racily clean") on each status, diff and add.
  // T3's own git calls never rewrite a worktree's index, so refresh it once.
  const refreshNewWorktreeIndex = Effect.fn("refreshNewWorktreeIndex")(function* (
    worktreePath: string,
    // `started` refreshes now, but a second pass, when the first came too early, waits like `later`.
    when: "now" | "started" | "later",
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
    if (when !== "later") yield* refresh();
    const refreshedSecond = when === "later" ? checkoutSecond : yield* indexSecond;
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
    if (delay <= 0 && when !== "later") return yield* refresh();
    if (when === "now") {
      yield* Effect.sleep(Duration.millis(delay));
      return yield* refresh();
    }
    // Waiting here would hold up the thread's agent, and refreshing in place later would hold the
    // index lock while its setup script and agent run Git. So refresh a copy in the background and
    // take the lock only to swap it in, unless Git holds it or the index changed since the copy.
    const copyPath = indexRefreshCopyPath(
      indexPath,
      yield* Clock.currentTimeMillis,
      ++indexRefreshCopies,
    );
    const lockPath = `${indexPath}.lock`;
    const swapFailed = (cause: unknown) =>
      new GitCommandError({
        operation: "GitVcsDriver.createWorktree.swapRefreshedIndex",
        command: "swap refreshed index",
        cwd: worktreePath,
        detail: "Failed to swap the refreshed worktree index.",
        cause,
      });
    yield* Effect.gen(function* () {
      yield* Effect.sleep(Duration.millis(Math.max(0, delay)));
      const copied = yield* Effect.tryPromise({
        try: () => indexFileStamp(indexPath),
        catch: swapFailed,
      });
      yield* fileSystem.copyFile(indexPath, copyPath);
      // Keep the checkout's timestamp so this refresh still re-reads the files stamped in it.
      yield* fileSystem.utimes(copyPath, checkoutTime, checkoutTime);
      yield* refresh({ GIT_INDEX_FILE: copyPath });
      // Synchronous, so a busy event loop cannot stretch the time a Git command finds the lock.
      // link fails when the lock exists; once it is ours, release it on any failure.
      let heldLock: string | undefined;
      yield* Effect.try({
        try: () => {
          const identity = indexLockIdentity(NodeFS.statSync(copyPath, { bigint: true }));
          NodeFS.linkSync(copyPath, lockPath);
          heldLock = identity;
          if (lockedIndexKey(indexPath) === copied.key) NodeFS.renameSync(lockPath, indexPath);
          else NodeFS.rmSync(lockPath);
          heldLock = undefined;
        },
        catch: swapFailed,
      }).pipe(
        Effect.ensuring(
          Effect.suspend(() =>
            heldLock === undefined ? Effect.void : releaseIndexLock(lockPath, heldLock),
          ),
        ),
      );
    }).pipe(
      Effect.ensuring(
        removeIndexRefreshCopy(copyPath).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
        ),
      ),
      Effect.ignore({ log: "Debug" }),
      FiberMap.run(indexRefreshes, path.resolve(worktreePath)),
    );
  });

  const findRegistrations = Effect.fnUntraced(function* (
    resolveCommonDir: ReturnType<typeof readGitCommonDir>,
    file: "locked" | "gitdir",
    matches: (value: string, adminDir: string) => boolean,
  ) {
    const commonDir = yield* resolveCommonDir;
    if (commonDir === null) return [];
    const registrations = path.join(commonDir, "worktrees");
    const entries = yield* fileSystem.readDirectory(registrations).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed([]),
      ),
    );
    return yield* Effect.filter(
      entries.map((entry) => path.join(registrations, entry)),
      (adminDir) =>
        fileSystem.readFileString(path.join(adminDir, file)).pipe(
          Effect.map((value) => matches(value.replace(/\r?\n$/, ""), adminDir)),
          Effect.orElseSucceed(() => false),
        ),
      { concurrency: 8 },
    );
  });

  const findLockedRegistrations = (
    resolveCommonDir: ReturnType<typeof readGitCommonDir>,
    reason: string,
  ) => findRegistrations(resolveCommonDir, "locked", (locked) => locked === reason);

  // Git writes the lock reason during registration, before checkout or user hooks can run.
  const releaseWorktreeRegistration = Effect.fn("releaseWorktreeRegistration")(function* (
    cwd: string,
    resolveCommonDir: ReturnType<typeof readGitCommonDir>,
    reason: string,
    remove: boolean,
  ) {
    for (const adminDir of yield* findLockedRegistrations(resolveCommonDir, reason)) {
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

  // Ask HEAD, because sparse patterns can leave .gitmodules out of the working tree.
  const hasGitmodules = (repositoryPath: string) =>
    runGitStdout("GitVcsDriver.findSubmodules", repositoryPath, [
      "ls-tree",
      "-z",
      "HEAD",
      "--",
      ":/.gitmodules",
    ]).pipe(Effect.map((entry) => entry.length > 0));

  const updateWorktreeSubmodules = Effect.fn("updateWorktreeSubmodules")(function* (
    worktreePath: string,
    options?: Pick<GitVcsDriver.CreateWorktreeOptions, "progress" | "submodules">,
  ) {
    const progress = options?.progress;
    // worktree add leaves submodules empty, potentially omitting project skills, tools or source.
    const probe = yield* hasGitmodules(worktreePath).pipe(Effect.option);
    if (probe._tag === "None") return;
    const hasSubmodules = probe.value;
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
            ),
          onSuccess: () =>
            progress?.onSubmodulesFinished
              ? progress.onSubmodulesFinished({ ok: true, detail: null })
              : Effect.void,
        }),
      );
    }
  });

  // The worktree a branch is checked out in, "" for none, null before Git 2.23. Unlike
  // `worktree list`, this reads no worktree's drive, so one that hangs cannot block it.
  const readBranchWorktree = Effect.fnUntraced(function* (cwd: string, branch: string) {
    const ref = `refs/heads/${branch}`;
    const { exitCode, stdout } = yield* executeGit(
      "GitVcsDriver.readBranchWorktree",
      cwd,
      ["for-each-ref", "--format=%(refname) %(worktreepath)", ref],
      { allowNonZeroExit: true },
    );
    if (exitCode !== 0) return null;
    const line = stdout.split("\n").find((entry) => entry.startsWith(`${ref} `));
    return line?.slice(ref.length + 1) ?? "";
  });

  // Keep ownership outside the checkout so it never appears in status or collides with a tracked file.
  const earlyWorktreeMarker = (folder: string) =>
    linkedAdminDir(folder).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.map(Option.map((admin) => path.join(admin, "t3-early"))),
      Effect.map(Option.getOrUndefined),
    );

  // By project folder: a worktree created while the message that will use it is typed.
  const makeEarlyWorktree = (path: string, commitSha: string) => ({
    path,
    commitSha,
    ready: Deferred.makeUnsafe<string | undefined, GitCommandError>(),
    used: Deferred.makeUnsafe<void>(),
  });
  const earlyWorktrees = new Map<string, ReturnType<typeof makeEarlyWorktree>>();

  // By launch: a checkout whose hook failed. In memory only, so a restart forgets who made it.
  const failedCheckouts = new Map<string, { path: string; branch: string; identity: string }>();

  /** Differs for a later worktree at the same path. Undefined when `branch` is not checked out. */
  const checkoutIdentity = Effect.fnUntraced(
    function* (cwd: string, folder: string, branch: string) {
      const admin = yield* linkedAdminDir(folder).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.flatMap(Effect.fromOption),
      );
      const head = ["symbolic-ref", "--quiet", "HEAD"];
      const ref = yield* runGitStdout("GitVcsDriver.createWorktree.readFailed", folder, head);
      if (ref.trim() !== `refs/heads/${branch}`) return undefined;
      // Git writes this file once, when it registers the worktree.
      const { dev, ino, mtime } = yield* fileSystem.stat(path.join(admin, "commondir"));
      const written = Option.getOrUndefined(mtime)?.getTime();
      return [yield* readGitCommonDir(cwd), admin, dev, Option.getOrUndefined(ino), written].join();
    },
    Effect.orElseSucceed(() => undefined),
  );

  const rememberFailedCheckout = Effect.fnUntraced(function* (
    launchId: string | undefined,
    cwd: string,
    folder: string | undefined,
    branch: string,
    error: { readonly exitCode?: number | undefined } | undefined,
  ) {
    // Git exits with the hook's own code. 128 is its own failure, and a killed Git has none: either
    // can leave half a checkout.
    if (!launchId || !folder || error?.exitCode === undefined || error.exitCode === 128) return;
    // Before 2.36 Git cannot run a hook by itself. Later ones exit 129 for help, and 0 from 2.56.
    const help = yield* executeGit("GitVcsDriver.createWorktree.hookHelp", cwd, ["hook", "-h"], {
      allowNonZeroExit: true,
    });
    if (help.exitCode !== 129 && help.exitCode !== 0) return;
    const identity = yield* checkoutIdentity(cwd, folder, branch);
    if (identity) failedCheckouts.set(launchId, { path: folder, branch, identity });
  });

  /** Runs the hook again in the worktree `launchId` left, if it is still that one. */
  const resumeFailedCheckout = Effect.fnUntraced(function* (
    cwd: string,
    failed: { path: string; branch: string; identity: string },
    resolveCommonDir: ReturnType<typeof readGitCommonDir>,
    isTaken: GitVcsDriver.CreateWorktreeOptions["checkoutIsTaken"] = () => Effect.succeed(false),
  ) {
    return yield* withWorktreeCreationLock(
      `${yield* resolveCommonDir}\0${failed.branch}`,
      Effect.gen(function* () {
        const { path: worktreePath, branch, identity } = failed;
        if ((yield* checkoutIdentity(cwd, worktreePath, branch)) !== identity) return false;
        const { commitSha } = yield* resolveCommit({ cwd: worktreePath, revision: "HEAD" });
        if (yield* isTaken(worktreePath)) return false;
        yield* runPostCheckoutHook(execute, { cwd, worktreePath, commit: commitSha });
        // A hook can run for minutes, long enough for another thread to move in.
        return !(yield* isTaken(worktreePath));
      }),
    );
  });

  const createWorktree = Effect.fn("createWorktree")(function* (
    input: VcsCreateWorktreeInput,
    options: GitVcsDriver.CreateWorktreeOptions | undefined,
    resolveCommonDir: ReturnType<typeof readGitCommonDir>,
    resumedPath?: string,
  ) {
    yield* refuseOptionLikeRefName("GitVcsDriver.createWorktree", input.cwd, input.refName);
    yield* refuseOptionLikeRefName("GitVcsDriver.createWorktree", input.cwd, input.newRefName);
    // Git reports the prefix from its physical cwd, so aliases and 8.3 names need no comparison.
    const prefix = yield* executeGit("GitVcsDriver.createWorktree.checkRoot", input.cwd, [
      "rev-parse",
      "--show-prefix",
    ]);
    // A tracked subfolder is a monorepo package; an untracked one only sits inside the repository.
    if (
      prefix.stdout.trim() !== "" &&
      (yield* executeGit(
        "GitVcsDriver.createWorktree.checkTracked",
        input.cwd,
        ["rev-parse", "--verify", "--quiet", "HEAD:./"],
        { allowNonZeroExit: true },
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
    const targetBranch = input.newRefName ?? input.refName;
    const resolveWorktreePath = Effect.gen(function* () {
      if (input.path != null) return input.path;
      // Resolve sub/.. before taking the basename.
      const repoName = path.basename(path.resolve(input.cwd));
      const parentDir = resolveWorktreesDirectory(
        options?.worktreesDirectory ?? "",
        worktreesDir,
        path,
        yield* HostProcess.HomeDirectory,
      );
      if (parentDir === null) {
        return yield* new GitCommandError({
          operation: "GitVcsDriver.createWorktree",
          command: "git worktree add",
          cwd: input.cwd,
          detail: `The worktree location "${options?.worktreesDirectory}" must be an absolute folder on this machine, not a drive root. Change it in Settings → Worktrees.`,
        });
      }
      const identity = `${yield* resolveCommonDir}\0${targetBranch}`;
      const hash = yield* digest.digest(Digest.sha256, new TextEncoder().encode(identity));
      // UTF-8 bytes bound UTF-16 length too, leaving room for files on Windows.
      let prefix = "";
      for (const character of targetBranch.replace(/\//g, "-")) {
        if (Buffer.byteLength(prefix + character) > 23) break;
        prefix += character;
      }
      const basePath = path.join(parentDir, repoName, `${prefix}-${Hex.encode(hash).slice(0, 16)}`);
      return basePath;
    });
    const newRefName = input.newRefName;
    // Read sparse patterns before the branch exists so a missing pattern file leaves nothing behind.
    // Older Git still creates worktrees normally, but cannot prove ownership for cancellation.
    const { rawWorktreePath, sparsePatterns, addHelp } = yield* Effect.all(
      {
        rawWorktreePath: resolveWorktreePath,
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

    const checkoutRef = newRefName ?? input.refName;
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

    // A removed worktree with a saved HEAD comes back to its own folder, so no other may take it.
    const isSaved = (worktreePath: string) =>
      findSavedWorktreeHead({ cwd: input.cwd, path: worktreePath }).pipe(
        Effect.map((saved) => saved !== null),
      );
    const basePath = path.resolve(input.cwd, rawWorktreePath);
    const savedBefore = savedHeads;
    // These reads leave the repository alone, so they share one round trip before the checkout.
    const [configuredCheckoutWorkers, base, baseIsSaved] = yield* Effect.all(
      [
        readConfigValue(input.cwd, "checkout.workers"),
        input.newRefName && input.baseRefName
          ? resolveBranchBase(input.cwd, input.baseRefName)
          : Effect.succeed(null),
        input.path == null ? isSaved(basePath) : Effect.succeed(false),
      ],
      { concurrency: "unbounded" },
    );
    const checkoutWorkers = configuredCheckoutWorkers ?? defaultCheckoutWorkers(hostPlatform);
    // The cache clones a full checkout, so a sparse worktree uses Git's own checkout.
    const fastCheckout =
      checkoutCache !== undefined && options?.fastCheckout === true && sparsePatterns === null;
    const cacheGeneration = fastCheckout ? yield* checkoutCache.currentGeneration : 0;
    // Each is set inside the uninterruptible step it records: a pending cancel surfaces as it ends,
    // so the cleanup below never deletes a branch this call did not create.
    let createdBranch = false;
    let claimed = false;
    let pickedPath: string | undefined;
    let settled = false;
    const onWorktreeClaimed = progress?.onWorktreeClaimed;
    const { worktreePath, cloned } = yield* withWorktreeCreationLock(
      `${yield* resolveCommonDir}\0${targetBranch}`,
      Effect.gen(function* () {
        if (resumedPath) return { worktreePath: resumedPath, cloned: null };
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
        }
        // Later steps run git inside the worktree, so resolve a relative path the way
        // worktree add does.
        let worktreePath = basePath;
        if (input.path == null) {
          // The name is stable per branch, so a folder left by an earlier worktree must not block it.
          for (
            let suffix = 2;
            (yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => false))) ||
            // A removal since the read above may have saved this one.
            (worktreePath === basePath && savedHeads === savedBefore
              ? baseIsSaved
              : yield* isSaved(worktreePath));
            suffix++
          ) {
            worktreePath = `${basePath}-${suffix}`;
          }
          pickedPath = worktreePath;
        }
        const early = input.path == null ? earlyWorktrees.get(input.cwd) : undefined;
        if (early && newRefName) {
          const ref = `refs/heads/${newRefName}`;
          const git = (cwd: string, ...args: string[]) =>
            runGit("GitVcsDriver.createWorktree.useEarly", cwd, args);
          const { commitSha } = yield* resolveCommit({ cwd: input.cwd, revision: ref });
          const taken = Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              // Only one move can succeed, so neither a second send nor its deletion can share it.
              const moved = yield* restore(Deferred.await(early.ready)).pipe(
                Effect.tap(git(input.cwd, "worktree", "move", "--", early.path, worktreePath)),
                Effect.tap((marker) =>
                  marker ? fileSystem.remove(marker).pipe(Effect.ignore) : Effect.void,
                ),
                Effect.isSuccess,
              );
              if (!moved) return false;
              yield* Deferred.succeed(early.used, undefined);
              const target = { cwd: input.cwd, path: worktreePath, force: true };
              const remove = removeWorktree(target).pipe(Effect.ignore);
              yield* git(worktreePath, "symbolic-ref", "HEAD", ref).pipe(
                Effect.onError(() => remove),
              );
              // Held back until now, as the hook may use the branch or keep the folder's path.
              yield* restore(
                runPostCheckoutHook(execute, { cwd: input.cwd, worktreePath, commit: commitSha }),
              ).pipe(Effect.onInterrupt(() => remove));
              if (onWorktreeClaimed) {
                yield* onWorktreeClaimed(worktreePath);
                claimed = true;
              }
              return true;
            }),
          );
          if (commitSha === early.commitSha && (yield* taken))
            return { worktreePath, cloned: null };
        }
        // Git on Windows records other stat data than Node reads, and macOS is untested. The cache
        // drops its copy of a checkout whose files and index disagree.
        const tracePath =
          hostPlatform === "linux" && !fastCheckout
            ? yield* fileSystem
                .makeTempFileScoped({ prefix: "t3code-git-trace2-" })
                .pipe(Effect.orElseSucceed(() => undefined))
            : undefined;
        const traceEnv = tracePath === undefined ? {} : { GIT_TRACE2_EVENT: tracePath };
        const checkoutOptions = {
          ...checkoutProgressOptions,
          env: { ...checkoutProgressOptions.env, ...traceEnv },
        };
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
            ...(sparsePatterns === null ? checkoutOptions : { env: traceEnv }),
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
                  { stdin: sparsePatterns, writesSharedConfig: true, env: traceEnv },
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
                    ...checkoutOptions,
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
        const cloned = yield* (
          fastCheckout
            ? checkoutCache
                .create({
                  prepared: options?.preparedCheckout,
                  cwd: input.cwd,
                  worktreePath,
                  refName: checkoutRef,
                  checkoutWorkers,
                  lockReason,
                })
                .pipe(
                  Effect.filterOrElse(
                    (created) => created !== null,
                    () => stockCheckout.pipe(Effect.as(null)),
                  ),
                )
            : stockCheckout.pipe(Effect.as(null))
        ).pipe(
          Effect.tap(sparseCheckout),
          Effect.tap(
            fastCheckout
              ? checkoutCache.schedule(worktreePath, cacheGeneration, checkoutWorkers)
              : Effect.void,
          ),
          // Before anyone is told of the folder, so that nothing else writes to it.
          Effect.tap(
            tracePath === undefined
              ? Effect.void
              : // A sparse worktree takes three commands.
                settleNewWorktree(worktreePath, tracePath, sparsePatterns === null ? 1 : 3).pipe(
                  Effect.map((result) => {
                    settled = result;
                  }),
                ),
          ),
          Effect.tap(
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
        return { worktreePath, cloned };
      }).pipe(
        Effect.scoped,
        Effect.onError((cause) =>
          newRefName && createdBranch && !claimed
            ? // A failed hook keeps its worktree, as Git does; only a cancel abandons it.
              (Cause.hasInterrupts(cause)
                ? lockReason
                  ? releaseWorktreeRegistration(input.cwd, resolveCommonDir, lockReason, true)
                  : Effect.void
                : rememberFailedCheckout(
                    options?.launchId,
                    input.cwd,
                    pickedPath,
                    newRefName,
                    Option.getOrUndefined(Cause.findErrorOption(cause)),
                  )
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

    yield* updateWorktreeSubmodules(worktreePath, options);

    // Git re-reads only the files a cloned checkout had to write, so its refresh can come later.
    // A full checkout refreshes before the worktree is returned: a refresh holds index.lock, so
    // it would race the setup script's and the agent's own git commands.
    if (!settled && cloned?.wroteFiles !== false) {
      yield* refreshNewWorktreeIndex(
        worktreePath,
        options?.refreshIndexBeforeReturning === true ? "now" : cloned ? "later" : "started",
      ).pipe(
        Effect.catch((cause) =>
          Effect.logWarning(
            "worktree index refresh failed; Git keeps re-reading its files until the index is rewritten",
            { worktreePath, cause },
          ),
        ),
      );
    }

    if (newRefName && base) {
      yield* Effect.gen(function* () {
        yield* writeConfigValue({
          cwd: input.cwd,
          key: branchBaseConfigKey(newRefName),
          value: base.branchName,
        });
        if (base.baseRef.startsWith("refs/remotes/")) {
          // The base key names a branch on the host; this one keeps the remote it came from.
          yield* writeConfigValue({
            cwd: input.cwd,
            key: `branch.${newRefName}.t3-merge-base-ref`,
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

  // Removal without force would still drop ignored files and commits that no ref holds.
  const removeIfAbandoned = Effect.fn("GitVcsDriver.removeIfAbandoned")(function* (
    cwd: string,
    folder: string,
  ) {
    const marker = yield* earlyWorktreeMarker(folder);
    if (!marker) return;
    const contents = yield* readBoundedMetadataFile(marker, 256);
    const [name, commit, extra] = contents?.split("\n") ?? [];
    const folderName = path.basename(folder);
    if (!commit || extra !== undefined || (folderName !== name && folderName !== `${name}-unused`))
      return;
    const operation = "GitVcsDriver.removeAbandonedEarlyWorktrees";
    const status = [
      "status",
      "--porcelain=v2",
      "--branch",
      "--ignored",
      "--untracked-files=normal",
    ];
    const expected = `# branch.oid ${commit}\n# branch.head (detached)\n`;
    if ((yield* runGitStdout(operation, folder, status)) !== expected) return;
    const refs = ["--branches", "--remotes", "--tags"];
    const unsaved = ["rev-list", "--max-count=1", "HEAD", "--not", ...refs];
    if ((yield* runGitStdout(operation, folder, unsaved)) !== "") return;

    // A concurrent commit can leave status clean. Recheck the detached HEAD under Git's lock
    // and hold it through removal. Reftable uses a placeholder HEAD and ignores this lock.
    const admin = path.dirname(marker);
    const head = path.join(admin, "HEAD");
    const lock = `${head}.lock`;
    yield* Effect.acquireUseRelease(
      fileSystem.writeFile(lock, new Uint8Array(), { flag: "wx" }),
      () =>
        Effect.gen(function* () {
          if ((yield* readBoundedMetadataFile(head, 128)) !== `${commit}\n`) return;
          const entries = yield* fileSystem.readDirectory(admin);
          if (PAUSED_OPERATION_STATES.some((state) => entries.includes(state))) return;
          yield* removeWorktree({ cwd, path: folder });
        }),
      () => fileSystem.remove(lock).pipe(Effect.ignore),
    );
  });

  /** Deletes this repository's early worktrees that a killed server left, unless they hold work. */
  const removeAbandonedEarlyWorktrees = Effect.fn("removeAbandonedEarlyWorktrees")(
    function* (cwd: string, directory: string) {
      const now = yield* Clock.currentTimeMillis;
      for (const name of yield* fileSystem.readDirectory(directory)) {
        if (!name.startsWith(EARLY_WORKTREE_PREFIX)) continue;
        const folder = path.join(directory, name);
        yield* fileSystem.lstat(folder).pipe(
          Effect.map(
            // Another server can share this directory, and its own is minutes old at most.
            ({ type, mtime }) =>
              type === "Directory" &&
              now - (Option.getOrUndefined(mtime)?.getTime() ?? now) > EARLY_WORKTREE_ABANDONED_MS,
          ),
          Effect.flatMap((old) => (old ? removeIfAbandoned(cwd, folder) : Effect.void)),
          Effect.uninterruptible,
          Effect.ignore,
        );
      }
    },
    (effect) => Effect.ignore(effect),
  );

  /** Keeps a worktree until a thread moves it, five minutes pass or the caller goes. */
  const createWorktreeAhead = Effect.fn("createWorktreeAhead")(
    function* (input: VcsCreateWorktreeInput, options?: GitVcsDriver.CreateWorktreeOptions) {
      const { cwd } = input;
      if (!(yield* gitAtLeast(cwd, 36))) {
        return yield* new GitCommandError({
          operation: "GitVcsDriver.createWorktreeAhead",
          command: "git hook run",
          cwd,
          detail: "Preparing a worktree while typing needs Git 2.36 or newer.",
        });
      }
      const { commitSha } =
        (input.startFromOrigin ? yield* fetchWorktreeBaseCommit(input) : null) ??
        (yield* resolveCommit({ cwd, revision: input.refName }));
      const home = yield* HostProcess.HomeDirectory;
      const custom = options?.worktreesDirectory ?? "";
      const parent = resolveWorktreesDirectory(custom, worktreesDir, path, home) ?? worktreesDir;
      // Beside the final one, so moving it never leaves the drive or needs a new folder.
      const directory = path.join(parent, path.basename(cwd));
      const folder = path.join(directory, `${EARLY_WORKTREE_PREFIX}${yield* random.uuidV4()}`);
      const unused = `${folder}-unused`;
      const early = makeEarlyWorktree(folder, commitSha);
      earlyWorktrees.set(cwd, early);
      const detached = { cwd, refName: commitSha, path: folder };
      // Git cannot move a worktree whose submodules are checked out; the thread's own launch does it.
      const ahead = { ...options, submodules: "none" } as const;
      yield* createWorktree(detached, ahead, readGitCommonDir(cwd)).pipe(
        Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "none" }),
        Effect.andThen(
          Effect.gen(function* () {
            const marker = yield* earlyWorktreeMarker(folder);
            if (!marker) return undefined;
            const contents = `${path.basename(folder)}\n${commitSha}`;
            yield* fileSystem.writeFileString(marker, contents, { flag: "wx" });
            return marker;
          }).pipe(Effect.orElseSucceed(() => undefined)),
        ),
        Deferred.into(early.ready),
        // Killed midway, Git can leave a folder it refuses to remove.
        Effect.uninterruptible,
        Effect.andThen(removeAbandonedEarlyWorktrees(cwd, directory)),
        Effect.andThen(Deferred.await(early.used)),
        Effect.timeoutOption("5 minutes"),
        // Moved aside first, as a thread could still take a folder that is being emptied.
        Effect.ensuring(
          Effect.sync(() => earlyWorktrees.get(cwd) === early && earlyWorktrees.delete(cwd)).pipe(
            Effect.andThen(
              runGit("GitVcsDriver.createWorktree.drop", cwd, ["worktree", "move", folder, unused]),
            ),
            Effect.as(unused),
            Effect.orElseSucceed(() => folder),
            Effect.flatMap((path) => removeWorktree({ cwd, path, force: true })),
            Effect.ignore,
          ),
        ),
      );
      return { worktree: { path: folder, refName: commitSha } };
    },
    // Every edit asks again once this ends, so a failed fetch must not end it at once.
    Effect.tapError(() => Effect.sleep("5 minutes")),
  );

  const fetchRefIntoBranch: GitVcsDriver.GitVcsDriver["Service"]["fetchRefIntoBranch"] = Effect.fn(
    "GitVcsDriver.fetchRefIntoBranch",
  )(function* (input) {
    const remoteName = input.remoteName ?? (yield* resolvePrimaryRemoteName(input.cwd));
    yield* executeGit(
      "GitVcsDriver.fetchRefIntoBranch",
      input.cwd,
      [
        "fetch",
        "--quiet",
        "--no-tags",
        "--",
        remoteName,
        `+${input.ref}:refs/heads/${input.branch}`,
      ],
      {
        fallbackErrorDetail: "git fetch ref into branch failed",
      },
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
      ).pipe(Effect.map((head) => (head.exitCode === 0 ? trimAsciiWhitespace(head.stdout) : null)));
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

      const isClean = (args: readonly string[]) =>
        runGitStdoutWithOptions(
          "GitVcsDriver.refreshCheckedOutBranch.status",
          input.cwd,
          [
            ...WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
            "-c",
            "status.showUntrackedFiles=normal",
            ...args,
          ],
          { maxOutputBytes: 1, appendTruncationMarker: true },
        ).pipe(Effect.match({ onFailure: () => false, onSuccess: (stdout) => stdout === "" }));
      // Each parent checks gitlinks. Check each populated worktree once because the parent's
      // --ignore-submodules flag does not reach nested submodules.
      const hasSubmodules = yield* hasGitmodules(input.cwd);
      const status = [
        "status",
        "--porcelain",
        hasSubmodules ? "--ignore-submodules=dirty" : "--ignore-submodules=none",
      ];
      if (
        !(yield* isClean(status)) ||
        (hasSubmodules &&
          !(yield* isClean([
            "submodule",
            "foreach",
            "--quiet",
            "--recursive",
            `git ${status.join(" ")}`,
          ])))
      ) {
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
      const indexPath = path.resolve(
        yield* fileSystem.realPath(input.cwd).pipe(Effect.mapError(lockFailed)),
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

        if (!isAncestor) {
          // Retain the reset-away commit; rewritten remote heads no longer provide a path back.
          yield* executeGit(
            "GitVcsDriver.refreshCheckedOutBranch.keepPrevious",
            input.cwd,
            ["update-ref", "refs/t3code/pre-refresh", headCommit],
            { fallbackErrorDetail: "git failed to record the previous checkout commit" },
          );
        }

        const lockedIndex = { GIT_INDEX_FILE: lockPath };
        const checkout = (from: string, to: string) =>
          executeGit(
            "GitVcsDriver.refreshCheckedOutBranch.move",
            input.cwd,
            // A two-way merge refuses to overwrite edits racing our cleanliness check.
            ["read-tree", "-m", "-u", from, to],
            {
              env: lockedIndex,
              // Killing a slow checkout partway through strands a half-updated working tree.
              timeoutMs: null,
              fallbackErrorDetail: "git failed to move the checkout onto the pull request head",
            },
          );
        // Uninterruptible so a cancelled refresh cannot leave the files, branch and index apart.
        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            yield* checkout(headCommit, input.targetCommit);
            // Moves only the branch HEAD named under the lock, and only from the commit just checked.
            yield* executeGit(
              "GitVcsDriver.refreshCheckedOutBranch.moveRef",
              input.cwd,
              [
                "update-ref",
                "-m",
                `refresh: moving to ${input.targetCommit}`,
                ...(headRef === null ? ["--no-deref", "HEAD"] : [headRef]),
                input.targetCommit,
                headCommit,
              ],
              { fallbackErrorDetail: "git failed to move the branch onto the pull request head" },
            ).pipe(
              Effect.tapError(() => checkout(input.targetCommit, headCommit).pipe(Effect.ignore)),
            );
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
          Effect.suspend(() => (lockHeld ? releaseIndexLock(lockPath) : Effect.void)),
        ),
      );
    });

  const fetchRemote = Effect.fn("fetchRemote")(function* (input: GitVcsDriver.GitFetchRemoteInput) {
    const args = ["fetch", "--quiet", "--", input.remoteName];
    const options = {
      env: yield* upstreamRefreshEnvironment,
      fallbackErrorDetail: `git fetch ${input.remoteName} failed`,
      timeoutMs: FETCH_REMOTE_TIMEOUT_MS,
    };
    const hostEnv = yield* HostProcess.Environment;
    const lowSpeedLimitEnv = gitConfigEnv(
      { ...hostEnv, ...options.env },
      "http.lowSpeedLimit",
      FETCH_REMOTE_LOW_SPEED_BYTES_PER_SECOND,
      hostPlatform,
    );
    const stallBoundedEnv = {
      ...options.env,
      ...lowSpeedLimitEnv,
      ...gitConfigEnv(
        { ...hostEnv, ...options.env, ...lowSpeedLimitEnv },
        "http.lowSpeedTime",
        FETCH_REMOTE_LOW_SPEED_SECONDS,
        hostPlatform,
      ),
    };
    const runFetch = (fetchArgs: readonly string[]) => {
      const run = (env: NodeJS.ProcessEnv) =>
        executeGitWithStableDiagnostics("GitVcsDriver.fetchRemote", input.cwd, fetchArgs, {
          ...options,
          env,
          allowNonZeroExit: true,
        });
      return run(stallBoundedEnv).pipe(
        Effect.flatMap((result) => {
          if (result.exitCode === 0) return Effect.succeed(result);
          // A fetch that lost a ref to another fetch (say, the status poll), a stalled
          // socket or a dropped connection succeeds on a rerun. The low-speed limit also
          // aborts a remote that is slow but alive, so the one rerun drops it.
          if (
            isRefLockFailure(result.stderr) ||
            isHttpTransferFailure(result.stderr) ||
            isSshConnectionDrop(result.stderr)
          ) {
            return run(options.env);
          }
          return Effect.succeed(result);
        }),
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
                ...(isTemporaryFetchFailure(result.stderr) ? { retryable: true } : {}),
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
      // Only this ref's commit is needed, and Git exits non-zero for a submodule it cannot fetch.
      "--no-recurse-submodules",
      "--no-tags",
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
      ...(isTemporaryFetchFailure(result.stderr) ? { retryable: true } : {}),
      ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
      stdoutLength: result.stdout.length,
      stderrLength: result.stderr.length,
    });
  });

  // The ref's name holds the branch: a symbolic ref would dangle, and lose the commit, once that
  // branch is deleted. Keyed by path because T3 homes can share a repository.
  const savedHeadPrefix = (worktreePath: string) =>
    workspaceKey(worktreePath).pipe(
      Effect.flatMap(sha256Hex),
      Effect.map((key) => `refs/t3/removed-worktrees/${key}/`),
    );

  /** How many removals have saved a HEAD, so a worktree being created can tell that one has. */
  let savedHeads = 0;
  const findSavedWorktreeHead: GitVcsDriver.GitVcsDriver["Service"]["findSavedWorktreeHead"] =
    Effect.fn("GitVcsDriver.findSavedWorktreeHead")(function* (input) {
      const prefix = yield* savedHeadPrefix(input.path);
      const listed = yield* runGitStdout("GitVcsDriver.findSavedWorktreeHead", input.cwd, [
        "for-each-ref",
        "--count=1",
        "--format=%(refname)",
        prefix,
      ]);
      const savedRef = trimAsciiWhitespace(listed);
      if (savedRef === "") return null;
      const saved = savedRef.slice(prefix.length);
      const branchExists =
        saved.startsWith("heads/") &&
        (yield* executeGit(
          "GitVcsDriver.findSavedWorktreeHead.branch",
          input.cwd,
          ["show-ref", "--verify", "--quiet", `refs/${saved}`],
          { allowNonZeroExit: true },
        )).exitCode === 0;
      return { savedRef, refName: branchExists ? saved.slice("heads/".length) : savedRef };
    });

  const forgetWorktreeHead: GitVcsDriver.GitVcsDriver["Service"]["forgetWorktreeHead"] = Effect.fn(
    "GitVcsDriver.forgetWorktreeHead",
  )(function* (input) {
    yield* runGit("GitVcsDriver.forgetWorktreeHead", input.cwd, [
      "-c",
      "core.hooksPath=/dev/null",
      "update-ref",
      "-d",
      input.saved.savedRef,
    ]);
  });

  // One deleted by hand has only Git's registration, one removed by T3 only the saved ref.
  const findDeletedWorktreeHead = Effect.fn("GitVcsDriver.findDeletedWorktreeHead")(
    function* (input: { readonly cwd: string; readonly path: string }) {
      const operation = "GitVcsDriver.findDeletedWorktreeHead";
      const { stdout } = yield* executeWorktreeList(operation, input.cwd, []);
      const key = yield* workspaceKey(input.path);
      const saved = yield* findSavedWorktreeHead(input);
      let found = saved && { savedRef: saved.savedRef, commit: saved.savedRef };
      for (const record of stdout.split("\0\0")) {
        const fields = record.split("\0");
        const value = (name: string) =>
          fields.find((field) => field.startsWith(`${name} `))?.slice(name.length + 1);
        const worktree = value("worktree");
        const commit = value("HEAD");
        // An unborn branch lists an all-zero commit.
        if (worktree === undefined || commit === undefined || /^0+$/.test(commit)) continue;
        if ((yield* workspaceKey(worktree)) !== key) continue;
        const name = value("branch")?.slice("refs/".length) ?? "detached";
        found = { savedRef: `${yield* savedHeadPrefix(input.path)}${name}`, commit };
      }
      if (found === null) return null;
      const args = ["ls-tree", "--full-tree", found.commit, "--", ".gitmodules"];
      return (yield* runGitStdout(operation, input.cwd, args)) === "" ? { ...found, saved } : null;
    },
  );

  // No file goes in the worktree's own folder until Git has written all of them. A copy stopped
  // halfway is kept: a person can add files or a lock to it between any check and its removal.
  const restoreDeletedWorktree: GitVcsDriver.GitVcsDriver["Service"]["restoreDeletedWorktree"] =
    Effect.fn("GitVcsDriver.restoreDeletedWorktree")(
      function* (input) {
        const operation = "GitVcsDriver.restoreDeletedWorktree";
        const { cwd, path: worktreePath } = input;
        const head = yield* findDeletedWorktreeHead(input);
        if (head === null) return false;
        const { link, lstat, mkdir, readdir, readlink, rmdir, stat, symlink, unlink } =
          NodeFS.promises;
        const attempt = <A>(run: () => Promise<A>) =>
          Effect.tryPromise({ try: run, catch: (cause) => new Cause.UnknownError(cause) });
        const inPlace = yield* Effect.promise(() => lstat(worktreePath).catch(() => null));
        const names = inPlace?.isDirectory() ? yield* fileSystem.readDirectory(worktreePath) : [];
        const args = ["ls-tree", "--full-tree", "--name-only", head.commit, "--", ...names];
        const tracked = names.length === 0 ? "" : yield* runGitStdout(operation, cwd, args);
        // What is there stays, and a link's folder is somebody else's.
        if (tracked !== "" || inPlace?.isSymbolicLink())
          return yield* PlatformError.systemError({
            _tag: "AlreadyExists",
            module: "GitVcsDriver",
            method: "restoreDeletedWorktree",
            pathOrDescriptor: path.join(worktreePath, tracked.split("\n")[0] ?? ""),
          });
        const quiet = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];
        // Saved before the registration goes, so a crash in between does not lose the commit.
        if (head.commit !== head.savedRef) {
          if (head.saved !== null && head.saved.savedRef !== head.savedRef)
            yield* forgetWorktreeHead({ cwd, saved: head.saved });
          yield* runGit(operation, cwd, [...quiet, "update-ref", head.savedRef, head.commit]);
        }
        yield* pruneWorktrees({ ...input, keepsFiles: true });
        const held = yield* findDeletedWorktreeHead(input);
        if (held === null || held.saved === null || held.commit !== held.savedRef)
          return yield* new GitCommandError({
            ...gitCommandContext({ operation, cwd, args: ["worktree", "remove"] }),
            detail:
              "Git still has the deleted worktree registered. It can be locked or hold staged changes.",
          });
        const { saved } = held;
        const sparsePatterns = yield* readWorktreeSparsePatterns(cwd, saved.savedRef);
        // Next to the worktree, on the same disk. Detached: one left behind must not hold the branch.
        const suffix = `${GitVcsDriver.STAGED_RESTORE}${yield* random.uuidV4()}`;
        const staged = `${worktreePath}${suffix}`;
        const add = ["worktree", "add", "--detach", "--no-checkout", "--", staged, saved.savedRef];
        yield* runGit(operation, cwd, [...quiet, ...add], {
          runsAgainAfter: STOPPED_AT_UNFINISHED_WORKTREE,
        });
        if (sparsePatterns !== null) {
          const args = ["sparse-checkout", "set", "--no-cone", "--stdin"];
          const options = { stdin: sparsePatterns, writesSharedConfig: true };
          yield* runGit(operation, staged, args, options);
        }
        const checkout = {
          fallbackErrorDetail: "git checkout failed",
          timeoutMs: null,
          appendTruncationMarker: true,
        };
        const checkOut = (target: readonly string[]) =>
          executeGitWithStableDiagnostics(
            operation,
            staged,
            [...quiet, "checkout", ...target],
            checkout,
          );
        // Only a branch another worktree has can be left out: other failures can leave half the files.
        yield* checkOut(saved.refName === saved.savedRef ? [] : [saved.refName, "--"]).pipe(
          Effect.catchIf(
            ({ reason }) => reason === "branch_checked_out_in_worktree",
            () => checkOut([]),
          ),
        );
        // Registered at its final path first: `git worktree move` renames before it records that.
        const adminDir = yield* Effect.fromOption(yield* linkedAdminDir(staged));
        const filePath = path.join(adminDir, "gitdir");
        const registered = yield* fileSystem.readFileString(filePath);
        const contents = registered.replace(`${suffix}/.git`, "/.git");
        yield* writeFileStringAtomically({ filePath, contents });
        if (inPlace === null) yield* fileSystem.makeDirectory(worktreePath);
        // A rename can replace what somebody put there meanwhile, these fail on a taken name.
        const move = async (from: string, to: string): Promise<void> => {
          const entry = await lstat(from);
          if (entry.isDirectory()) {
            await mkdir(to);
            for (const name of await readdir(from))
              await move(path.join(from, name), path.join(to, name));
            return rmdir(from);
          }
          if (entry.isSymbolicLink()) {
            const target = await readlink(from);
            const isFolder = (at: string) =>
              stat(at).then(
                (info) => info.isDirectory(),
                () => false,
              );
            // Windows needs the type, and what it points to can have moved already.
            const folder =
              (await isFolder(from)) || (await isFolder(path.resolve(path.dirname(to), target)));
            await symlink(target, to, folder ? "dir" : "file");
          } else await link(from, to);
          await unlink(from);
        };
        // `.git` goes last: no message runs in a folder with files but without it.
        yield* attempt(async () => {
          const names = (await readdir(staged)).filter((name) => name !== ".git");
          for (const name of [...names, ".git"])
            await move(path.join(staged, name), path.join(worktreePath, name));
        }).pipe(Effect.uninterruptible);
        yield* attempt(() => rmdir(staged)).pipe(Effect.ignore({ log: true }));
        yield* forgetWorktreeHead({ cwd, saved }).pipe(Effect.ignore({ log: true }));
        // With the files in place this only runs the post-checkout hook.
        yield* executeGitWithStableDiagnostics(operation, worktreePath, ["checkout"], checkout);
        return true;
      },
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  // Runs in the worktree itself: Git can refuse the bare repository behind it, and another
  // repository's worktree at this path must not touch the record of the one it replaced.
  const dropSavedHead = Effect.fnUntraced(function* (worktreePath: string) {
    const operation = "GitVcsDriver.dropSavedHead";
    const saved = yield* findSavedWorktreeHead({ cwd: worktreePath, path: worktreePath });
    if (saved === null) return;
    // The thread moved on from this one, or a later thread on its branch got the folder. The
    // commit can be on no branch, so keep that under its own name.
    const unheld = trimAsciiWhitespace(
      yield* runGitStdout(operation, worktreePath, [
        "rev-list",
        "--max-count=1",
        saved.savedRef,
        "--not",
        "HEAD",
        "--branches",
        "--remotes",
      ]),
    );
    if (unheld !== "")
      yield* runGit(operation, worktreePath, [
        "-c",
        "core.hooksPath=/dev/null",
        "update-ref",
        `refs/t3/removed-worktrees/replaced/${unheld}`,
        unheld,
      ]);
    yield* forgetWorktreeHead({ cwd: worktreePath, saved });
  });

  const removeKeepingHead: GitVcsDriver.GitVcsDriver["Service"]["removeKeepingHead"] = Effect.fn(
    "GitVcsDriver.removeKeepingHead",
  )(function* (input, removal) {
    const operation = "GitVcsDriver.removeKeepingHead";
    const args = ["symbolic-ref", "--quiet", "HEAD"];
    const head = yield* executeGit(operation, input.path, args, { allowNonZeroExit: true });
    // Exit 1 is a detached HEAD.
    if (head.exitCode !== 0 && head.exitCode !== 1)
      return yield* new GitCommandError({
        ...gitCommandContext({ operation, cwd: input.path, args }),
        detail: "Could not read what the worktree has checked out.",
        ...(head.exitCode === null ? {} : { exitCode: head.exitCode }),
      });
    const headRef = head.exitCode === 0 ? trimAsciiWhitespace(head.stdout) : null;
    // Read before what is saved, so a move in between shows too.
    const headState =
      headRef === null
        ? yield* linkedAdminDir(input.path).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
            Effect.flatMap(Effect.fromOption),
            Effect.flatMap((adminDir) =>
              Effect.try({
                try: () => readHeadState(adminDir),
                catch: (cause) => new Cause.UnknownError(cause),
              }),
            ),
            Effect.mapError(
              (cause) =>
                new GitCommandError({
                  ...gitCommandContext({ operation, cwd: input.path, args }),
                  detail: "Could not read what the worktree has checked out.",
                  cause,
                }),
            ),
          )
        : undefined;
    // Removed first: Git refuses `heads/a/b` while a saved `heads/a` exists.
    yield* dropSavedHead(input.path);
    const saveHead = Effect.gen(function* () {
      if (headRef === `refs/heads/${input.branch}`) return;
      const name = headRef?.startsWith("refs/heads/") ? headRef.slice("refs/".length) : "detached";
      yield* runGit(operation, input.path, [
        "-c",
        "core.hooksPath=/dev/null",
        "update-ref",
        `${yield* savedHeadPrefix(input.path)}${name}`,
        "HEAD",
      ]);
      savedHeads++;
    });
    return yield* saveHead.pipe(
      Effect.andThen(removal(headState)),
      // A checkout that stays can move on, and the record would then bring back the wrong thing.
      Effect.onError(() =>
        fileSystem.exists(path.join(input.path, ".git")).pipe(
          Effect.flatMap((kept) => (kept ? dropSavedHead(input.path) : Effect.void)),
          Effect.ignore({ log: true }),
        ),
      ),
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
      const remoteNames = (yield* listRemoteNames(input.cwd)).toSorted(
        (left, right) => right.length - left.length,
      );
      // Upstream atoms read config even before the tracking ref has been fetched.
      // Match the exact local ref: for-each-ref also returns its descendants.
      const localBranch = yield* runGitStdout("GitVcsDriver.resolveWorktreeBaseRemote", input.cwd, [
        "for-each-ref",
        "--format=%(refname)\t%(upstream:remotename)\t%(upstream:remoteref)",
        `refs/heads/${input.refName}`,
      ]).pipe(
        Effect.map((stdout) =>
          stdout
            .split("\n")
            .map((line) => line.split("\t"))
            .find(([refName]) => refName === `refs/heads/${input.refName}`),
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
        target = parseRemoteRefWithRemoteNames(input.refName, remoteNames);
      }
      const { remoteName, branchName } = target ?? {
        remoteName: "origin",
        branchName: input.refName,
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
      if (!(yield* fetchRemote({ cwd: input.cwd, remoteName, refName: remoteRefName }))) {
        return null;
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
    const targetRef = `refs/remotes/${input.remoteName}/${input.remoteBranch}`;
    yield* runGit("GitVcsDriver.fetchRemoteBranch.fetch", input.cwd, [
      "fetch",
      "--quiet",
      "--no-tags",
      "--",
      input.remoteName,
      `+refs/heads/${input.remoteBranch}:${targetRef}`,
    ]);

    const localBranchAlreadyExists = yield* branchExists(input.cwd, input.localBranch);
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
        yield* executeGitWithStableDiagnostics(
          "GitVcsDriver.setBranchUpstream.addFetchMapping",
          input.cwd,
          [
            "config",
            "--add",
            `remote.${input.remoteName}.fetch`,
            `+refs/heads/${input.remoteBranch}*:refs/remotes/${input.remoteName}/${input.remoteBranch}*`,
          ],
        ).pipe(retryWhileConfigLocked);
      }
      yield* executeGitWithStableDiagnostics(
        "GitVcsDriver.setBranchUpstream",
        input.cwd,
        args,
      ).pipe(retryWhileConfigLocked);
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
    for (const { name, type } of yield* fileSystem.readDirectoryEntries(target)) {
      if (type === "File" || !(yield* removeLeftoverLinks(path.join(target, name)))) empty = false;
    }
    // Only an empty directory goes, so files written since the listing stay.
    return empty && (yield* removeEmptyDirectory(target));
  });

  const removeWorktree: GitVcsDriver.GitVcsDriver["Service"]["removeWorktree"] = Effect.fn(
    "removeWorktree",
  )(function* (input) {
    // Git also matches a worktree by its short name, which can name a different
    // folder than this path. Resolving it once keeps Git, the folder deletion
    // in removeLinkedWorktree, and the leftover cleanup below on one directory.
    const target = path.resolve(input.cwd, input.path);
    yield* FiberMap.remove(indexRefreshes, target);
    const result = yield* removeLinkedWorktree({
      operation: "GitVcsDriver.removeWorktree",
      cwd: input.cwd,
      worktreePath: target,
      force: input.force === true,
      allowUntracked: input.allowUntracked === true,
      headState: input.headState,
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
      // Git for Windows reports success without removing NTFS junctions or their parent directories.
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
    if (alreadyGone) return;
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

  // Git forgets a worktree only once its folder is gone, but Windows cannot delete one that an idle
  // agent still has open. So Git locks the registration, which keeps `git worktree add` off it, and
  // the one with that reason is deleted. The folder is never written to, and an attempt that was
  // stopped halfway leaves a reason that the next one finishes.
  const forgetEmptied = Effect.fnUntraced(
    function* (
      cwd: string,
      target: string,
      adminDir: string,
      reason: string,
      legacyReason: string,
      keepsFiles = false,
    ) {
      if (Option.isSome(yield* fileSystem.readLink(target).pipe(Effect.option))) return;
      if (yield* fileSystem.exists(target)) {
        const { dev } = yield* fileSystem.stat(target);
        if (dev !== (yield* fileSystem.stat(path.dirname(target))).dev) return;
      }
      const operation = "GitVcsDriver.pruneWorktrees";
      yield* executeGit(operation, cwd, ["worktree", "lock", "--reason", reason, "--", target], {
        timeoutMs: 15_000,
        allowNonZeroExit: true,
      });
      const lock = yield* fileSystem.readFileString(path.join(adminDir, "locked"));
      const locked = lock.replace(/\r?\n$/, "");
      if (locked !== reason && locked !== legacyReason) return;
      // It holds files, or another restore of it finished before the lock.
      if (
        (yield* fileSystem.exists(target)) &&
        (yield* fileSystem.readDirectory(target)).some((name) => !keepsFiles || name === ".git")
      ) {
        return yield* runGit(operation, cwd, ["worktree", "unlock", "--", target]);
      }
      yield* fileSystem.remove(adminDir, { recursive: true });
    },
    Effect.uninterruptible,
    // `git worktree add` then refuses the folder, which is what the caller reports.
    Effect.ignore({ log: true }),
  );

  const pruneWorktrees: GitVcsDriver.GitVcsDriver["Service"]["pruneWorktrees"] = Effect.fn(
    "pruneWorktrees",
  )(function* (input) {
    // Git records the physical parent. A symlink in place of the checkout itself must stay put.
    const worktree = path.resolve(input.cwd, input.path);
    const parent = yield* resolvePhysicalCwd(path.dirname(worktree));
    const requested = parent === null ? worktree : path.join(parent, path.basename(worktree));
    const forget = Effect.fnUntraced(function* (target: string) {
      // Git skips its status check for missing folders, including ones moved outside Git.
      // Their index can hold staged content that exists in neither HEAD nor the moved files.
      const gitFile = path.join(target, ".git");
      const registrations = yield* findRegistrations(
        readGitCommonDir(input.cwd),
        "gitdir",
        (gitdir, adminDir) => path.relative(path.resolve(adminDir, gitdir), gitFile) === "",
      ).pipe(Effect.orElseSucceed(() => []));
      const [adminDir] = registrations;
      if (adminDir === undefined || registrations.length !== 1) return;
      const { exitCode } = yield* executeGit(
        "GitVcsDriver.pruneWorktrees",
        input.cwd,
        [
          "--git-dir",
          adminDir,
          "diff-index",
          "--cached",
          "--quiet",
          "--ignore-submodules=none",
          "HEAD",
          "--",
        ],
        { timeoutMs: 15_000, allowNonZeroExit: true },
      );
      if (exitCode !== 0) return;
      // The invalid value fails the status check if the folder exists, so Git never deletes one.
      const { stderr } = yield* executeGitWithStableDiagnostics(
        "GitVcsDriver.pruneWorktrees",
        input.cwd,
        ["-c", "status.showUntrackedFiles=refuse", "worktree", "remove", "--", target],
        { timeoutMs: 15_000, allowNonZeroExit: true },
      );
      if (target !== requested) return;
      const reason = `t3-forget ${target}`;
      // Older cleanups locked this registration using the caller's symlinked path.
      const legacyReason = `t3-forget ${worktree}`;
      const interrupted = stderr.includes(reason) || stderr.includes(legacyReason);
      if (stderr.includes("/.git' does not exist") || interrupted) {
        yield* withWorktreeCreationLock(
          reason,
          forgetEmptied(input.cwd, target, adminDir, reason, legacyReason, input.keepsFiles),
        );
      }
    });
    yield* forget(requested);
    const held =
      input.branch === undefined ? null : yield* readBranchWorktree(input.cwd, input.branch);
    if (held && path.relative(held, requested) !== "") yield* forget(held);
  });

  const deleteLocalBranch: GitVcsDriver.GitVcsDriver["Service"]["deleteLocalBranch"] = Effect.fn(
    "deleteLocalBranch",
  )(function* (input) {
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
        yield* executeGitWithStableDiagnostics(
          "GitVcsDriver.switchRef.trackRemote",
          input.cwd,
          ["branch", `--set-upstream-to=${startRef}`, "--", newTrackingBranch],
          { writesSharedConfig: true },
        ).pipe(
          retryWhileConfigLocked,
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

      const checkoutCommand = [
        "checkout",
        // By default Git silently replaces ignored files, and it has no copy to restore.
        "--no-overwrite-ignore",
        ...checkoutArgs.slice(1),
        // A stale ref must not turn into a path checkout that discards local edits.
        "--",
      ];
      const checkoutResult = yield* executeGitWithStableDiagnostics(
        "GitVcsDriver.switchRef.checkout",
        input.cwd,
        checkoutCommand,
        {
          // Killing a checkout midway (large or LFS repos) leaves a half-updated working tree.
          timeoutMs: null,
          appendTruncationMarker: true,
          allowNonZeroExit: true,
          // Creating a branch writes its upstream; Git also guesses a remote branch for a missing name.
          writesSharedConfig: checkoutArgs[1] === "--track" || (!localInputExists && !remoteExists),
        },
      );
      if (checkoutResult.exitCode !== 0) {
        const reason = classifyGitFailure(checkoutResult.stderr);
        // Git prints control characters in a folder name as `?`, so such a name proves nothing.
        const holder =
          reason === "branch_checked_out_in_worktree"
            ? /(?:^|\n)fatal: '[^ ]+' is already (?:used by worktree|checked out) at '([^\n?\ufffd]+)'\s*$/.exec(
                checkoutResult.stderr,
              )?.[1]
            : undefined;
        // A drive that hangs or cannot be read does not prove the folder is gone.
        const holderExists =
          holder === undefined ||
          (yield* fileSystem.exists(holder).pipe(
            Effect.timeout("5 seconds"),
            Effect.orElseSucceed(() => true),
          ));
        return yield* new GitCommandError({
          ...gitCommandContext({
            operation: "GitVcsDriver.switchRef.checkout",
            cwd: input.cwd,
            args: checkoutCommand,
          }),
          ...(reason === null ? {} : { reason }),
          detail: checkoutFailureDetail(
            checkoutResult.stderr,
            reason,
            holderExists ? undefined : holder,
          ),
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
      yield* refuseRevisionAsNewBranchName("GitVcsDriver.createRef", input.cwd, input.refName);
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

  const listWorktreePaths: GitVcsDriver.GitVcsDriver["Service"]["listWorktreePaths"] = Effect.fn(
    "GitVcsDriver.listWorktreePaths",
  )(function* (cwd, include) {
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
      if (!path.isAbsolute(worktree)) return [];
      const normalized = path.normalize(worktree);
      return include === undefined || include(normalized)
        ? [{ worktree: normalized, main: index === 0 }]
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
          const prefix = "false\ntrue\n";
          const readPaths = (...args: string[]) =>
            executeGit(
              "GitVcsDriver.validateWorktreePath",
              physical,
              ["rev-parse", "--is-inside-git-dir", "--is-inside-work-tree", ...args],
              { timeoutMs: 5_000 },
            ).pipe(
              Effect.map(({ stdout, stdoutTruncated }) =>
                !stdoutTruncated && stdout.startsWith(prefix) && stdout.endsWith("\n")
                  ? stdout.slice(prefix.length, -1)
                  : null,
              ),
            );
          const flags = ["--show-toplevel", "--git-common-dir", "--absolute-git-dir"];
          const layout = yield* readPaths(...flags);
          if (layout === null) return false;
          const lines = layout.split("\n");
          // Git separates paths with LF, which can also be part of a path. Separate reads must
          // account for the entire response before we can trust the field boundaries.
          const paths =
            lines.length > flags.length
              ? yield* Effect.forEach(flags, (flag) => readPaths(flag))
              : lines;
          const [root, commonDirOutput, gitDirPath] = paths;
          if (
            !root ||
            !commonDirOutput ||
            !gitDirPath ||
            !path.isAbsolute(root) ||
            !path.isAbsolute(gitDirPath) ||
            paths.join("\n") !== layout
          ) {
            return false;
          }
          const physicalRoot = yield* fileSystem.realPath(root);
          if (path.relative(physicalRoot, physical) !== "") return false;
          const candidateCommonDir = yield* resolveGitCommonDirOutput(physical, commonDirOutput);
          if (path.relative(commonDir, candidateCommonDir) !== "") return false;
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

  const findWorktreePath: GitVcsDriver.GitVcsDriver["Service"]["findWorktreePath"] = Effect.fn(
    "GitVcsDriver.findWorktreePath",
  )(function* (cwd, worktree) {
    const real = (target: string) =>
      fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => null));
    const requested = yield* real(worktree);
    if (requested === null) return null;
    const find = Effect.fnUntraced(function* (include?: (registered: string) => boolean) {
      for (const registered of yield* listWorktreePaths(cwd, include)) {
        if ((yield* real(registered)) === requested) return registered;
      }
      return null;
    });
    // Each listed worktree costs a Git probe, so try the usual spellings before all of them.
    const spellings = new Set([requested, path.normalize(worktree)]);
    return (yield* find((registered) => spellings.has(registered))) ?? (yield* find());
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
    readNonDefaultBranch,
    statusDetailsLocal,
    statusDetailsRemote,
    readStatusPoll,
    readStatusRefreshRefs: Effect.fnUntraced(function* (cwd) {
      const refs = yield* readBranchPickerRefs(cwd);
      // A full refresh skips readRefSnapshot on failure, but the client still reloads the list.
      if (refs === null) {
        if (lastRefSnapshotDigestByCwd.get(cwd)?.digest !== null) {
          lastRefSnapshotDigestByCwd.delete(cwd);
        }
        yield* invalidateListRefsSnapshot(cwd).pipe(Effect.ignore);
      }
      return refs;
    }),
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
    getReviewDiffPreview: Effect.fnUntraced(function* (input) {
      return yield* getReviewDiffPreview(input).pipe(
        Effect.provideService(ReviewDiffGitWork, true),
      );
    }),
    getReviewDiffFileContents,
    readConfigValue,
    readBranchBase,
    resolveBranchName,
    listRefs,
    createWorktree: Effect.fnUntraced(function* (input, options) {
      if (input.ahead) return yield* createWorktreeAhead(input, options);
      // Share a successful common-dir lookup across naming, unlock, and invalidation; retry null/errors.
      let cachedCommonDir: string | null = null;
      const resolveCommonDir = Effect.gen(function* () {
        return (cachedCommonDir ??= yield* readGitCommonDir(input.cwd));
      });
      const launchId = options?.launchId ?? "";
      // Taken out in one step, so overlapping retries cannot share it. Back only if this one fails.
      let failed = failedCheckouts.get(launchId);
      failedCheckouts.delete(launchId);
      return yield* Effect.gen(function* () {
        const isTaken = options?.checkoutIsTaken;
        if (failed && !(yield* resumeFailedCheckout(input.cwd, failed, resolveCommonDir, isTaken)))
          failed = undefined;
        const request = failed ? { ...input, newRefName: failed.branch } : input;
        return yield* createWorktree(request, options, resolveCommonDir, failed?.path);
      }).pipe(
        Effect.onError(() =>
          Effect.sync(() => {
            if (failed) failedCheckouts.set(launchId, failed);
          }),
        ),
        Effect.ensuring(invalidateWorktreeCreationCaches(input.cwd, resolveCommonDir)),
      );
    }),
    prepareWorktreeCheckout: checkoutCache?.prepare ?? (() => Effect.succeed(Effect.succeed(null))),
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
    writeConfigValue,
    removeWorktree: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, removeWorktree(input));
    }),
    pruneWorktrees: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, pruneWorktrees(input));
    }),
    removeKeepingHead,
    findSavedWorktreeHead,
    holdsDeletedWorktreeHead: Effect.fnUntraced(function* (input) {
      return (yield* findDeletedWorktreeHead(input)) !== null;
    }),
    restoreDeletedWorktree: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, restoreDeletedWorktree(input));
    }),
    forgetWorktreeHead,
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
    readBranchWorktree,
    findWorktreePath,
  });
});
